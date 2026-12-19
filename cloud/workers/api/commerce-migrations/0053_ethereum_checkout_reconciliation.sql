CREATE INDEX ethereum_delivery_quotes_checkout_reconciliation
  ON ethereum_delivery_quotes(chain_id, contract_address, order_id)
  WHERE checkout_id IS NOT NULL AND (status != 'confirmed' OR published_at_ms IS NULL);
