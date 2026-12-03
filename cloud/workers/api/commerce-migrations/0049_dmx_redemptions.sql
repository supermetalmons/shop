CREATE TABLE dmx_redemptions (
  chain_id INTEGER NOT NULL CHECK (chain_id IN (1, 11155111)),
  contract_address TEXT NOT NULL,
  order_id INTEGER NOT NULL CHECK (order_id BETWEEN 1 AND 2147483647),
  request_id TEXT NOT NULL,
  wallet TEXT NOT NULL,
  address_id TEXT NOT NULL,
  address_json TEXT NOT NULL CHECK (json_valid(address_json) AND json_type(address_json) = 'object'),
  token_ids_json TEXT NOT NULL CHECK (json_valid(token_ids_json) AND json_type(token_ids_json) = 'array'
    AND json_array_length(token_ids_json) BETWEEN 1 AND 24),
  deadline INTEGER NOT NULL CHECK (deadline > 0),
  created_block INTEGER NOT NULL CHECK (created_block >= 0),
  next_block INTEGER NOT NULL CHECK (next_block >= created_block),
  status TEXT NOT NULL CHECK (status IN ('prepared', 'pending', 'confirmed', 'failed')),
  transaction_hash TEXT,
  block_number INTEGER,
  block_hash TEXT,
  published_at_ms INTEGER,
  checked_at_ms INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (chain_id, contract_address, order_id),
  UNIQUE (chain_id, contract_address, wallet, request_id),
  CHECK (status != 'confirmed' OR (transaction_hash IS NOT NULL AND block_number IS NOT NULL AND block_hash IS NOT NULL)),
  CHECK (published_at_ms IS NULL OR status = 'confirmed')
) STRICT;
CREATE INDEX dmx_redemptions_reconcile ON dmx_redemptions(checked_at_ms, chain_id, contract_address, order_id)
  WHERE published_at_ms IS NULL AND status != 'failed';
CREATE INDEX dmx_redemptions_wallet ON dmx_redemptions(chain_id, contract_address, wallet, created_at_ms);

CREATE TABLE dmx_redemption_cards (
  chain_id INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  card_id INTEGER NOT NULL CHECK (card_id BETWEEN 1 AND 777),
  order_id INTEGER NOT NULL,
  PRIMARY KEY (chain_id, contract_address, card_id),
  FOREIGN KEY (chain_id, contract_address, order_id) REFERENCES dmx_redemptions(chain_id, contract_address, order_id)
) STRICT;
CREATE INDEX dmx_redemption_cards_order ON dmx_redemption_cards(chain_id, contract_address, order_id);

CREATE TRIGGER dmx_redemptions_reserve AFTER INSERT ON dmx_redemptions
BEGIN
  SELECT CASE WHEN NEW.status != 'prepared' OR EXISTS (
    SELECT 1 FROM json_each(NEW.token_ids_json)
    WHERE type != 'text' OR CAST(CAST(value AS INTEGER) AS TEXT) != value OR CAST(value AS INTEGER) NOT BETWEEN 1 AND 777
  ) THEN RAISE(ABORT, 'invalid DMX redemption selection') END;
  INSERT INTO dmx_redemption_cards(chain_id, contract_address, card_id, order_id)
    SELECT NEW.chain_id, NEW.contract_address, CAST(value AS INTEGER), NEW.order_id FROM json_each(NEW.token_ids_json);
END;

CREATE TRIGGER dmx_redemptions_immutable BEFORE UPDATE ON dmx_redemptions
WHEN NEW.chain_id IS NOT OLD.chain_id OR NEW.contract_address IS NOT OLD.contract_address
  OR NEW.order_id IS NOT OLD.order_id OR NEW.request_id IS NOT OLD.request_id OR NEW.wallet IS NOT OLD.wallet
  OR NEW.address_id IS NOT OLD.address_id OR NEW.address_json IS NOT OLD.address_json
  OR NEW.token_ids_json IS NOT OLD.token_ids_json OR NEW.deadline IS NOT OLD.deadline
  OR NEW.created_block IS NOT OLD.created_block OR NEW.created_at_ms IS NOT OLD.created_at_ms
  OR (OLD.status IN ('confirmed', 'failed') AND NEW.status != OLD.status)
  OR (OLD.status = 'confirmed' AND (NEW.transaction_hash IS NOT OLD.transaction_hash
    OR NEW.block_number IS NOT OLD.block_number OR NEW.block_hash IS NOT OLD.block_hash))
BEGIN
  SELECT RAISE(ABORT, 'DMX redemption identity is immutable');
END;

CREATE TRIGGER dmx_redemptions_release AFTER UPDATE OF status ON dmx_redemptions
WHEN NEW.status = 'failed'
BEGIN
  DELETE FROM dmx_redemption_cards WHERE chain_id = NEW.chain_id AND contract_address = NEW.contract_address AND order_id = NEW.order_id;
END;

CREATE TRIGGER commerce_dmx_redemption_delivery_id_reserved
BEFORE INSERT ON commerce_documents
WHEN NEW.document_kind = 'delivery_order' AND EXISTS (
  SELECT 1 FROM dmx_redemptions AS redemption
  WHERE CAST(redemption.order_id AS TEXT) = NEW.document_id
    AND NEW.drop_id = CASE redemption.chain_id
      WHEN 1 THEN 'divination_machina_x' ELSE 'divination_machina_x_testnet' END
    AND (NEW.source IS NOT 'dmx_redemption'
      OR json_extract(NEW.document_json, '$.requestId') IS NOT redemption.request_id
      OR NEW.owner IS NOT redemption.wallet)
)
BEGIN
  SELECT RAISE(ABORT, 'commerce transaction conflict: DMX delivery ID reserved');
