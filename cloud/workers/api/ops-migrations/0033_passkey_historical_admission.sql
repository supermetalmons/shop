ALTER TABLE passkey_transfer_intents ADD COLUMN sponsor_admission_hash TEXT
  CHECK (sponsor_admission_hash IS NULL OR (
    length(sponsor_admission_hash) = 66 AND substr(sponsor_admission_hash, 1, 2) = '0x'
    AND substr(sponsor_admission_hash, 3) NOT GLOB '*[^0-9a-f]*'
  ));

CREATE TRIGGER passkey_preserve_unadmitted_authorization BEFORE UPDATE OF authorization ON passkey_transfer_intents
WHEN OLD.approval_tracking IN (1,3) AND OLD.authorization IS NOT NULL AND NEW.authorization IS NULL
  AND NEW.terminal_result IS NULL AND NEW.sponsor_admission_hash IS NULL
  AND OLD.deadline_ms > CAST(unixepoch('subsec') * 1000 AS INTEGER)
BEGIN
  SELECT RAISE(IGNORE);
END;
