/**
 * The experiment repeated on the second entity (src/shipment.ts): the same delivery (duplicates, compact
 * callbacks, random order, several instances, reprocessing by a newer mapper) and the single-statement ways of writing.
 *
 *   overwrite            INSERT .. ON CONFLICT DO UPDATE SET every column = EXCLUDED
 *   guarded              the same, applied only when the event is newer than the row; keeps non-null values
 *   derived, last write  the derived upsert with the MUTABLE field taking the last write
 *   derived              the derived upsert; the MUTABLE field follows the MONOTONIC field
 */
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import { rng } from './experiment'
import { Apply, drain, stopInstances } from './instances'
import { deriveUniqueConstraint, deriveUpsert, upsertParams } from './policy'
import { SHIPMENT_ALLOWED_FROM, SHIPMENT_DDL, SHIPMENT_TABLE as T, shipmentPolicies, ShipmentStatus, ShipmentWrite } from './shipment'

type Rng = ReturnType<typeof rng>
type Snapshot = { weight: number; acceptedAt: number; updatedAt: number; pickedUpAt: number | null; signedBy: string | null; status: ShipmentStatus; eta: number }
type Entity = { id: number; events: Snapshot[]; weightV2: number }

const DUPLICATED = 0.3, COMPACT = 0.2, REPLAYED = 0.2, DAY = 86_400

function entities(n: number, r: Rng): Entity[] {
  const out: Entity[] = []
  for (let id = 0; id < n; id++) {
    const weight = r.int(100, 30_000) * 10 + r.int(1, 9)
    const acceptedAt = 1_000_000 + id * 7
    const pickedUpAt = acceptedAt + r.int(1, 12) * 3_600
    const end: ShipmentStatus = r.next() < 0.85 ? 'delivered' : 'returned'
    let step = 0
    // the carrier revises the estimate at every step
    const e = (status: ShipmentStatus, p: number | null, s: string | null): Snapshot =>
      ({ weight, acceptedAt, updatedAt: acceptedAt + (++step) * 100, pickedUpAt: p, signedBy: s, status, eta: acceptedAt + r.int(1, 9) * DAY })
    const events = [e('accepted', null, null), e('in_transit', pickedUpAt, null), e('out_for_delivery', pickedUpAt, null)]
    events.push(e(end, pickedUpAt, end === 'delivered' ? `recipient-${id}` : null))
    out.push({ id, events, weightV2: Math.floor(weight / 10) * 10 }) // the newer mapper rounds the weight
  }
  return out
}

type Job = { row: ShipmentWrite }
const toWrite = (id: number, s: Snapshot): ShipmentWrite => ({
  carrier: 'carrier', trackingNumber: `trk-${id}`,
  weightGrams: s.weight, acceptedAt: s.acceptedAt, carrierUpdatedAt: s.updatedAt,
  pickedUpAt: s.pickedUpAt, signedBy: s.signedBy, estimatedDelivery: s.eta,
  status: { to: s.status, allowedFrom: SHIPMENT_ALLOWED_FROM[s.status] },
})

const COLS = '(carrier, tracking_number, weight_grams, accepted_at, carrier_updated_at, picked_up_at, signed_by, status, estimated_delivery)'
const flat = (w: ShipmentWrite) => [w.carrier, w.trackingNumber, w.weightGrams, w.acceptedAt, w.carrierUpdatedAt,
  w.pickedUpAt ?? null, w.signedBy ?? null, w.status.to, w.estimatedDelivery]
const OVERWRITE = `INSERT INTO ${T} ${COLS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
  ON CONFLICT (carrier, tracking_number) DO UPDATE SET
    weight_grams = EXCLUDED.weight_grams, accepted_at = EXCLUDED.accepted_at, carrier_updated_at = EXCLUDED.carrier_updated_at,
    picked_up_at = EXCLUDED.picked_up_at, signed_by = EXCLUDED.signed_by, status = EXCLUDED.status,
    estimated_delivery = EXCLUDED.estimated_delivery`
const GUARDED = `INSERT INTO ${T} ${COLS} VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
  ON CONFLICT (carrier, tracking_number) DO UPDATE SET
    weight_grams = EXCLUDED.weight_grams, accepted_at = EXCLUDED.accepted_at, carrier_updated_at = EXCLUDED.carrier_updated_at,
    picked_up_at = COALESCE(EXCLUDED.picked_up_at, ${T}.picked_up_at), signed_by = COALESCE(EXCLUDED.signed_by, ${T}.signed_by),
    status = EXCLUDED.status, estimated_delivery = EXCLUDED.estimated_delivery
  WHERE EXCLUDED.carrier_updated_at > ${T}.carrier_updated_at`

