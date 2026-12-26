/**
 * Order independence, checked against the real statement.
 *
 * For each scenario every distinct ordering of the events of one record (one of them delivered twice)
 * is applied to its own row through the derived upsert, and the distinct final rows are counted.
 * One final row means the result does not depend on order or repetition.
 *
 * The first scenario meets the conditions stated in the article. Each of the others removes one of them.
 */
import { writeFileSync } from 'node:fs'
import { Pool } from 'pg'
import { deriveUniqueConstraint, deriveUpsert, upsertParams } from './policy'
import { ALLOWED_FROM, DDL, TABLE, transactionPolicies, TransactionWrite } from './transaction'
import { entities, rng } from './experiment'
import { SHIPMENT_ALLOWED_FROM, SHIPMENT_DDL, SHIPMENT_TABLE, shipmentPolicies, ShipmentWrite } from './shipment'

/** All distinct orderings of a multiset (items compared by identity). */
function orderings<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs]
  const out: T[][] = []
  const seen = new Set<T>()
  xs.forEach((x, i) => {
    if (seen.has(x)) return
    seen.add(x)
    for (const rest of orderings([...xs.slice(0, i), ...xs.slice(i + 1)])) out.push([x, ...rest])
  })
  return out
}

type Tx = Omit<TransactionWrite, 'sourceType' | 'sourceExternalId'>
const tx = (status: string, allowedFrom: readonly string[], at: number, address: string | null, txid: string | null, amount = 1500): Tx =>
  ({ cryptoAmount: amount, sourceCreatedAt: 100, sourceUpdatedAt: at, paymentAddress: address, txid,
     status: { to: status, allowedFrom } as any })

const A = ALLOWED_FROM
const scenarios: Record<string, Tx[]> = {
  // created, address assigned, sent to the network, completed as a compact callback; the third arrives twice
  'conditions hold': (() => {
    const e3 = tx('processing', A.processing, 3, 'addr', 'tx')
    return [tx('pending', A.pending, 1, null, null), tx('pending', A.pending, 2, 'addr', null), e3, e3,
      tx('completed', A.completed, 4, null, null)]
  })(),
  'allowed statuses list only the direct predecessor': (() => {
    const e3 = tx('processing', ['pending'], 3, 'addr', 'tx')
    return [tx('pending', [], 1, null, null), tx('pending', [], 2, 'addr', null), e3, e3,
      tx('completed', ['processing'], 4, null, null)]
  })(),
  'lifecycle with a cycle (processing, on hold, processing)': (() => {
    const e2 = tx('processing', ['pending', 'on_hold'], 2, 'addr', 'tx')
    return [tx('pending', [], 1, null, null), e2, e2, tx('on_hold', ['processing'], 3, 'addr', 'tx'),
      tx('processing', ['pending', 'on_hold'], 4, 'addr', 'tx')]
  })(),
  'events name two alternative ends (completed and failed)': (() => {
    const e3 = tx('processing', A.processing, 3, 'addr', 'tx')
    return [tx('pending', A.pending, 1, null, null), e3, e3, tx('completed', A.completed, 4, 'addr', 'tx'),
      tx('failed', A.failed, 4, 'addr', 'tx')]
  })(),
  'sources disagree about an IMMUTABLE value': (() => {
    const e3 = tx('processing', A.processing, 3, 'addr', 'tx')
    return [tx('pending', A.pending, 1, null, null, 1499), tx('pending', A.pending, 2, 'addr', null), e3, e3,
      tx('completed', A.completed, 4, null, null)]
  })(),
  'events disagree about a SET_ONCE value': (() => {
    const e3 = tx('processing', A.processing, 3, 'addr', 'tx')
    return [tx('pending', A.pending, 1, null, null), tx('pending', A.pending, 2, 'addr', null), e3, e3,
      tx('completed', A.completed, 4, 'addr', 'tx-resent')]
  })(),
}

type Sh = Omit<ShipmentWrite, 'carrier' | 'trackingNumber'>
const S = SHIPMENT_ALLOWED_FROM
const sh = (status: keyof typeof S, at: number, pickedUpAt: number | null, signedBy: string | null, eta: number): Sh =>
  ({ weightGrams: 1200, acceptedAt: 100, carrierUpdatedAt: at, pickedUpAt, signedBy, estimatedDelivery: eta,
     status: { to: status, allowedFrom: S[status] } })
