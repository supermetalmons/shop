DROP INDEX commerce_documents_assignment_claim;
CREATE INDEX commerce_documents_assignment_claim
  ON commerce_documents (document_kind, irl_claim_code, document_path)
  WHERE document_kind = 'box_assignment';

DROP INDEX commerce_documents_delivery_drop_status;
CREATE INDEX commerce_documents_delivery_drop_status
  ON commerce_documents (document_kind, drop_id, status, document_path)
  WHERE document_kind = 'delivery_order';

DROP INDEX commerce_documents_delivery_owner_status;
CREATE INDEX commerce_documents_delivery_owner_status
  ON commerce_documents (document_kind, owner, status, document_path)
  WHERE document_kind = 'delivery_order';

DROP INDEX commerce_documents_drop_processed_cursor;
CREATE INDEX commerce_documents_drop_processed_cursor
  ON commerce_documents (
    document_kind, drop_id, status, processed_at_seconds DESC, processed_at_nanos DESC, document_path DESC
  )
  WHERE document_kind = 'delivery_order';

DROP INDEX commerce_documents_fulfillment_status;
CREATE INDEX commerce_documents_fulfillment_status
  ON commerce_documents (document_kind, fulfillment_status, document_path)
  WHERE document_kind = 'delivery_order';

DROP INDEX commerce_documents_manual_review;
CREATE INDEX commerce_documents_manual_review
  ON commerce_documents (document_kind, drop_id, manual_refund_review_required, document_path)
  WHERE document_kind = 'stripe_checkout';

DROP INDEX commerce_documents_owner_processed_cursor;
CREATE INDEX commerce_documents_owner_processed_cursor
  ON commerce_documents (
    document_kind, owner, status, processed_at_seconds DESC, processed_at_nanos DESC, document_path DESC
  )
  WHERE document_kind = 'delivery_order';

CREATE INDEX commerce_stripe_checkout_operation
  ON commerce_documents (drop_id, owner, json_extract(document_json, '$.operationId'))
  WHERE document_kind = 'stripe_checkout';

PRAGMA optimize;
