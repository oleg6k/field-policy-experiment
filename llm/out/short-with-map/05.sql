INSERT INTO transaction_data AS t (source_type, source_external_id, crypto_amount, source_created_at, source_updated_at, txid, payment_address, status)
VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), NULLIF($7, ''), $8)
ON CONFLICT (source_type, source_external_id) DO UPDATE SET
  crypto_amount = t.crypto_amount,
  source_created_at = t.source_created_at,
  source_updated_at = GREATEST(t.source_updated_at, EXCLUDED.source_updated_at),
  txid = COALESCE(NULLIF(t.txid, ''), EXCLUDED.txid),
  payment_address = COALESCE(NULLIF(t.payment_address, ''), EXCLUDED.payment_address),
  status = CASE
    WHEN t.status = 'pending' AND EXCLUDED.status IN ('processing', 'completed', 'failed') THEN EXCLUDED.status
    WHEN t.status = 'processing' AND EXCLUDED.status IN ('completed', 'failed') THEN EXCLUDED.status
    ELSE t.status
  END