const shipment = (() => {
  const e2 = sh('in_transit', 2, 150, null, 920)
  return [sh('accepted', 1, null, null, 900), e2, e2, sh('out_for_delivery', 3, null, null, 910), sh('delivered', 4, 150, 'J. Doe', 910)]
})()

async function main() {
  const pool = new Pool({ host: process.env.PGHOST ?? '/tmp', user: process.env.PGUSER ?? 'postgres' })
  const out: Record<string, { orderings: number; finalRows: number }> = {}
  let generated = { records: 0, orderingsEach: 0, diverged: 0 }

  const upsert = deriveUpsert(TABLE, transactionPolicies)
  for (const [name, events] of Object.entries(scenarios)) {
    await pool.query(DDL)
    await pool.query(deriveUniqueConstraint(TABLE, transactionPolicies))
    const all = orderings(events)
    for (const [i, order] of all.entries())
      for (const e of order)
        await pool.query(upsert, upsertParams(transactionPolicies, { sourceType: 'provider', sourceExternalId: `o-${i}`, ...e } as TransactionWrite))
    const { rows } = await pool.query(
      `SELECT count(DISTINCT (crypto_amount, source_created_at, source_updated_at, txid, payment_address, status))::int AS n FROM ${TABLE}`)
    out[name] = { orderings: all.length, finalRows: rows[0].n }
  }

  for (const mode of ['by-monotonic', 'last-write'] as const) {
    await pool.query(SHIPMENT_DDL)
    await pool.query(deriveUniqueConstraint(SHIPMENT_TABLE, shipmentPolicies))
    const stmt = deriveUpsert(SHIPMENT_TABLE, shipmentPolicies, mode)
    const all = orderings(shipment)
    for (const [i, order] of all.entries())
      for (const e of order)
        await pool.query(stmt, upsertParams(shipmentPolicies, { carrier: 'carrier', trackingNumber: `o-${i}`, ...e } as ShipmentWrite))
    const { rows } = await pool.query(
      `SELECT count(DISTINCT (weight_grams, accepted_at, carrier_updated_at, picked_up_at, signed_by, status, estimated_delivery))::int AS n FROM ${SHIPMENT_TABLE}`)
    out[mode === 'by-monotonic' ? 'MUTABLE field follows the MONOTONIC field' : 'MUTABLE field takes the last write'] =
      { orderings: all.length, finalRows: rows[0].n }
  }
  // generated records: duplicates and compact callbacks as in the experiment, 20 random orderings of each
  {
    const r = rng(7)
    const N = 1000, K = 20
    await pool.query(DDL)
    await pool.query(deriveUniqueConstraint(TABLE, transactionPolicies))
    for (const en of entities(N, r)) {
      const events = en.events.flatMap((s, k) => {
        const compact = k > 0 && r.next() < 0.2
        const e = tx(s.status, A[s.status], s.updatedAt, compact ? null : s.address, compact ? null : s.txid, s.amount)
        return r.next() < 0.3 ? [e, e] : [e]
      })
      for (let k = 0; k < K; k++)
        for (const e of r.shuffle([...events]))
          await pool.query(upsert, upsertParams(transactionPolicies, { sourceType: `r-${en.id}`, sourceExternalId: `o-${k}`, ...e } as TransactionWrite))
    }
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM (SELECT source_type FROM ${TABLE} GROUP BY source_type
        HAVING count(DISTINCT (crypto_amount, source_created_at, source_updated_at, txid, payment_address, status)) > 1) d`)
    generated = { records: N, orderingsEach: K, diverged: rows[0].n }
  }
  await pool.end()

  for (const [name, r] of Object.entries(out)) console.log(`${r.finalRows === 1 ? 'converges' : 'diverges '}  ${r.finalRows} final row(s) over ${r.orderings} orderings  ${name}`)
  console.log(`${generated.diverged === 0 ? 'converges' : 'diverges '}  ${generated.diverged} of ${generated.records} generated records end in more than one row over ${generated.orderingsEach} random orderings each`)
  writeFileSync(process.env.OUT ?? 'results-convergence.json', JSON.stringify({ ...out, generated }, null, 1))
  if (generated.diverged !== 0 || out['conditions hold'].finalRows !== 1 || out['MUTABLE field follows the MONOTONIC field'].finalRows !== 1) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
