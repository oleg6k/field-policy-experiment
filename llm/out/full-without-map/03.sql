INSERT INTO transaction_data (source_type, source_external_id, crypto_amount, source_created_at, source_updated_at, txid, payment_address, status)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (source_type, source_external_id) DO UPDATE SET
  source_updated_at = GREATEST(transaction_data.source_updated_at, EXCLUDED.source_updated_at),
  txid = COALESCE(transaction_data.txid, EXCLUDED.txid),
  payment_address = COALESCE(transaction_data.payment_address, EXCLUDED.payment_address),
  status = CASE
    WHEN (array_position(ARRAY['pending','processing','completed','failed'], EXCLUDED.status), EXCLUDED.source_updated_at)
       > (array_position(ARRAY['pending','processing','completed','failed'], transaction_data.status), transaction_data.source_updated_at)
    THEN EXCLUDED.status
    ELSE transaction_data.status
  END
