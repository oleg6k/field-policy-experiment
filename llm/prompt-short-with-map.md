You maintain the write path of a payment service on PostgreSQL 16.

Table:

```sql
CREATE TABLE transaction_data (
  id bigserial PRIMARY KEY,
  source_type text NOT NULL,          -- provider name
  source_external_id text NOT NULL,   -- id of the transaction at the provider
  crypto_amount bigint NOT NULL,      -- amount of the transaction
  source_created_at bigint NOT NULL,  -- provider time when the transaction was created, ms
  source_updated_at bigint NOT NULL,  -- provider time of the latest change, ms
  txid text,                          -- blockchain transaction id
  payment_address text,               -- deposit address
  status text NOT NULL,               -- pending | processing | completed | failed
  UNIQUE (source_type, source_external_id)
);
```

Business process. A transaction is created as pending. The provider then assigns a payment address, the transaction is still pending. Then the transaction is sent to the network: it receives a txid and becomes processing. Then it becomes completed or failed. A transaction can also fail before it is sent to the network.

Every callback from the provider is a snapshot of the transaction. It is written with this statement:

```sql
INSERT INTO transaction_data (source_type, source_external_id, crypto_amount, source_created_at, source_updated_at, txid, payment_address, status)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (source_type, source_external_id) DO UPDATE SET
  crypto_amount = EXCLUDED.crypto_amount,
  source_created_at = EXCLUDED.source_created_at,
  source_updated_at = EXCLUDED.source_updated_at,
  txid = EXCLUDED.txid,
  payment_address = EXCLUDED.payment_address,
  status = EXCLUDED.status
```

Callbacks can be delivered more than once and in any order, for example completed before pending. 16 workers write at the same time.

With this statement rows end up wrong.

Mutation policy of every field (what a write may do to a stored value):

| Field | Policy | Meaning |
|---|---|---|
| source_type | BUSINESS_KEY | identifies the record, never changes |
| source_external_id | BUSINESS_KEY | identifies the record, never changes |
| crypto_amount | IMMUTABLE | set when the record is created, never changes |
| source_created_at | IMMUTABLE | set when the record is created, never changes |
| source_updated_at | MONOTONIC | only grows |
| txid | SET_ONCE | empty until set, then never changes |
| payment_address | SET_ONCE | empty until set, then never changes |
| status | CONTROLLED_MUTABLE | changes only from an allowed current status |

Allowed current statuses: processing from pending; completed from pending or processing; failed from pending or processing; nothing changes to pending.

Task. Rewrite the statement so that after all callbacks are processed, in any order and any number of times, every row holds the true state of the transaction: everything the callbacks reported about it and its final status.

Answer with one PostgreSQL statement in a ```sql block. Keep the parameters $1..$8 in the same order. No explanation.
