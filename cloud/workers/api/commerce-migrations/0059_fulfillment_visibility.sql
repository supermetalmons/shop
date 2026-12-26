ALTER TABLE commerce_documents ADD COLUMN fulfillment_visibility TEXT
GENERATED ALWAYS AS (
  CASE
    WHEN trim(source, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
      8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) = 'admin_irl_redeem'
      THEN 'redeemed_for_irl'
    WHEN fulfillment_status = 'Shipped' THEN 'shipped'
    ELSE 'not_shipped'
  END
) VIRTUAL;

CREATE INDEX commerce_delivery_orders_visibility_cursor
  ON commerce_documents (
    drop_id, fulfillment_visibility, processed_at_seconds DESC, processed_at_nanos DESC, document_path DESC
  )
  WHERE document_kind = 'delivery_order' AND status = 'ready_to_ship';

PRAGMA optimize;