const WAYS: Record<string, (w: ShipmentWrite) => [string, unknown[]]> = {
  overwrite: w => [OVERWRITE, flat(w)],
  guarded: w => [GUARDED, flat(w)],
  derived_last_write: w => [deriveUpsert(T, shipmentPolicies, 'last-write'), upsertParams(shipmentPolicies, w)],
  derived: w => [deriveUpsert(T, shipmentPolicies), upsertParams(shipmentPolicies, w)],
}

/** The same ways as an instance applies them. */
export const SHIPMENT_APPLY: Record<string, Apply<ShipmentWrite>> = Object.fromEntries(
  Object.entries(WAYS).map(([k, f]) => [k, async (c, w) => { const [sql, args] = f(w); await c.query(sql, args) }]))

type Metrics = { weight_changed: number; value_missing: number; time_behind: number; wrong_status: number; stale_estimate: number; correct: number }

async function run(way: string, es: Entity[], seed: number): Promise<Metrics> {
  const r = rng(seed)
  const pool = new Pool({ host: process.env.PGHOST ?? '/tmp', user: process.env.PGUSER ?? 'postgres', max: 2 })
  await pool.query(SHIPMENT_DDL)
  await pool.query(deriveUniqueConstraint(T, shipmentPolicies))
  const live: Job[] = []
  for (const en of es) en.events.forEach((s, k) => {
    const compact = k > 0 && r.next() < COMPACT
    const job = { row: toWrite(en.id, compact ? { ...s, pickedUpAt: null, signedBy: null } : s) }
    live.push(job)
    if (r.next() < DUPLICATED) live.push(job)
  })
  r.shuffle(live)
  const replay = es.filter(() => r.next() < REPLAYED)
    .flatMap(en => en.events.map(s => ({ row: toWrite(en.id, { ...s, weight: en.weightV2 }) })))

  const from = { module: __filename, registry: 'SHIPMENT_APPLY', key: way }
  await drain(from, live.map(j => j.row))
  await drain(from, replay.map(j => j.row))

  // What in-order, exactly-once delivery of everything that was delivered would have produced.
  const expected = new Map(es.map(en => {
    const last = en.events[en.events.length - 1]
    return [`trk-${en.id}`, { weight: en.events[0].weight, updatedAt: last.updatedAt, status: last.status, eta: last.eta,
      pickedUpAt: null as number | null, signedBy: null as string | null }]
  }))
  for (const { row } of [...live, ...replay]) {
    const x = expected.get(row.trackingNumber)!
    x.pickedUpAt ??= row.pickedUpAt ?? null
    x.signedBy ??= row.signedBy ?? null
  }
  const { rows } = await pool.query(`SELECT * FROM ${T}`)
  await pool.end()
  const m: Metrics = { weight_changed: 0, value_missing: 0, time_behind: 0, wrong_status: 0, stale_estimate: 0, correct: 0 }
  for (const row of rows) {
    const x = expected.get(row.tracking_number)!
    const bad = {
      weight_changed: Number(row.weight_grams) !== x.weight,
      value_missing: (row.picked_up_at === null ? null : Number(row.picked_up_at)) !== x.pickedUpAt || row.signed_by !== x.signedBy,
      time_behind: Number(row.carrier_updated_at) < x.updatedAt,
      wrong_status: row.status !== x.status,
      stale_estimate: Number(row.estimated_delivery) !== x.eta,
    }
    for (const [k, v] of Object.entries(bad)) if (v) m[k as keyof typeof bad]++
    if (!Object.values(bad).some(Boolean)) m.correct++
  }
  return m
}

async function main() {
  const RUNS = Number(process.argv[2] ?? 5), N = Number(process.argv[3] ?? 1000)
  const out: Record<string, Metrics[]> = {}
  for (const way of Object.keys(WAYS)) {
    const runs: Metrics[] = []
    for (let i = 0; i < RUNS; i++) runs.push(await run(way, entities(N, rng(300 + i)), 400 + i))
    out[way] = runs
    const range = Object.fromEntries((Object.keys(runs[0]) as (keyof Metrics)[]).map(k => {
      const x = runs.map(r => r[k]); const lo = Math.min(...x), hi = Math.max(...x)
      return [k, lo === hi ? `${lo}` : `${lo}–${hi}`]
    }))
    console.log(way, JSON.stringify(range))
  }
  writeFileSync(process.env.OUT ?? 'results-shipment.json', JSON.stringify(out, null, 1))
  stopInstances()
}

if (process.env.FPE_INSTANCE !== '1') main().catch(e => { console.error(e); process.exit(1) })
