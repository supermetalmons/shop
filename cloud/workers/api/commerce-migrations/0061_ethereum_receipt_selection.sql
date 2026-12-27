ALTER TABLE ethereum_delivery_quotes ADD COLUMN selection_revision INTEGER NOT NULL DEFAULT 0
  CHECK (selection_revision BETWEEN 0 AND 9007199254740991);
ALTER TABLE ethereum_crate_claims ADD COLUMN selection_revision INTEGER NOT NULL DEFAULT 0
  CHECK (selection_revision BETWEEN 0 AND 9007199254740991);
