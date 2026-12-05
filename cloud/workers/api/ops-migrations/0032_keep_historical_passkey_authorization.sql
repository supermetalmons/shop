CREATE TRIGGER passkey_keep_historical_authorization BEFORE UPDATE OF terminal_result ON passkey_transfer_intents
WHEN OLD.approval_tracking IN (1,3) AND OLD.authorization IS NOT NULL AND NEW.authorization IS NULL
  AND json_extract(NEW.terminal_result, '$.state') = 'failed'
  AND json_type(NEW.terminal_result, '$.safeNonceConsumed') IS NOT 'true'
BEGIN
  SELECT RAISE(IGNORE);
END;
