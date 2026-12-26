/**
 * Compile-time checks. This file is never executed: `npm run typecheck` passes only if
 * every line marked with @ts-expect-error is rejected by the compiler and every other line is accepted.
 */
import { Policies } from './policy'
import { ALLOWED_FROM, Transaction, TransactionKey, TransactionPatch, TransactionWrite } from './transaction'

// The key is exactly the BUSINESS_KEY fields.
const key: TransactionKey = { sourceType: 'provider', sourceExternalId: 'tx-1' }
// @ts-expect-error a lookup by a non-key field is not a lookup by identity
const notKey: TransactionKey = { sourceType: 'provider', txid: 'abc' }

// A write names the key, the immutable and monotonic fields, and a transition.
const write: TransactionWrite = {
  ...key,
  cryptoAmount: 1500,
  sourceCreatedAt: 1,
  sourceUpdatedAt: 2,
  status: { to: 'completed', allowedFrom: ALLOWED_FROM.completed },
}
// SET_ONCE fields are optional: they may arrive later.
const later: TransactionWrite = { ...write, txid: 'abc' }

// @ts-expect-error a write without the business key has no identity
const noKey: TransactionWrite = { cryptoAmount: 1, sourceCreatedAt: 1, sourceUpdatedAt: 2, status: write.status }
// @ts-expect-error a CONTROLLED_MUTABLE field cannot be assigned, only transitioned
const assigned: TransactionWrite = { ...write, status: 'completed' }
// @ts-expect-error a transition to a status outside the lifecycle
const unknown: TransactionWrite = { ...write, status: { to: 'archived', allowedFrom: [] } }

// This entity has no MUTABLE field, so a free-form update has nothing to touch.
const empty: TransactionPatch = {}
// @ts-expect-error IMMUTABLE fields are not part of any update
const amount: TransactionPatch = { cryptoAmount: 2 }
// @ts-expect-error neither are SET_ONCE fields
const txid: TransactionPatch = { txid: null }

// Totality: a field without a policy does not compile.
// @ts-expect-error status is not classified
const partial: Policies<Transaction> = {
  sourceType: 'BUSINESS_KEY', sourceExternalId: 'BUSINESS_KEY',
  cryptoAmount: 'IMMUTABLE', sourceCreatedAt: 'IMMUTABLE', sourceUpdatedAt: 'MONOTONIC',
  txid: 'SET_ONCE', paymentAddress: 'SET_ONCE',
}

void [notKey, later, noKey, assigned, unknown, empty, amount, txid, partial]
