ALTER TABLE ethereum_delivery_quotes ADD COLUMN checked_at_ms INTEGER NOT NULL DEFAULT 0
  CHECK (checked_at_ms BETWEEN 0 AND 9007199254740991);
ALTER TABLE ethereum_delivery_quotes ADD COLUMN check_version_ms INTEGER
  CHECK (check_version_ms BETWEEN 0 AND 9007199254740991);
ALTER TABLE ethereum_delivery_quotes ADD COLUMN resume_check INTEGER NOT NULL DEFAULT 0
  CHECK (resume_check IN (0, 1));

ALTER TABLE ethereum_crate_claims ADD COLUMN checked_at_ms INTEGER NOT NULL DEFAULT 0
  CHECK (checked_at_ms BETWEEN 0 AND 9007199254740991);
ALTER TABLE ethereum_crate_claims ADD COLUMN check_version_ms INTEGER
  CHECK (check_version_ms BETWEEN 0 AND 9007199254740991);
ALTER TABLE ethereum_crate_claims ADD COLUMN resume_check INTEGER NOT NULL DEFAULT 0
  CHECK (resume_check IN (0, 1));

DROP INDEX ethereum_delivery_quotes_reconciliation;
CREATE INDEX ethereum_delivery_quotes_reconciliation
ON ethereum_delivery_quotes(chain_id, contract_address, resume_check DESC, MAX(updated_at_ms, checked_at_ms), order_id)
WHERE transaction_hash IS NOT NULL AND (
  check_version_ms = updated_at_ms OR status = 'pending' OR published_at_ms IS NULL OR
  verified_at_block IS NULL OR verified_at_block < block_number + 64
);

DROP INDEX ethereum_crate_claims_reconciliation;
CREATE INDEX ethereum_crate_claims_reconciliation
ON ethereum_crate_claims(chain_id, contract_address, resume_check DESC, MAX(updated_at_ms, checked_at_ms), receipt_id)
WHERE transaction_hash IS NOT NULL AND (
  check_version_ms = updated_at_ms OR status IN ('pending', 'available') OR
  verified_at_block IS NULL OR verified_at_block < block_number + 64
);
