CREATE INDEX dmx_redemptions_delivery_id ON dmx_redemptions(chain_id, order_id);

DROP TRIGGER commerce_dmx_redemption_delivery_id_reserved;
CREATE TRIGGER commerce_dmx_redemption_delivery_id_reserved
BEFORE INSERT ON commerce_documents
WHEN NEW.document_kind = 'delivery_order'
  AND NEW.drop_id IN ('divination_machina_x', 'divination_machina_x_testnet')
  AND EXISTS (
    SELECT 1 FROM dmx_redemptions AS redemption
    WHERE redemption.chain_id = CASE NEW.drop_id WHEN 'divination_machina_x' THEN 1 ELSE 11155111 END
      AND redemption.order_id = CAST(NEW.document_id AS INTEGER)
      AND CAST(redemption.order_id AS TEXT) = NEW.document_id
      AND (NEW.source IS NOT 'dmx_redemption'
        OR json_extract(NEW.document_json, '$.requestId') IS NOT redemption.request_id
        OR NEW.owner IS NOT redemption.wallet)
  )
BEGIN
  SELECT RAISE(ABORT, 'commerce transaction conflict: DMX delivery ID reserved');
END;
