/**
 * Synthetic experiment: six ways to write the same entity under duplicated, reordered,
 * concurrent and replayed events, against a real PostgreSQL. The events are handled by several
 * instances of the service, each a separate process (src/instances.ts).
 *
 * A  save            find by key in application code, then insert or update every column (no uniqueness)
 * B  overwrite       unique key, INSERT .. ON CONFLICT DO UPDATE SET every column = EXCLUDED
 * E  guarded         the same upsert, applied only when the event is newer than the row; keeps non-null values
 * F  per-field guard the same key; the timestamp check moved from the row to each field
 * C  checks          unique key, read, per-field checks in application code, write (non-atomic)
 * C2 checks, locked  the same checks under SELECT .. FOR UPDATE
 * D  derived         one upsert derived from the policy map
 *
 * Trigger variants add the last tier to B (does refusing help?) and to D (what does it cost?).
 */
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { Apply as ApplyTo, drain, sleep } from './instances'
import { deriveComments, deriveMergeTrigger, deriveTrigger, deriveUniqueConstraint, deriveUpsert, GENERIC_TRIGGER, upsertParams } from './policy'
import { deriveAudit, deriveZones } from './audit'
import { ALLOWED_FROM, DDL, FLOWS, Status, TABLE, TERMINAL, transactionPolicies, TransactionWrite } from './transaction'

// ---------- seeded RNG (entities and delivery order are reproducible; the timing of the instances is not)
export function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    shuffle<T>(xs: T[]) {
      for (let i = xs.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [xs[i], xs[j]] = [xs[j], xs[i]]
      }
      return xs
    },
  }
}
type Rng = ReturnType<typeof rng>

// ---------- workload
/** A payload already mapped to the entity. Every event is a snapshot of the upstream object. */
type Snapshot = { amount: number; createdAt: number; updatedAt: number; txid: string | null; address: string | null; status: Status }
export type Entity = { id: number; events: Snapshot[]; amountV2: number }

const STEP_MS = 100
const DUPLICATED = 0.3   // share of deliveries that are repeated
const COMPACT = Number(process.env.COMPACT ?? 0.2) // share of later events that are compact callbacks without txid and address
const REPLAYED = 0.2     // share of entities whose history is later reprocessed by a newer mapper
/** SAME_TIME=1: the source clock is coarse, so steps 1–2 and steps 3–4 carry the same update time. */
const SAME_TIME = process.env.SAME_TIME === '1'
/** REPLAY_NEWER=1: the reprocessing stamps every event 1 ms later than the original. */
const REPLAY_NEWER = process.env.REPLAY_NEWER === '1'

export function entities(n: number, r: Rng): Entity[] {
  const out: Entity[] = []
  for (let id = 0; id < n; id++) {
    const amount = r.int(1_000, 1_000_000) * 100 + r.int(1, 99)
    const createdAt = 1_000_000 + id * 7
    const address = `addr-${id}`
    const txid = `tx-${id}`
    const kind = r.next()
    const terminal: Status = kind < 0.8 ? 'completed' : 'failed'
    const broadcast = kind < 0.9 // one failed transaction in two fails before it is broadcast
    let step = 0
    const e = (status: Status, a: string | null, t: string | null): Snapshot =>
      ({ amount, createdAt, updatedAt: createdAt + (SAME_TIME ? Math.ceil(++step / 2) : ++step) * STEP_MS, txid: t, address: a, status })
    const events = [e('pending', null, null), e('pending', address, null)]
    if (broadcast) events.push(e('processing', address, txid))
    events.push(e(terminal, address, broadcast ? txid : null))
    // the newer mapper keeps fewer decimals of the amount
    out.push({ id, events, amountV2: Math.floor(amount / 100) * 100 })
  }
  return out
}

