CREATE TRIGGER passkey_retain_historical_refusal AFTER UPDATE OF terminal_result ON passkey_transfer_intents
WHEN NEW.approval_tracking = 0
  AND json_extract(NEW.terminal_result, '$.state') = 'failed'
  AND json_extract(NEW.terminal_result, '$.transactionHash') IS NULL
  AND json_type(NEW.terminal_result, '$.safeNonceConsumed') IS NOT 'true'
  AND json_type(NEW.terminal_result, '$.privateApprovalClosed') IS NOT 'true'
  AND json_extract(NEW.terminal_result, '$.error') IN (
    'The wallet transaction changed. Approve the transfer again.',
    'This transfer approval expired.',
    'The transfer to this recipient reverted. Choose another recipient.',
    'Another approval is still valid for this Safe nonce. Review the outstanding approval before preparing this transfer again.'
  )
BEGIN
  UPDATE passkey_transfer_intents SET approval_tracking = 1, terminal_result = NULL, expires_at_ms = NULL, reconcile_at_ms = 0
    WHERE intent_id = NEW.intent_id;
END;

UPDATE passkey_transfer_intents SET terminal_result = terminal_result
WHERE approval_tracking = 0 AND json_extract(terminal_result, '$.state') = 'failed'
  AND json_extract(terminal_result, '$.transactionHash') IS NULL;

CREATE TRIGGER passkey_mark_private_refusal AFTER UPDATE OF terminal_result ON passkey_transfer_intents
WHEN NEW.approval_tracking = 2 AND json_extract(NEW.terminal_result, '$.state') = 'failed'
  AND json_extract(NEW.terminal_result, '$.transactionHash') IS NULL
  AND json_type(NEW.terminal_result, '$.safeNonceConsumed') IS NOT 'true'
  AND json_type(NEW.terminal_result, '$.privateApprovalClosed') IS NOT 'true'
BEGIN
  UPDATE passkey_transfer_intents SET terminal_result = json_set(NEW.terminal_result, '$.privateApprovalClosed', json('true'))
    WHERE intent_id = NEW.intent_id;
END;

UPDATE passkey_transfer_intents SET terminal_result = terminal_result
WHERE approval_tracking = 2 AND json_extract(terminal_result, '$.state') = 'failed'
  AND json_extract(terminal_result, '$.transactionHash') IS NULL
  AND json_type(terminal_result, '$.safeNonceConsumed') IS NOT 'true';
