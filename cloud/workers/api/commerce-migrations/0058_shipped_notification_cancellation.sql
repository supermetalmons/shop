CREATE TRIGGER commerce_notification_outbox_shipped_cancellation_guard
BEFORE UPDATE OF state ON commerce_notification_outbox
WHEN OLD.family = 'shipped' AND OLD.state = 'cancelled'
  AND NEW.state <> 'cancelled' AND NEW.generation = OLD.generation
BEGIN
  SELECT RAISE(ABORT, 'Reopening a cancelled shipment requires a new generation.');
END;
