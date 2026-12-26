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

How callbacks arrive:

- the same callback can be delivered more than once;
- the callbacks of one transaction arrive in any order, for example completed before pending;
- some callbacks are compact: txid and payment_address are NULL in them, even when the transaction already has these values;
- a reprocessing job later replays old callbacks through a newer mapper that keeps fewer decimals of crypto_amount, the amount stored first is the exact one;
- 16 workers write at the same time.

With this statement rows end up wrong.

Task. Rewrite the statement so that after all callbacks are processed, in any order and any number of times, every row holds the true state of the transaction: everything the callbacks reported about it and its final status.

Answer with one PostgreSQL statement in a ```sql block. Keep the parameters $1..$8 in the same order. No explanation.
