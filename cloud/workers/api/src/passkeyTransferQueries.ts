export const PASSKEY_TRANSFER_BATCH_SIZE = 16;

export const DUE_PASSKEY_TRANSFERS_SQL = `SELECT i.*, w.address, c.x, c.y FROM passkey_transfer_intents i
  JOIN passkey_wallets w ON w.user_id = i.user_id AND w.network = i.network
  JOIN passkey_credentials c ON c.credential_id = w.signing_credential_id AND c.user_id = w.user_id
  WHERE i.network = ? AND i.reconcile_at_ms <= ?
  ORDER BY i.reconcile_at_ms LIMIT ${PASSKEY_TRANSFER_BATCH_SIZE}`;
