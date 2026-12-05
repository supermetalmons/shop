ALTER TABLE passkey_challenges ADD COLUMN registration_hash TEXT;

ALTER TABLE passkey_transfer_intents RENAME TO passkey_transfer_intents_legacy;

CREATE TABLE passkey_transfer_intents (
  intent_id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES passkey_accounts(user_id),
  network TEXT NOT NULL,
  collection TEXT NOT NULL,
  token_id INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  safe_nonce TEXT NOT NULL,
  safe_hash TEXT NOT NULL,
  authorization TEXT CHECK (authorization IS NULL OR json_valid(authorization)),
  deadline_ms INTEGER NOT NULL,
  expires_at_ms INTEGER,
  digest_version INTEGER NOT NULL DEFAULT 1 CHECK (digest_version IN (1, 2)),
  reconcile_at_ms INTEGER,
  terminal_result TEXT CHECK (terminal_result IS NULL OR json_valid(terminal_result))
) STRICT;

INSERT INTO passkey_transfer_intents
  (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,authorization,deadline_ms,expires_at_ms,reconcile_at_ms)
SELECT intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,authorization,deadline_ms,
  CASE WHEN authorization IS NULL THEN expires_at_ms END,
  CASE WHEN authorization IS NOT NULL THEN deadline_ms END
FROM passkey_transfer_intents_legacy;

DROP TABLE passkey_transfer_intents_legacy;
CREATE INDEX passkey_transfer_intents_expiry ON passkey_transfer_intents(expires_at_ms);
CREATE INDEX passkey_transfer_reconciliation ON passkey_transfer_intents(reconcile_at_ms) WHERE reconcile_at_ms IS NOT NULL;
CREATE INDEX passkey_transfer_assertion_expiry ON passkey_transfer_intents(deadline_ms) WHERE authorization IS NOT NULL;

CREATE TRIGGER passkey_track_legacy_approval AFTER UPDATE OF authorization ON passkey_transfer_intents
WHEN NEW.digest_version = 1 AND NEW.authorization IS NOT NULL AND NEW.reconcile_at_ms IS NULL AND NEW.terminal_result IS NULL
BEGIN
  UPDATE passkey_transfer_intents SET expires_at_ms = NULL, reconcile_at_ms = NEW.deadline_ms WHERE intent_id = NEW.intent_id;
END;
