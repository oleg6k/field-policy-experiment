/**
 * The audit on a live table with deliberate errors.
 * A correct table of N transactions is written by the derived upsert, then rows are changed by hand
 * and the audit query is asked what it names.
 */
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import { entities, rng, setup, toWrite } from './experiment'
import { deriveAudit, deriveZones } from './audit'
import { ALLOWED_FROM, FLOWS, TABLE, TERMINAL, transactionPolicies } from './transaction'

const N = Number(process.argv[2] ?? 5000)
const K = Number(process.argv[3] ?? 100)
const RECENT = 0.15 // the newest transactions are still in progress
const STUCK = 0.03  // old transactions whose last events never arrived

type Row = { key: string; status: string; txid: string | null; address: string | null }
const KINDS: { name: string; set: string; from: (r: Row, kind: string) => boolean }[] = [
  { name: 'status reset to pending for a retry', set: `status = 'pending'`, from: (r, k) => k === 'finished' },
  { name: 'status moved back to processing', set: `status = 'processing'`, from: (r, k) => k === 'finished' && r.txid !== null },
  { name: 'address cleared', set: `payment_address = NULL`, from: (r, k) => k === 'finished' && r.txid !== null },
  { name: 'network identifier entered before the transfer was sent', set: `txid = 'by-hand'`, from: (r, k) => k === 'recent' && r.status === 'pending' && r.txid === null },
  { name: 'network identifier cleared', set: `txid = NULL`, from: (r, k) => k === 'finished' && r.status === 'completed' && r.txid !== null },
  { name: 'stuck transaction closed by hand', set: `status = 'completed'`, from: (r, k) => k === 'stuck' },
  { name: 'amount corrected', set: `crypto_amount = crypto_amount - 100`, from: (r, k) => k === 'finished' },
  { name: 'network identifier replaced', set: `txid = 'other'`, from: (r, k) => k === 'finished' && r.txid !== null },
  { name: 'outcome changed from completed to failed', set: `status = 'failed'`, from: (r, k) => k === 'finished' && r.status === 'completed' && r.txid !== null },
]

async function main() {
  const r = rng(11)
  const pool = new Pool({ host: process.env.PGHOST ?? '/tmp', user: process.env.PGUSER ?? 'postgres' })
  const apply = await setup(pool, 'D_derived_upsert')
  const es = entities(N, r)
  const firstRecent = Math.floor(N * (1 - RECENT))
  const kind = new Map<string, string>()
  const client = await pool.connect()
  for (const en of es) {
    const k = en.id >= firstRecent ? 'recent' : r.next() < STUCK ? 'stuck' : 'finished'
    kind.set(`ext-${en.id}`, k)
    const upTo = k === 'finished' ? en.events.length : r.int(1, en.events.length - 1)
    const jobs = en.events.slice(0, upTo).flatMap((s, i) => {
      const compact = i > 0 && r.next() < 0.2
      const w = toWrite(en.id, compact ? { ...s, txid: null, address: null } : s)
      return r.next() < 0.3 ? [w, w] : [w]
    })
    for (const w of r.shuffle(jobs)) await apply(client, w)
  }
  const zones = deriveZones(transactionPolicies, FLOWS, ALLOWED_FROM)
  const settled = `"source_created_at" < ${es[firstRecent].events[0].createdAt}`
  const AUDIT = deriveAudit(TABLE, transactionPolicies, zones, TERMINAL, settled)
  const audit = async () => new Map<string, string>((await client.query(AUDIT)).rows.map(x => [x.source_external_id, x.finding]))
  const tally = (keys: string[], named: Map<string, string>) => {
    const by: Record<string, number> = {}
    for (const key of keys) { const f = named.get(key); if (f) by[f] = (by[f] ?? 0) + 1 }
    return by
  }

  // before any change: what the audit names in a table written correctly
  const before = await audit()
  const keysOf = (k: string) => [...kind].filter(([, v]) => v === k).map(([key]) => key)
  const baseline = Object.fromEntries(['finished', 'stuck', 'recent'].map(k =>
    [k, { rows: keysOf(k).length, named: tally(keysOf(k), before) }]))

  // deliberate errors, K rows of each kind, each row changed once
  const rows: Row[] = (await client.query(
    `SELECT source_external_id AS key, status, txid, payment_address AS address FROM ${TABLE} ORDER BY id`)).rows
  const used = new Set<string>()
  const changed: Record<string, string[]> = {}
  for (const kd of KINDS) {
    const pool2 = r.shuffle(rows.filter(x => !used.has(x.key) && (kind.get(x.key) === 'stuck' || !before.has(x.key)) && kd.from(x, kind.get(x.key)!)))
    changed[kd.name] = pool2.slice(0, K).map(x => x.key)
    for (const key of changed[kd.name]) {
      used.add(key)
      await client.query(`UPDATE ${TABLE} SET ${kd.set} WHERE source_external_id = $1`, [key])
    }
  }
  const after = await audit()
  client.release()
  await pool.end()

  const injected = KINDS.map(kd => ({ error: kd.name, rows: changed[kd.name].length,
    named: changed[kd.name].filter(k => after.has(k)).length, as: tally(changed[kd.name], after) }))
  const untouched = [...kind.keys()].filter(k => !used.has(k))
  const newlyNamed = untouched.filter(k => after.has(k) && !before.has(k)).length
  console.log(`table: ${N} transactions`, JSON.stringify(baseline))
  for (const x of injected) console.log(`${String(x.named).padStart(4)} of ${String(x.rows).padStart(4)} named  ${x.error}  ${JSON.stringify(x.as)}`)
  console.log(`untouched rows newly named after the changes: ${newlyNamed}`)
  writeFileSync(process.env.OUT ?? 'results-audit-injected.json', JSON.stringify({ transactions: N, baseline, injected, newlyNamed }, null, 1))
}

main().catch(e => { console.error(e); process.exit(1) })
