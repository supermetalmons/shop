CREATE INDEX passkey_open_transfers ON passkey_transfer_intents(user_id, network, intent_id)
WHERE reconcile_at_ms IS NOT NULL AND terminal_result IS NULL;
CREATE INDEX passkey_nfc_claim_operation ON passkey_nfc_claims(request_id);

CREATE INDEX passkey_nfc_legacy_observer_due ON passkey_nfc_claims(retry_at_ms)
WHERE network='eip155:11155111' AND pending_code_hash IS NULL AND finalized=0 AND retry_at_ms IS NOT NULL;

UPDATE passkey_nfc_claims SET retry_at_ms=0
WHERE network='eip155:11155111' AND pending_code_hash IS NULL AND finalized=0 AND retry_at_ms IS NULL;
