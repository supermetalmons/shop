ALTER TABLE commerce_delivery_recovery ADD COLUMN attempt_count INTEGER
  CHECK (attempt_count IS NULL OR attempt_count BETWEEN 0 AND 9007199254740991);
ALTER TABLE commerce_delivery_recovery ADD COLUMN last_attempt_at_ms REAL
  CHECK (last_attempt_at_ms IS NULL OR last_attempt_at_ms BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308);
ALTER TABLE commerce_delivery_recovery ADD COLUMN prepared_probe_count INTEGER
  CHECK (prepared_probe_count IS NULL OR prepared_probe_count BETWEEN 0 AND 9007199254740991);
ALTER TABLE commerce_delivery_recovery ADD COLUMN journal_patch_json TEXT
  CHECK (journal_patch_json IS NULL OR (json_valid(journal_patch_json) AND json_type(journal_patch_json) = 'object'));
ALTER TABLE commerce_delivery_recovery ADD COLUMN typed_revision INTEGER
  CHECK (CASE WHEN typed_revision IS NULL THEN
    attempt_count IS NULL AND last_attempt_at_ms IS NULL AND prepared_probe_count IS NULL AND journal_patch_json IS NULL
  ELSE
    typed_revision = revision
    AND prepared_delay_ms IS CASE COALESCE(prepared_probe_count, 0)
      WHEN 0 THEN 30000 WHEN 1 THEN 120000 WHEN 2 THEN 600000 ELSE NULL END
    AND processing_retry_at_ms IS CASE WHEN last_attempt_at_ms > 0 THEN last_attempt_at_ms + 30000 ELSE NULL END
  END);

CREATE TRIGGER commerce_delivery_recovery_typed_revision_guard
BEFORE UPDATE ON commerce_delivery_recovery
WHEN OLD.typed_revision IS NOT NULL AND NEW.typed_revision IS NULL
BEGIN
  SELECT RAISE(ABORT, 'typed delivery recovery cannot be downgraded');
END;
