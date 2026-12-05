ALTER TABLE passkey_nfc_claims ADD COLUMN pending_code_hash TEXT CHECK (length(pending_code_hash) = 64);
ALTER TABLE passkey_nfc_claims ADD COLUMN retry_at_ms INTEGER;
CREATE INDEX passkey_nfc_mints_due ON passkey_nfc_claims(network, collection, retry_at_ms) WHERE pending_code_hash IS NOT NULL;
CREATE UNIQUE INDEX passkey_nfc_mint_reservation ON passkey_nfc_claims(network, collection, token_id) WHERE pending_code_hash IS NOT NULL;
