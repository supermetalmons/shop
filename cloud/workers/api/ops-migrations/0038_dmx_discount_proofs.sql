CREATE TABLE dmx_discount_proofs (
  controller_address TEXT NOT NULL CHECK (length(controller_address) = 42),
  tier_id INTEGER NOT NULL CHECK (tier_id BETWEEN 0 AND 7),
  root TEXT NOT NULL CHECK (length(root) = 66),
  shard INTEGER NOT NULL CHECK (shard BETWEEN 0 AND 255),
  proofs TEXT NOT NULL CHECK (length(proofs) <= 90000 AND json_valid(proofs) AND json_type(proofs) = 'object'),
  PRIMARY KEY (controller_address, tier_id, root, shard)
) STRICT, WITHOUT ROWID;
