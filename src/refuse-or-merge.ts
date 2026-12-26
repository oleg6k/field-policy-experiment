/**
 * Refuse or merge: the same policies applied to a late or compact event in two ways.
 * Each case is a short history of one transaction, written through every setup below.
 */
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import { setup } from './experiment'
import { ALLOWED_FROM, Status, TABLE, TransactionWrite } from './transaction'

const ev = (status: Status, at: number, address: string | null, txid: string | null): TransactionWrite => ({
  sourceType: 'provider', sourceExternalId: 'tx-1', cryptoAmount: 1500, sourceCreatedAt: 1000, sourceUpdatedAt: at,
  paymentAddress: address, txid, status: { to: status, allowedFrom: ALLOWED_FROM[status] },
})
type Row = { status: string; txid: string | null; address: string | null; at: number; amount: number }
const CASES: Record<string, { events: TransactionWrite[]; expected: Row }> = {
  'late event: processing from 10:05 arrives after completed from 10:07': {
    events: [ev('pending', 1000, 'addr', null), ev('completed', 1007, 'addr', '9f3c'), ev('processing', 1005, 'addr', '9f3c')],
    expected: { status: 'completed', txid: '9f3c', address: 'addr', at: 1007, amount: 1500 },
  },
  'compact callback: completed from 10:08 without identifier after processing from 10:05': {
    events: [ev('pending', 1000, 'addr', null), ev('processing', 1005, 'addr', '9f3c'), ev('completed', 1008, null, null)],
    expected: { status: 'completed', txid: '9f3c', address: 'addr', at: 1008, amount: 1500 },
  },
  'delayed complete event: compact completed from 10:08 arrives before completed from 10:07': {
    events: [ev('pending', 1000, 'addr', null), ev('completed', 1008, null, null), ev('completed', 1007, 'addr', '9f3c')],
    expected: { status: 'completed', txid: '9f3c', address: 'addr', at: 1008, amount: 1500 },
  },
}
const SETUPS = ['B_overwrite_upsert', 'E_guarded_upsert', 'B_overwrite_upsert+trigger', 'B_overwrite_upsert+merge_trigger',
  'E_guarded_upsert+merge_trigger', 'D_derived_upsert']

async function main() {
  const pool = new Pool({ host: process.env.PGHOST ?? '/tmp', user: process.env.PGUSER ?? 'postgres' })
  const out: Record<string, Record<string, { correct: boolean; refused: string[]; row: Row }>> = {}
  const read = async (): Promise<Row> => (await pool.query(
    `SELECT status, txid, payment_address AS address, source_updated_at::int AS at, crypto_amount::int AS amount FROM ${TABLE}`)).rows[0]
  for (const [name, c] of Object.entries(CASES)) {
    out[name] = {}
    for (const s of SETUPS) {
      const apply = await setup(pool, s)
      const client = await pool.connect()
      const refused: string[] = []
      for (const e of c.events) {
        try { await apply(client, e) } catch (err: any) {
          if (err.code !== '23514') throw err
          refused.push(err.message)
        }
      }
      client.release()
      const row = await read()
      out[name][s] = { correct: JSON.stringify(row) === JSON.stringify(c.expected), refused, row }
    }
  }
  // a write made by hand: someone changes the amount at the console
  const manual: Record<string, string> = {}
  for (const s of ['B_overwrite_upsert+trigger', 'B_overwrite_upsert+merge_trigger']) {
    const apply = await setup(pool, s)
    const client = await pool.connect()
    await apply(client, ev('pending', 1000, 'addr', null))
    client.release()
    try {
      await pool.query(`UPDATE ${TABLE} SET crypto_amount = 1400`)
      manual[s] = `no error, amount is ${(await read()).amount}`
    } catch (err: any) { manual[s] = `refused: ${err.message}` }
  }
  // a write made by hand: someone resets a finished transaction to pending
  const manualStatus: Record<string, string> = {}
  for (const s of ['B_overwrite_upsert+trigger', 'B_overwrite_upsert+merge_trigger']) {
    const apply = await setup(pool, s)
    const client = await pool.connect()
    await apply(client, ev('completed', 1007, 'addr', '9f3c'))
    client.release()
    try {
      await pool.query(`UPDATE ${TABLE} SET status = 'pending'`)
      manualStatus[s] = `no error, status is ${(await read()).status}`
    } catch (err: any) { manualStatus[s] = `refused: ${err.message}` }
  }
  await pool.end()

  for (const [name, r] of Object.entries(out)) {
    console.log(name)
    for (const [s, x] of Object.entries(r))
      console.log(`  ${x.correct ? 'correct' : 'WRONG  '}  ${s.padEnd(34)} ${JSON.stringify(x.row)}${x.refused.length ? '  refused: ' + x.refused.join('; ') : ''}`)
  }
  console.log('manual UPDATE of the amount')
  for (const [s, x] of Object.entries(manual)) console.log(`  ${s.padEnd(34)} ${x}`)
  console.log('manual reset of the status to pending')
  for (const [s, x] of Object.entries(manualStatus)) console.log(`  ${s.padEnd(34)} ${x}`)
  writeFileSync(process.env.OUT ?? 'results-refuse-or-merge-cases.json', JSON.stringify({ cases: out, manual, manualStatus }, null, 1))
  const ok = Object.values(out).every(r => r['B_overwrite_upsert+merge_trigger'].correct && r['D_derived_upsert'].correct)
  if (!ok) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
