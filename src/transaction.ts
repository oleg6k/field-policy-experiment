/** The entity from the article and its policy map. */
import { Flow } from './audit'
import { Key, Patch, Policies, WriteInput } from './policy'

export type Status = 'pending' | 'processing' | 'completed' | 'failed'

export interface Transaction {
  sourceType: string
  sourceExternalId: string
  cryptoAmount: number
  sourceCreatedAt: number
  sourceUpdatedAt: number
  txid: string | null
  paymentAddress: string | null
  status: Status
}

export const TABLE = 'transaction_data'

export const transactionPolicies = {
  sourceType: 'BUSINESS_KEY',
  sourceExternalId: 'BUSINESS_KEY',
  cryptoAmount: 'IMMUTABLE',
  sourceCreatedAt: 'IMMUTABLE',
  sourceUpdatedAt: 'MONOTONIC',
  txid: 'SET_ONCE',
  paymentAddress: 'SET_ONCE',
  status: 'CONTROLLED_MUTABLE',
} as const satisfies Policies<Transaction>

export type TransactionPolicies = typeof transactionPolicies
export type TransactionKey = Key<Transaction, TransactionPolicies>
export type TransactionWrite = WriteInput<Transaction, TransactionPolicies>
export type TransactionPatch = Patch<Transaction, TransactionPolicies>

/** The lifecycle lives in the domain. The repository only receives the set of allowed current statuses. */
export const ALLOWED_FROM: Record<Status, readonly Status[]> = {
  pending: [],
  processing: ['pending'],
  completed: ['pending', 'processing'],
  failed: ['pending', 'processing'],
}

export const TERMINAL: readonly Status[] = ['completed', 'failed']

/** The business steps of a transaction, in order, with the SET_ONCE fields each full event carries. */
const created = { status: 'pending', carries: [] }
const addressAssigned = { status: 'pending', carries: ['paymentAddress'] }
const sent = { status: 'processing', carries: ['paymentAddress', 'txid'] }
export const FLOWS: readonly Flow[] = [
  [created, addressAssigned, sent, { status: 'completed', carries: ['paymentAddress', 'txid'] }],
  [created, addressAssigned, sent, { status: 'failed', carries: ['paymentAddress', 'txid'] }],
  [created, addressAssigned, { status: 'failed', carries: ['paymentAddress'] }],
]

export const DDL = `
DROP TABLE IF EXISTS ${TABLE} CASCADE;
CREATE TABLE ${TABLE} (
  id bigserial PRIMARY KEY,
  source_type text NOT NULL,
  source_external_id text NOT NULL,
  crypto_amount bigint NOT NULL,
  source_created_at bigint NOT NULL,
  source_updated_at bigint NOT NULL,
  txid text,
  payment_address text,
  status text NOT NULL
);`