END;

DROP TRIGGER commerce_commit_guard_ethereum_state_validate;
CREATE TRIGGER commerce_commit_guard_ethereum_state_validate
BEFORE INSERT ON commerce_commit_guards
WHEN json_array_length(NEW.ethereum_state_expectations_json) > 0
BEGIN
  SELECT (CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.ethereum_state_expectations_json) AS expectation
    WHERE json_type(expectation.value, '$.chainId') IS NOT 'integer'
      OR json_type(expectation.value, '$.contractAddress') IS NOT 'text'
      OR json_type(expectation.value, '$.id') IS NOT 'text'
      OR json_type(expectation.value, '$.status') IS NOT 'text'
      OR COALESCE(json_type(expectation.value, '$.transactionHash'), '') NOT IN ('text', 'null')
      OR COALESCE(json_type(expectation.value, '$.blockNumber'), '') NOT IN ('integer', 'null')
      OR COALESCE(json_type(expectation.value, '$.blockHash'), '') NOT IN ('text', 'null')
      OR json_type(expectation.value, '$.updatedAtMs') IS NOT 'integer'
      OR CASE json_extract(expectation.value, '$.kind')
        WHEN 'delivery' THEN NOT EXISTS (
          SELECT 1 FROM ethereum_delivery_quotes AS quote
          WHERE quote.chain_id = json_extract(expectation.value, '$.chainId')
            AND quote.contract_address = json_extract(expectation.value, '$.contractAddress')
            AND quote.order_id = CAST(json_extract(expectation.value, '$.id') AS INTEGER)
            AND CAST(quote.order_id AS TEXT) = json_extract(expectation.value, '$.id')
            AND quote.status IS json_extract(expectation.value, '$.status')
            AND quote.transaction_hash IS json_extract(expectation.value, '$.transactionHash')
            AND quote.block_number IS json_extract(expectation.value, '$.blockNumber')
            AND quote.block_hash IS json_extract(expectation.value, '$.blockHash')
            AND quote.updated_at_ms IS json_extract(expectation.value, '$.updatedAtMs')
        )
        WHEN 'claim' THEN json_type(expectation.value, '$.orderId') IS NOT 'integer'
          OR json_type(expectation.value, '$.claimId') IS NOT 'text'
          OR NOT EXISTS (
            SELECT 1 FROM ethereum_crate_claims AS claim
            WHERE claim.chain_id = json_extract(expectation.value, '$.chainId')
              AND claim.contract_address = json_extract(expectation.value, '$.contractAddress')
              AND claim.receipt_id = json_extract(expectation.value, '$.id')
              AND claim.order_id IS json_extract(expectation.value, '$.orderId')
              AND claim.claim_id IS json_extract(expectation.value, '$.claimId')
              AND claim.status IS json_extract(expectation.value, '$.status')
              AND claim.transaction_hash IS json_extract(expectation.value, '$.transactionHash')
              AND claim.block_number IS json_extract(expectation.value, '$.blockNumber')
              AND claim.block_hash IS json_extract(expectation.value, '$.blockHash')
              AND claim.updated_at_ms IS json_extract(expectation.value, '$.updatedAtMs')
          )
        WHEN 'dmx_redemption' THEN NOT EXISTS (
          SELECT 1 FROM dmx_redemptions AS redemption
          WHERE redemption.chain_id = json_extract(expectation.value, '$.chainId')
            AND redemption.contract_address = json_extract(expectation.value, '$.contractAddress')
            AND CAST(redemption.order_id AS TEXT) = json_extract(expectation.value, '$.id')
            AND redemption.status IS json_extract(expectation.value, '$.status')
            AND redemption.transaction_hash IS json_extract(expectation.value, '$.transactionHash')
            AND redemption.block_number IS json_extract(expectation.value, '$.blockNumber')
            AND redemption.block_hash IS json_extract(expectation.value, '$.blockHash')
            AND redemption.updated_at_ms IS json_extract(expectation.value, '$.updatedAtMs')
        )
        ELSE 1
      END
  ) THEN RAISE(ABORT, 'commerce transaction conflict: ethereum state changed') END);
END;

CREATE TRIGGER dmx_redemptions_authority_insert
BEFORE INSERT ON dmx_redemptions
WHEN NOT EXISTS (SELECT 1 FROM commerce_authority_control WHERE singleton = 1 AND authority_state = 'd1')
BEGIN
  SELECT RAISE(ABORT, 'commerce authority is unavailable');
END;

CREATE TRIGGER dmx_redemptions_authority_update
BEFORE UPDATE ON dmx_redemptions
WHEN NOT EXISTS (SELECT 1 FROM commerce_authority_control WHERE singleton = 1 AND authority_state = 'd1')
BEGIN
  SELECT RAISE(ABORT, 'commerce authority is unavailable');
END;

CREATE TRIGGER dmx_redemptions_authority_delete
BEFORE DELETE ON dmx_redemptions
WHEN NOT EXISTS (SELECT 1 FROM commerce_authority_control WHERE singleton = 1 AND authority_state = 'd1')
BEGIN
  SELECT RAISE(ABORT, 'commerce authority is unavailable');
END;
