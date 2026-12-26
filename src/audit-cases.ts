/**
 * What the audit sees of writes that bypass the statement.
 * Each case takes a correct row, changes it by hand, and asks the audit query what it names.
 */
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import { setup } from './experiment'
import { deriveAudit, deriveZones } from './audit'
import { ALLOWED_FROM, FLOWS, Status, TABLE, TERMINAL, transactionPolicies, TransactionWrite } from './transaction'

const ev = (id: string, status: Status, at: number, address: string | null, txid: string | null): TransactionWrite => ({
  sourceType: 'provider', sourceExternalId: id, cryptoAmount: 1500, sourceCreatedAt: 1000, sourceUpdatedAt: at,
  paymentAddress: address, txid, status: { to: status, allowedFrom: ALLOWED_FROM[status] },
})
const completed = (id: string) => [ev(id, 'pending', 1000, 'addr', null), ev(id, 'processing', 1005, 'addr', '9f3c'), ev(id, 'completed', 1007, 'addr', '9f3c')]
const failedEarly = (id: string) => [ev(id, 'pending', 1000, 'addr', null), ev(id, 'failed', 1003, 'addr', null)]
const waiting = (id: string) => [ev(id, 'pending', 1000, 'addr', null)]

const CASES: { name: string; base: (id: string) => TransactionWrite[]; change: string | null }[] = [
  { name: 'untouched: completed', base: completed, change: null },
  { name: 'untouched: failed before it was sent', base: failedEarly, change: null },
  { name: 'status reset for a retry', base: completed, change: `status = 'pending'` },
  { name: 'address cleared', base: completed, change: `payment_address = NULL` },
  { name: 'network identifier entered before the transfer was sent', base: waiting, change: `txid = 'by-hand'` },
  { name: 'network identifier cleared', base: completed, change: `txid = NULL` },
  { name: 'closed by hand', base: waiting, change: `status = 'completed'` },
  { name: 'amount corrected', base: completed, change: `crypto_amount = 1400` },
  { name: 'network identifier replaced', base: completed, change: `txid = 'other'` },
  { name: 'outcome swapped to failed', base: completed, change: `status = 'failed'` },
]

async function main() {
  const pool = new Pool({ host: process.env.PGHOST ?? '/tmp', user: process.env.PGUSER ?? 'postgres' })
  const apply = await setup(pool, 'D_derived_upsert')
  const client = await pool.connect()
  for (const [i, c] of CASES.entries()) {
    for (const e of c.base(`case-${i}`)) await apply(client, e)
    if (c.change) await client.query(`UPDATE ${TABLE} SET ${c.change} WHERE source_external_id = $1`, [`case-${i}`])
  }
  client.release()
  const zones = deriveZones(transactionPolicies, FLOWS, ALLOWED_FROM)
  const named = new Map<string, string>()
  for (const r of (await pool.query(deriveAudit(TABLE, transactionPolicies, zones, TERMINAL))).rows) named.set(r.source_external_id, r.finding)
  await pool.end()
  const out = CASES.map((c, i) => ({ case: c.name, change: c.change, finding: named.get(`case-${i}`) ?? null }))
  for (const o of out) console.log(`${(o.finding ?? 'not named').padEnd(13)} ${o.case}${o.change ? `  (SET ${o.change})` : ''}`)
  writeFileSync(process.env.OUT ?? 'results-audit-cases.json', JSON.stringify(out, null, 1))
}

main().catch(e => { console.error(e); process.exit(1) })
