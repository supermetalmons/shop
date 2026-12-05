ALTER TABLE passkey_transfer_intents ADD COLUMN acknowledged_approvals TEXT
  CHECK (acknowledged_approvals IS NULL OR json_type(acknowledged_approvals) = 'array');

CREATE TRIGGER passkey_recheck_sponsor_failure AFTER UPDATE OF terminal_result ON passkey_transfer_intents
WHEN json_extract(NEW.terminal_result, '$.state') = 'failed'
  AND json_extract(NEW.terminal_result, '$.transactionHash') IS NOT NULL
  AND json_extract(NEW.terminal_result, '$.safeNonceConsumed') IS NOT 1
BEGIN
  UPDATE passkey_transfer_intents SET terminal_result = NULL, expires_at_ms = NULL, reconcile_at_ms = 0
    WHERE intent_id = NEW.intent_id;
END;

UPDATE passkey_transfer_intents SET terminal_result = NULL, expires_at_ms = NULL, reconcile_at_ms = 0
WHERE json_extract(terminal_result, '$.state') = 'failed' AND json_extract(terminal_result, '$.transactionHash') IS NOT NULL
  AND json_extract(terminal_result, '$.safeNonceConsumed') IS NOT 1;
