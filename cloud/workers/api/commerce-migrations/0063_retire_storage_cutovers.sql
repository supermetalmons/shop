CREATE VIEW commerce_runtime_authority AS
SELECT authority.singleton, authority.authority_state, authority.revision, authority.documents_revision,
  authority.dude_inventory_mode
FROM commerce_authority_control AS authority
JOIN commerce_notification_outbox_control AS notification USING (singleton)
JOIN commerce_stripe_checkout_state_control AS checkout USING (singleton)
JOIN commerce_pack_status_outbox_control AS pack USING (singleton)
JOIN commerce_delivery_recovery_control AS recovery USING (singleton)
WHERE authority.singleton = 1
  AND notification.storage_mode = 'table' AND notification.preparation_state = 'ready'
  AND checkout.storage_mode = 'table' AND checkout.preparation_state = 'ready'
  AND pack.storage_mode = 'table' AND pack.preparation_state = 'ready'
  AND recovery.storage_mode = 'table' AND recovery.preparation_state = 'ready'
  AND notification.source_documents_revision BETWEEN 0 AND authority.documents_revision
  AND checkout.source_documents_revision BETWEEN 0 AND authority.documents_revision
  AND pack.source_documents_revision BETWEEN 0 AND authority.documents_revision
  AND recovery.source_documents_revision BETWEEN 0 AND authority.documents_revision
  AND notification.prepared_at_ms >= 0 AND checkout.prepared_at_ms >= 0
  AND pack.prepared_at_ms >= 0 AND recovery.prepared_at_ms >= 0;

CREATE TABLE commerce_cutover_guard (
  allowed INTEGER NOT NULL CONSTRAINT commerce_requires_ready_storage_or_empty_bootstrap CHECK (allowed = 1)
) STRICT;

INSERT INTO commerce_cutover_guard
WITH controls AS (
  SELECT 1 AS step, * FROM commerce_notification_outbox_control
  UNION ALL SELECT 2, * FROM commerce_stripe_checkout_state_control
  UNION ALL SELECT 3, * FROM commerce_pack_status_outbox_control
  UNION ALL SELECT 4, * FROM commerce_delivery_recovery_control
)
SELECT NOT EXISTS (SELECT 1 FROM commerce_authority_control_lease)
  AND NOT EXISTS (SELECT 1 FROM commerce_commit_guards)
  AND NOT EXISTS (SELECT 1 FROM commerce_wipe_guards)
  AND (EXISTS (SELECT 1 FROM commerce_runtime_authority) OR EXISTS (
    SELECT 1 FROM commerce_authority_control AS authority
    WHERE authority.singleton = 1 AND authority.authority_state = 'paused'
      AND authority.revision = 2 AND authority.documents_revision = 0
      AND (SELECT COUNT(*) FROM controls WHERE singleton = 1 AND (
        (storage_mode = 'legacy' AND preparation_state = 'idle'
          AND source_documents_revision IS NULL AND prepared_at_ms IS NULL)
        OR (authority.dude_inventory_mode = 'rows' AND source_documents_revision = 0 AND (
          (storage_mode = 'legacy' AND preparation_state = 'preparing' AND prepared_at_ms IS NULL)
          OR (storage_mode IN ('legacy', 'table') AND preparation_state = 'ready' AND prepared_at_ms >= 0)
        ))
      )) = 4
      AND NOT EXISTS (
        SELECT 1 FROM controls AS earlier JOIN controls AS later ON earlier.step < later.step
        WHERE earlier.storage_mode <> 'table' AND later.preparation_state <> 'idle'
      )
      AND (authority.paused_at_ms IS NOT NULL OR (authority.dude_inventory_mode = 'legacy'
        AND NOT EXISTS (SELECT 1 FROM commerce_inventory_drops)))
      AND NOT EXISTS (SELECT 1 FROM commerce_inventory_initializations)
      AND NOT EXISTS (
        SELECT 1 FROM commerce_inventory_drops AS inventory
        LEFT JOIN commerce_inventory_sampling AS sampling USING (drop_id)
        WHERE (inventory.ready = 0 AND authority.dude_inventory_mode <> 'legacy')
          OR (inventory.ready = 1 AND (sampling.assigned_count IS NOT 0
            OR sampling.available_count IS NOT inventory.max_dude_id
            OR inventory.max_dude_id <> (SELECT COUNT(*) FROM commerce_available_dudes
              WHERE drop_id = inventory.drop_id)))
      )
      AND NOT EXISTS (
        SELECT 1 FROM commerce_available_dudes AS available
        LEFT JOIN commerce_inventory_drops AS inventory USING (drop_id)
        WHERE inventory.drop_id IS NULL OR available.dude_id > inventory.max_dude_id
          OR available.dude_id <> available.pool_position + 1
      )
      AND NOT EXISTS (SELECT 1 FROM commerce_documents)
      AND NOT EXISTS (SELECT 1 FROM commerce_document_path_revisions)
      AND NOT EXISTS (SELECT 1 FROM commerce_delivery_owner_revisions)
      AND NOT EXISTS (SELECT 1 FROM commerce_notification_outbox)
      AND NOT EXISTS (SELECT 1 FROM commerce_notification_outbox_pending_owners)
      AND NOT EXISTS (SELECT 1 FROM commerce_notification_outbox_stripe_due)
      AND NOT EXISTS (SELECT 1 FROM commerce_stripe_checkout_state)
      AND NOT EXISTS (SELECT 1 FROM commerce_pack_status_outbox)
      AND NOT EXISTS (SELECT 1 FROM commerce_delivery_recovery)
      AND NOT EXISTS (SELECT 1 FROM commerce_preorder_orders)
      AND NOT EXISTS (SELECT 1 FROM commerce_preorder_claims)
      AND NOT EXISTS (SELECT 1 FROM commerce_preorder_asset_lookup)
      AND NOT EXISTS (SELECT 1 FROM stripe_order_disputes)
      AND NOT EXISTS (SELECT 1 FROM commerce_receipt_claim_failure_outbox)
      AND NOT EXISTS (SELECT 1 FROM dmx_redemptions)
      AND NOT EXISTS (SELECT 1 FROM dmx_redemption_cards)
      AND NOT EXISTS (SELECT 1 FROM ethereum_delivery_quotes)
      AND NOT EXISTS (SELECT 1 FROM ethereum_crate_claims)
      AND NOT EXISTS (SELECT 1 FROM ethereum_reconciliation_cursor)
      AND NOT EXISTS (SELECT 1 FROM ethereum_delivery_checkouts)
      AND NOT EXISTS (SELECT 1 FROM ethereum_delivery_checkout_attempts)
      AND NOT EXISTS (SELECT 1 FROM ethereum_checkout_expiry)
      AND NOT EXISTS (SELECT 1 FROM ethereum_111k_retirements)
      AND EXISTS (SELECT 1 FROM ethereum_111k_control WHERE singleton = 1 AND paused = 1 AND revision = 1
        AND chain_id IS NULL AND contract_address IS NULL AND reset_guard_id IS NULL AND last_reset_id IS NULL)
  ));

