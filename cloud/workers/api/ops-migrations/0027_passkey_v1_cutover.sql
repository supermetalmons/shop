CREATE TABLE passkey_v1_cutover_check (
  quiet INTEGER NOT NULL CONSTRAINT "Active v1 passkey transfers. Keep the existing wallet available and retry the release after their approval deadlines" CHECK (quiet = 1)
) STRICT;

INSERT INTO passkey_v1_cutover_check (quiet)
SELECT NOT EXISTS (
  SELECT 1 FROM passkey_transfer_intents
  WHERE digest_version = 1 AND deadline_ms > CAST(unixepoch('subsec') * 1000 AS INTEGER)
);

DROP TABLE passkey_v1_cutover_check;

CREATE TRIGGER passkey_require_v2_preparation
BEFORE INSERT ON passkey_transfer_intents
WHEN NEW.digest_version = 1
BEGIN
  SELECT RAISE(ABORT, 'Refresh the wallet to prepare a new transfer.');
END;

CREATE TRIGGER passkey_fence_new_v1_approval
BEFORE UPDATE OF authorization ON passkey_transfer_intents
WHEN NEW.digest_version = 1 AND NEW.authorization IS NOT NULL AND NEW.authorization IS NOT OLD.authorization
BEGIN
  SELECT RAISE(ABORT, 'Refresh the wallet to prepare a new transfer.');
END;
