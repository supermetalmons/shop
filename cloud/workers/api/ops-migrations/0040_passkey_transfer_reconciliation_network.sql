DROP INDEX passkey_transfer_reconciliation;

CREATE INDEX passkey_transfer_reconciliation
ON passkey_transfer_intents (network, reconcile_at_ms)
WHERE reconcile_at_ms IS NOT NULL;
