ALTER TABLE commerce_documents ADD COLUMN recovery_metadata_valid INTEGER
GENERATED ALWAYS AS (
  CASE WHEN document_kind = 'delivery_order'
    AND document_path = 'drops/' || drop_id || '/deliveryOrders/' || document_id
    AND instr(document_path, char(0)) = 0
    AND length(drop_id) > 0 AND drop_id NOT GLOB '*[^!-~]*' AND instr(drop_id, '/') = 0
    AND length(document_id) > 0 AND document_id NOT GLOB '*[^!-~]*' AND instr(document_id, '/') = 0
    AND typeof(version) = 'integer' AND version BETWEEN 1 AND 9007199254740991
    AND typeof(create_time) = 'text' AND typeof(update_time) = 'text'
    AND ((processed_at_seconds IS NULL AND processed_at_nanos IS NULL) OR
      (typeof(processed_at_seconds) = 'integer' AND processed_at_seconds BETWEEN 0 AND 9007199254740991
        AND typeof(processed_at_nanos) = 'integer' AND processed_at_nanos BETWEEN 0 AND 999999999))
  THEN 1 ELSE 0 END
) VIRTUAL;

ALTER TABLE commerce_documents ADD COLUMN recovery_delivery_id INTEGER
GENERATED ALWAYS AS (
  CASE WHEN recovery_metadata_valid = 1
    AND length(drop_id) <= 64 AND drop_id GLOB '[a-z0-9]*' AND drop_id NOT GLOB '*[^a-z0-9_-]*'
    AND CAST(document_id AS INTEGER) BETWEEN 1 AND 9007199254740991
    AND CAST(CAST(document_id AS INTEGER) AS TEXT) = document_id
    AND (json_extract(document_json, '$.dropId') IS NULL
      OR (json_type(document_json, '$.dropId') = 'text'
        AND (json_extract(document_json, '$.dropId') IN ('', drop_id)
          OR lower(trim(replace(json_extract(document_json, '$.dropId'), char(8490), 'k'),
            char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
              8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) = drop_id)))
    AND (json_extract(document_json, '$.deliveryId') IS NULL
      OR (json_type(document_json, '$.deliveryId') IN ('integer', 'real')
        AND json_extract(document_json, '$.deliveryId') = CAST(document_id AS INTEGER))
      OR (json_type(document_json, '$.deliveryId') = 'text'
        AND trim(json_extract(document_json, '$.deliveryId'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
            8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) = document_id))
  THEN CAST(document_id AS INTEGER) END
) VIRTUAL;

ALTER TABLE commerce_documents ADD COLUMN recovery_created_at_ms REAL
GENERATED ALWAYS AS (
  CASE WHEN document_kind = 'delivery_order'
    AND json_type(document_json, '$.createdAt') IN ('integer', 'real')
    AND json_extract(document_json, '$.createdAt') > 0
    AND json_extract(document_json, '$.createdAt') <= 1.7976931348623157e308
  THEN json_extract(document_json, '$.createdAt') END
) VIRTUAL;

DROP INDEX commerce_documents_delivery_owner_status;
CREATE INDEX commerce_documents_delivery_owner_status
  ON commerce_documents (
    document_kind, owner, status, document_path, drop_id,
    recovery_delivery_id, recovery_created_at_ms, recovery_metadata_valid
  )
  WHERE document_kind = 'delivery_order';

PRAGMA optimize;