DROP TRIGGER commerce_notification_outbox_control_update_guard;
DROP TRIGGER commerce_stripe_checkout_control_update_guard;
DROP TRIGGER commerce_pack_status_control_update_guard;
DROP TRIGGER commerce_delivery_recovery_control_update_guard;
DROP TRIGGER commerce_stripe_checkout_state_activate_due;
DROP TRIGGER commerce_notification_outbox_resume_guard;
DROP TRIGGER commerce_stripe_checkout_resume_guard;
DROP TRIGGER commerce_pack_status_resume_guard;
DROP TRIGGER commerce_delivery_recovery_resume_guard;

UPDATE commerce_notification_outbox_control
SET storage_mode = 'table', preparation_state = 'ready', source_documents_revision = 0,
  prepared_at_ms = COALESCE(prepared_at_ms, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
WHERE storage_mode = 'legacy';

UPDATE commerce_stripe_checkout_state_control
SET storage_mode = 'table', preparation_state = 'ready', source_documents_revision = 0,
  prepared_at_ms = COALESCE(prepared_at_ms, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
WHERE storage_mode = 'legacy';

UPDATE commerce_pack_status_outbox_control
SET storage_mode = 'table', preparation_state = 'ready', source_documents_revision = 0,
  prepared_at_ms = COALESCE(prepared_at_ms, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
WHERE storage_mode = 'legacy';

UPDATE commerce_delivery_recovery_control
SET storage_mode = 'table', preparation_state = 'ready', source_documents_revision = 0,
  prepared_at_ms = COALESCE(prepared_at_ms, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
WHERE storage_mode = 'legacy';

CREATE TRIGGER commerce_notification_outbox_control_update_guard
BEFORE UPDATE ON commerce_notification_outbox_control
BEGIN
  SELECT RAISE(ABORT, 'notification outbox control is read-only');
END;

CREATE TRIGGER commerce_stripe_checkout_control_update_guard
BEFORE UPDATE ON commerce_stripe_checkout_state_control
BEGIN
  SELECT RAISE(ABORT, 'stripe checkout state control is read-only');
END;

CREATE TRIGGER commerce_pack_status_control_update_guard
BEFORE UPDATE ON commerce_pack_status_outbox_control
BEGIN
  SELECT RAISE(ABORT, 'pack-status outbox control is read-only');
END;

CREATE TRIGGER commerce_delivery_recovery_control_update_guard
BEFORE UPDATE ON commerce_delivery_recovery_control
BEGIN
  SELECT RAISE(ABORT, 'delivery recovery control is read-only');
END;

INSERT INTO commerce_cutover_guard SELECT EXISTS (SELECT 1 FROM commerce_runtime_authority);
DROP TABLE commerce_cutover_guard;