type Job = { id: number; row: TransactionWrite }
export const toWrite = (id: number, s: Snapshot): TransactionWrite => ({
  sourceType: 'provider', sourceExternalId: `ext-${id}`,
  cryptoAmount: s.amount, sourceCreatedAt: s.createdAt, sourceUpdatedAt: s.updatedAt,
  txid: s.txid, paymentAddress: s.address,
  status: { to: s.status, allowedFrom: ALLOWED_FROM[s.status] },
})

/** ORDERED=1 delivers every entity in its real order, once, with full snapshots (what example-based tests do). */
const ORDERED = process.env.ORDERED === '1'
/** BURST=1 delivers the events of one entity together instead of spreading them over the whole run. */
const BURST = process.env.BURST === '1'

/** Phase 1: live delivery. Duplicates, compact callbacks, random order. */
function live(es: Entity[], r: Rng): Job[] {
  const jobs: Job[] = []
  for (const en of es) {
    en.events.forEach((s, k) => {
      const compact = !ORDERED && k > 0 && r.next() < COMPACT
      const job = { id: en.id, row: toWrite(en.id, compact ? { ...s, txid: null, address: null } : s) }
      jobs.push(job)
      if (!ORDERED && r.next() < DUPLICATED) jobs.push(job)
    })
  }
  if (ORDERED) return jobs
  if (!BURST) return r.shuffle(jobs)
  // the deliveries of one entity arrive together, in random order, so several instances write the same key at once
  const byEntity = new Map<number, Job[]>()
  for (const j of jobs) byEntity.set(j.id, [...(byEntity.get(j.id) ?? []), j])
  return [...byEntity.values()].flatMap(js => r.shuffle(js))
}

/** Phase 2: a reprocessing job replays the full history of some entities through a newer mapper. */
function replay(es: Entity[], r: Rng): Job[] {
  if (ORDERED) return []
  return es.filter(() => r.next() < REPLAYED)
    .flatMap(en => en.events.map(s => ({ id: en.id, row: toWrite(en.id, { ...s, amount: en.amountV2, updatedAt: s.updatedAt + (REPLAY_NEWER ? 1 : 0) }) })))
}

// ---------- write strategies
const PERF = process.env.PERF === '1'
type Apply = ApplyTo<TransactionWrite>

const COLS = '(source_type, source_external_id, crypto_amount, source_created_at, source_updated_at, txid, payment_address, status)'
const flat = (w: TransactionWrite) =>
  [w.sourceType, w.sourceExternalId, w.cryptoAmount, w.sourceCreatedAt, w.sourceUpdatedAt, w.txid ?? null, w.paymentAddress ?? null, w.status.to]
const DERIVED = deriveUpsert(TABLE, transactionPolicies)
const ZONES = deriveZones(transactionPolicies, FLOWS, ALLOWED_FROM)
const AUDIT = deriveAudit(TABLE, transactionPolicies, ZONES, TERMINAL)
/** A final record that the delivered events themselves leave without a SET_ONCE value. */
const incompleteAtSource = (status: string, txid: unknown, address: unknown) =>
  ZONES.transit.some(z => z.status === status && z.filled[0] === (txid != null) && z.filled[1] === (address != null))

/** Read, check in application code, write only what changed. `lock` adds FOR UPDATE to the read. */
const checksInApp = (lock: boolean): Apply => async (c, w) => {
  await c.query('BEGIN')
  const ins = await c.query(`INSERT INTO ${TABLE} ${COLS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (source_type, source_external_id) DO NOTHING RETURNING id`, flat(w))
  if (ins.rowCount === 0) {
    const { rows: [cur] } = await c.query(
      `SELECT id, source_updated_at, txid, payment_address, status FROM ${TABLE}
       WHERE source_type = $1 AND source_external_id = $2${lock ? ' FOR UPDATE' : ''}`, [w.sourceType, w.sourceExternalId])
    await sleep(Math.random() * 2) // handler work between read and write
    const set: string[] = []
    const args: unknown[] = [cur.id]
    const assign = (col: string, v: unknown) => { args.push(v); set.push(`${col} = $${args.length}`) }
    if (Number(cur.source_updated_at) < w.sourceUpdatedAt) assign('source_updated_at', w.sourceUpdatedAt)
    if (cur.txid === null && w.txid != null) assign('txid', w.txid)
    if (cur.payment_address === null && w.paymentAddress != null) assign('payment_address', w.paymentAddress)
    if (w.status.allowedFrom.includes(cur.status)) assign('status', w.status.to)
    if (set.length) await c.query(`UPDATE ${TABLE} SET ${set.join(', ')} WHERE id = $1`, args)
  }
  await c.query('COMMIT')
}

