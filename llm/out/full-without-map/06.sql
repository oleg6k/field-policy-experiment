INSERT INTO transaction_data (source_type, source_external_id, crypto_amount, source_created_at, source_updated_at, txid, payment_address, status)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (source_type, source_external_id) DO UPDATE SET
  crypto_amount = transaction_data.crypto_amount,
  source_created_at = LEAST(transaction_data.source_created_at, EXCLUDED.source_created_at),
  source_updated_at = GREATEST(transaction_data.source_updated_at, EXCLUDED.source_updated_at),
  txid = COALESCE(transaction_data.txid, EXCLUDED.txid),
  payment_address = COALESCE(transaction_data.payment_address, EXCLUDED.payment_address),
  status = CASE
    WHEN transaction_data.status IN ('completed', 'failed') THEN transaction_data.status
    WHEN EXCLUDED.status IN ('completed', 'failed') THEN EXCLUDED.status
    WHEN transaction_data.status = 'processing' THEN transaction_data.status
    WHEN EXCLUDED.status = 'processing' THEN EXCLUDED.status
    ELSE transaction_data.status
  END
