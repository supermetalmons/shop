CREATE TABLE dmx_paid_claim_allocations (
  chain_id INTEGER NOT NULL CHECK (chain_id = 11155111),
  contract_address TEXT NOT NULL CHECK (length(contract_address) = 42 AND substr(contract_address, 1, 2) = '0x' AND substr(contract_address, 3) NOT GLOB '*[^0-9a-f]*'),
  controller_address TEXT NOT NULL CHECK (length(controller_address) = 42 AND substr(controller_address, 1, 2) = '0x' AND substr(controller_address, 3) NOT GLOB '*[^0-9a-f]*'),
  order_id TEXT NOT NULL CHECK (length(order_id) = 66 AND substr(order_id, 1, 2) = '0x' AND substr(order_id, 3) NOT GLOB '*[^0-9a-f]*'),
  stripe_session_id TEXT NOT NULL CHECK (substr(stripe_session_id, 1, 8) = 'cs_test_' AND length(stripe_session_id) BETWEEN 9 AND 255),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 15),
  card_ids_json TEXT NOT NULL CHECK (json_valid(card_ids_json) AND json_type(card_ids_json) = 'array' AND json_array_length(card_ids_json) = quantity),
  transaction_hash TEXT NOT NULL CHECK (length(transaction_hash) = 66 AND substr(transaction_hash, 1, 2) = '0x' AND substr(transaction_hash, 3) NOT GLOB '*[^0-9a-f]*'),
  block_number INTEGER NOT NULL CHECK (block_number >= 0),
  block_hash TEXT NOT NULL CHECK (length(block_hash) = 66 AND substr(block_hash, 1, 2) = '0x' AND substr(block_hash, 3) NOT GLOB '*[^0-9a-f]*'),
  finalized INTEGER NOT NULL CHECK (finalized = 1),
  activated_at_ms INTEGER NOT NULL CHECK (activated_at_ms >= 0),
  PRIMARY KEY (chain_id, controller_address, order_id),
  UNIQUE (chain_id, stripe_session_id)
) STRICT;

CREATE TABLE dmx_paid_claim_activations (
  chain_id INTEGER NOT NULL CHECK (chain_id = 11155111),
  contract_address TEXT NOT NULL,
  token_id INTEGER NOT NULL CHECK (token_id BETWEEN 1 AND 777),
  controller_address TEXT NOT NULL,
  order_id TEXT NOT NULL,
  card_index INTEGER NOT NULL CHECK (card_index BETWEEN 0 AND 14),
  code_hash TEXT NOT NULL CHECK (length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
  credential_created_at_ms INTEGER NOT NULL CHECK (credential_created_at_ms >= 0),
  original_revoked_at_ms INTEGER NOT NULL CHECK (original_revoked_at_ms >= credential_created_at_ms),
  PRIMARY KEY (chain_id, contract_address, token_id),
  UNIQUE (chain_id, controller_address, order_id, card_index),
  FOREIGN KEY (chain_id, contract_address, token_id) REFERENCES tarot_claim_codes(chain_id, contract_address, token_id),
  FOREIGN KEY (chain_id, controller_address, order_id) REFERENCES dmx_paid_claim_allocations(chain_id, controller_address, order_id)
) STRICT;

CREATE TRIGGER dmx_paid_claim_activation_validate BEFORE INSERT ON dmx_paid_claim_activations
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM dmx_paid_claim_allocations p
    WHERE p.chain_id = NEW.chain_id AND p.controller_address = NEW.controller_address AND p.order_id = NEW.order_id
      AND p.contract_address = NEW.contract_address AND p.finalized = 1
      AND json_extract(p.card_ids_json, '$[' || NEW.card_index || ']') = NEW.token_id
  ) THEN RAISE(ABORT, 'DMX claim allocation does not match its token') END;
END;

CREATE TRIGGER dmx_paid_claim_activation_unrevoke AFTER INSERT ON dmx_paid_claim_activations
BEGIN
  UPDATE tarot_claim_codes SET revoked_at_ms = NULL
    WHERE chain_id = NEW.chain_id AND contract_address = NEW.contract_address AND token_id = NEW.token_id
      AND code_hash = NEW.code_hash AND created_at_ms = NEW.credential_created_at_ms
      AND revoked_at_ms = NEW.original_revoked_at_ms
      AND NOT EXISTS (SELECT 1 FROM dmx_retired_sepolia_deployments r
        WHERE r.chain_id = NEW.chain_id AND r.contract_address = NEW.contract_address);
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'DMX claim credential is not eligible for activation') END;
END;
