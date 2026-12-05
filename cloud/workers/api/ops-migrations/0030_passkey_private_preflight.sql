ALTER TABLE passkey_transfer_intents ADD COLUMN approval_tracking INTEGER NOT NULL DEFAULT 0
  CHECK (approval_tracking IN (0,1,2,3))
  CONSTRAINT passkey_private_approval_envelope CHECK (approval_tracking != 2 OR authorization IS NULL OR (
    json_type(authorization, '$.version') IS 'integer' AND json_extract(authorization, '$.version') IS 2
    AND json_type(authorization, '$.response') IS NULL
    AND json_type(authorization, '$.assertion.response.clientDataJSON') IS 'text'
    AND json_type(authorization, '$.assertion.response.authenticatorData') IS 'text'
    AND json_type(authorization, '$.assertion.response.signature') IS 'text'
  ));

UPDATE passkey_transfer_intents
SET approval_tracking = 1, terminal_result = NULL, reconcile_at_ms = 0, expires_at_ms = NULL
WHERE json_extract(terminal_result, '$.state') IS NOT 'confirmed'
  AND json_type(terminal_result, '$.safeNonceConsumed') IS NOT 'true'
  AND (authorization IS NOT NULL OR (terminal_result IS NULL AND reconcile_at_ms IS NOT NULL)
    OR (json_extract(terminal_result, '$.state') = 'failed'
      AND json_extract(terminal_result, '$.transactionHash') IS NULL
      AND json_extract(terminal_result, '$.error') IN (
        'This transfer approval expired.',
        'The transfer to this recipient reverted. Choose another recipient.',
        'Another approval is still valid for this Safe nonce. Review the outstanding approval before preparing this transfer again.'
      )));

CREATE INDEX passkey_transfer_legacy_approvals ON passkey_transfer_intents(user_id,network,safe_nonce)
  WHERE approval_tracking = 1;

CREATE TRIGGER passkey_require_private_approval_insert BEFORE INSERT ON passkey_transfer_intents
WHEN NEW.authorization IS NOT NULL AND NEW.approval_tracking != 2
BEGIN
  SELECT RAISE(ABORT, 'Refresh the wallet before approving a transfer.');
END;

CREATE TRIGGER passkey_require_private_approval_update BEFORE UPDATE OF authorization ON passkey_transfer_intents
WHEN NEW.authorization IS NOT NULL AND NEW.authorization IS NOT OLD.authorization
  AND (OLD.approval_tracking != 0 OR NEW.approval_tracking != 2)
BEGIN
  SELECT RAISE(ABORT, 'Refresh the wallet before approving a transfer.');
END;

DROP TRIGGER passkey_recheck_sponsor_failure;
CREATE TRIGGER passkey_recheck_sponsor_failure AFTER UPDATE OF terminal_result ON passkey_transfer_intents
WHEN json_extract(NEW.terminal_result, '$.state') = 'failed'
  AND json_type(NEW.terminal_result, '$.safeNonceConsumed') IS NOT 'true'
  AND (NEW.approval_tracking IN (1,3) OR json_extract(NEW.terminal_result, '$.transactionHash') IS NOT NULL)
BEGIN
  UPDATE passkey_transfer_intents SET terminal_result = NULL, expires_at_ms = NULL, reconcile_at_ms = 0
    WHERE intent_id = NEW.intent_id;
END;
