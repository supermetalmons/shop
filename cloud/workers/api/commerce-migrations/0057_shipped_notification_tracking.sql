CREATE TRIGGER commerce_notification_outbox_shipped_tracking_guard
BEFORE UPDATE OF entries_json ON commerce_notification_outbox
WHEN OLD.family = 'shipped' AND NEW.generation = OLD.generation
  AND NEW.entries_json IS NOT OLD.entries_json
  AND json_type(OLD.entries_json, '$[0].payload') IS NOT NULL
  AND json_type(NEW.entries_json, '$[0].payload') IS NOT NULL
  AND json_extract(NEW.entries_json, '$[0].trackingUrl') IS NOT json_extract(OLD.entries_json, '$[0].trackingUrl')
BEGIN
  SELECT RAISE(ABORT, 'Saved shipment tracking is immutable.');
END;
