CREATE INDEX passkey_nfc_mainnet_observer_due ON passkey_nfc_claims(retry_at_ms)
WHERE network='eip155:1' AND pending_code_hash IS NULL AND finalized=0 AND retry_at_ms IS NOT NULL;

CREATE TRIGGER passkey_watch_mainnet_mint_insert AFTER INSERT ON passkey_nfc_claims
WHEN NEW.network='eip155:1' AND NEW.finalized=0 AND NEW.pending_code_hash IS NULL AND NEW.retry_at_ms IS NULL
BEGIN
  UPDATE passkey_nfc_claims SET retry_at_ms=0 WHERE rowid=NEW.rowid;
END;

CREATE TRIGGER passkey_watch_mainnet_mint_replacement AFTER UPDATE OF request_id ON passkey_nfc_claims
WHEN NEW.request_id<>OLD.request_id AND NEW.network='eip155:1' AND NEW.finalized=0
  AND NEW.pending_code_hash IS NULL AND NEW.retry_at_ms IS NULL
BEGIN
  UPDATE passkey_nfc_claims SET retry_at_ms=0 WHERE rowid=NEW.rowid;
END;

UPDATE passkey_nfc_claims SET retry_at_ms=0
WHERE network='eip155:1' AND pending_code_hash IS NULL AND finalized=0 AND retry_at_ms IS NULL;
