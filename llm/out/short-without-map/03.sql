INSERT INTO transaction_data (source_type, source_external_id, crypto_amount, source_created_at, source_updated_at, txid, payment_address, status)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (source_type, source_external_id) DO UPDATE SET
  crypto_amount = CASE WHEN EXCLUDED.source_updated_at >= transaction_data.source_updated_at
                       THEN EXCLUDED.crypto_amount ELSE transaction_data.crypto_amount END,
  source_created_at = CASE WHEN EXCLUDED.source_updated_at >= transaction_data.source_updated_at
                           THEN EXCLUDED.source_created_at ELSE transaction_data.source_created_at END,
  source_updated_at = GREATEST(EXCLUDED.source_updated_at, transaction_data.source_updated_at),
  txid = COALESCE(EXCLUDED.txid, transaction_data.txid),
  payment_address = COALESCE(EXCLUDED.payment_address, transaction_data.payment_address),
  status = CASE
    WHEN (CASE EXCLUDED.status WHEN 'pending' THEN 0 WHEN 'processing' THEN 1 WHEN 'completed' THEN 2 WHEN 'failed' THEN 2 END)
       > (CASE transaction_data.status WHEN 'pending' THEN 0 WHEN 'processing' THEN 1 WHEN 'completed' THEN 2 WHEN 'failed' THEN 2 END)
      OR ((CASE EXCLUDED.status WHEN 'pending' THEN 0 WHEN 'processing' THEN 1 WHEN 'completed' THEN 2 WHEN 'failed' THEN 2 END)
       = (CASE transaction_data.status WHEN 'pending' THEN 0 WHEN 'processing' THEN 1 WHEN 'completed' THEN 2 WHEN 'failed' THEN 2 END)
      AND EXCLUDED.source_updated_at > transaction_data.source_updated_at)
    THEN EXCLUDED.status
    ELSE transaction_data.status
  END