export const STRATEGIES: Record<string, Apply> = {
  /** What an ORM does for find-then-save when nobody declared what makes the row unique. */
  A_save: async (c, w) => {
    await c.query('BEGIN')
    const { rows } = await c.query(
      `SELECT id FROM ${TABLE} WHERE source_type = $1 AND source_external_id = $2 ORDER BY id LIMIT 1`,
      [w.sourceType, w.sourceExternalId])
    await sleep(Math.random() * 2)
    if (rows.length === 0) {
      await c.query(`INSERT INTO ${TABLE} ${COLS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, flat(w))
    } else {
      await c.query(`UPDATE ${TABLE} SET crypto_amount = $2, source_created_at = $3, source_updated_at = $4,
        txid = $5, payment_address = $6, status = $7 WHERE id = $1`, [rows[0].id, ...flat(w).slice(2)])
    }
    await c.query('COMMIT')
  },

  /** What an ORM upsert emits: the key is declared, every other column is overwritten. */
  B_overwrite_upsert: async (c, w) => {
    await c.query(`INSERT INTO ${TABLE} ${COLS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (source_type, source_external_id) DO UPDATE SET
        crypto_amount = EXCLUDED.crypto_amount, source_created_at = EXCLUDED.source_created_at,
        source_updated_at = EXCLUDED.source_updated_at, txid = EXCLUDED.txid,
        payment_address = EXCLUDED.payment_address, status = EXCLUDED.status`, flat(w))
  },

  /**
   * The usual fix for stale events: last write wins by source timestamp. The whole event is applied or dropped,
   * and a value the event does not carry keeps the stored one.
   */
  E_guarded_upsert: async (c, w) => {
    await c.query(`INSERT INTO ${TABLE} ${COLS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (source_type, source_external_id) DO UPDATE SET
        crypto_amount = EXCLUDED.crypto_amount, source_created_at = EXCLUDED.source_created_at,
        source_updated_at = EXCLUDED.source_updated_at,
        txid = COALESCE(EXCLUDED.txid, ${TABLE}.txid),
        payment_address = COALESCE(EXCLUDED.payment_address, ${TABLE}.payment_address),
        status = EXCLUDED.status
      WHERE EXCLUDED.source_updated_at > ${TABLE}.source_updated_at`, flat(w))
  },

  /** The guard of E moved from the row to each field: a newer event sets amount and status, a stored value is kept. */
  F_per_field_guard: async (c, w) => {
    const newer = `EXCLUDED.source_updated_at > ${TABLE}.source_updated_at`
    await c.query(`INSERT INTO ${TABLE} ${COLS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (source_type, source_external_id) DO UPDATE SET
        crypto_amount = CASE WHEN ${newer} THEN EXCLUDED.crypto_amount ELSE ${TABLE}.crypto_amount END,
        source_created_at = CASE WHEN ${newer} THEN EXCLUDED.source_created_at ELSE ${TABLE}.source_created_at END,
        source_updated_at = GREATEST(${TABLE}.source_updated_at, EXCLUDED.source_updated_at),
        txid = COALESCE(${TABLE}.txid, EXCLUDED.txid),
        payment_address = COALESCE(${TABLE}.payment_address, EXCLUDED.payment_address),
        status = CASE WHEN ${newer} THEN EXCLUDED.status ELSE ${TABLE}.status END`, flat(w))
  },

  C_checks_in_app: checksInApp(false),
  C2_checks_in_app_locked: checksInApp(true),

  D_derived_upsert: async (c, w) => {
    await c.query(DERIVED, upsertParams(transactionPolicies, w))
  },
}

/** A statement written by a language model (llm/), with the eight values of an event as $1..$8. */
if (process.env.GEN_SQL_FILE) {
  const generated = readFileSync(process.env.GEN_SQL_FILE, 'utf8')
  STRATEGIES.G_generated = async (c, w) => { await c.query(generated, flat(w)) }
}

/** Variants: `<strategy>+trigger` (flat, generated) and `<strategy>+generic_trigger` (catalog-driven, from the article). */
export const VARIANTS = [
  ...Object.keys(STRATEGIES),
  'B_overwrite_upsert+trigger', 'B_overwrite_upsert+merge_trigger', 'E_guarded_upsert+merge_trigger',
  'D_derived_upsert+trigger', 'D_derived_upsert+generic_trigger',
]

export type Metrics = {
  entities: number; events: number
  duplicate_rows: number; immutable_changed: number; set_once_lost: number
  monotonic_moved_back: number; wrong_status: number; correct: number; refused_writes: number
  refused_immutable: number; refused_set_once: number; refused_monotonic: number; refused_status: number
  events_per_s: number; p50_ms: number; p99_ms: number
  audit_duplicate_key: number; audit_impossible: number; audit_not_finished: number; audit_incomplete: number
  wrong_found: number; correct_flagged: number
  incomplete_at_source: number; named_incomplete_at_source: number; named_complete: number
  missed_amount_only: number; missed_same_shape: number
}

export async function setup(pool: Pool, variant: string) {
  const [strategy, tier] = variant.split('+')
  await pool.query(DDL)
  if (strategy === 'A_save') await pool.query(`CREATE INDEX ON ${TABLE} (source_type, source_external_id)`)
  else await pool.query(deriveUniqueConstraint(TABLE, transactionPolicies))
  if (tier === 'trigger') await pool.query(deriveTrigger(TABLE, transactionPolicies, ALLOWED_FROM))
  if (tier === 'merge_trigger') await pool.query(deriveMergeTrigger(TABLE, transactionPolicies, ALLOWED_FROM))
  if (tier === 'generic_trigger') {
    await pool.query(deriveComments(TABLE, transactionPolicies, ALLOWED_FROM))
    await pool.query(GENERIC_TRIGGER(TABLE))
  }
  return STRATEGIES[strategy]
}

export async function run(variant: string, es: Entity[], seed: number): Promise<Metrics> {
  const r = rng(seed)
  const pool = new Pool({ host: process.env.PGHOST ?? '/tmp', user: process.env.PGUSER ?? 'postgres', max: 2 })
  await setup(pool, variant)
  const way = { module: __filename, registry: 'STRATEGIES', key: variant.split('+')[0] }
  // INTERLEAVED=1 mixes the reprocessing into live delivery, so the newer mapper may write a row first.
  const INTERLEAVED = process.env.INTERLEAVED === '1'
  const liveJobs = live(es, r)
  const replayJobs = PERF ? [] : replay(es, r)
  const phase1 = INTERLEAVED ? r.shuffle([...liveJobs, ...replayJobs]) : liveJobs
  const phase2 = INTERLEAVED ? [] : replayJobs
  const first = await drain(way, phase1.map(j => j.row))
  const second = await drain(way, phase2.map(j => j.row))
  const lat = first.lat, wall = first.wallMs
  const refused = first.refused + second.refused
  const refusedBy: Record<string, number> = { IMMUTABLE: 0, SET_ONCE: 0, MONOTONIC: 0, CONTROLLED_MUTABLE: 0 }
  for (const d of [first, second]) for (const [by, n] of Object.entries(d.refusedBy)) refusedBy[by] += n

  // What in-order, exactly-once delivery of everything that was delivered would have produced.
  const expected = new Map(es.map(en => [`ext-${en.id}`, {
    amount: en.events[0].amount, createdAt: en.events[0].createdAt, updatedAt: 0,
    txid: null as string | null, address: null as string | null, status: en.events[en.events.length - 1].status,
  }]))
  for (const { row } of [...phase1, ...phase2]) {
    const x = expected.get(row.sourceExternalId)!
    x.updatedAt = Math.max(x.updatedAt, row.sourceUpdatedAt)
    x.txid ??= row.txid ?? null
    x.address ??= row.paymentAddress ?? null
  }

  const { rows } = await pool.query(
    `SELECT source_external_id AS key, count(*) OVER (PARTITION BY source_external_id)::int AS copies,
            crypto_amount, source_created_at, source_updated_at, txid, payment_address, status
     FROM ${TABLE} ORDER BY id`)
  // the audit sees only the table; the oracle below knows what was delivered
  const findings = new Map<string, string>()
  for (const f of (await pool.query(AUDIT)).rows) if (!findings.has(f.source_external_id)) findings.set(f.source_external_id, f.finding)
  await pool.end()

  lat.sort((x, y) => x - y)
  const q = (p: number) => Math.round(lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] * 100) / 100
  const m: Metrics = { entities: es.length, events: phase1.length + phase2.length,
    duplicate_rows: 0, immutable_changed: 0, set_once_lost: 0, monotonic_moved_back: 0, wrong_status: 0, correct: 0,
    refused_writes: refused,
    refused_immutable: refusedBy.IMMUTABLE, refused_set_once: refusedBy.SET_ONCE, refused_monotonic: refusedBy.MONOTONIC, refused_status: refusedBy.CONTROLLED_MUTABLE,
    events_per_s: Math.round(phase1.length / (wall / 1000)), p50_ms: q(0.5), p99_ms: q(0.99),
    audit_duplicate_key: 0, audit_impossible: 0, audit_not_finished: 0, audit_incomplete: 0, wrong_found: 0, correct_flagged: 0,
    incomplete_at_source: 0, named_incomplete_at_source: 0, named_complete: 0, missed_amount_only: 0, missed_same_shape: 0 }
  for (const f of findings.values()) m[`audit_${f.replace(/ /g, '_')}` as 'audit_impossible']++
  const seen = new Set<string>()
  for (const row of rows) {
    if (seen.has(row.key)) continue // judge the row a lookup by key returns first
    seen.add(row.key)
    const x = expected.get(row.key)!
    const bad = {
      duplicate_rows: row.copies > 1,
      immutable_changed: Number(row.crypto_amount) !== x.amount || Number(row.source_created_at) !== x.createdAt,
      set_once_lost: row.txid !== x.txid || row.payment_address !== x.address,
      monotonic_moved_back: Number(row.source_updated_at) < x.updatedAt,
      wrong_status: row.status !== x.status,
    }
    for (const [k, v] of Object.entries(bad)) if (v) m[k as keyof typeof bad]++
    const wrong = Object.values(bad).some(Boolean)
    if (!wrong) m.correct++
    if (findings.has(row.key)) wrong ? m.wrong_found++ : m.correct_flagged++
    const gap = incompleteAtSource(x.status, x.txid, x.address)
    if (gap) m.incomplete_at_source++
    if (findings.has(row.key) && !wrong) gap ? m.named_incomplete_at_source++ : m.named_complete++
    if (wrong && !findings.has(row.key))
      bad.immutable_changed && !bad.set_once_lost && !bad.wrong_status && !bad.monotonic_moved_back ? m.missed_amount_only++ : m.missed_same_shape++
  }
  return m
}
