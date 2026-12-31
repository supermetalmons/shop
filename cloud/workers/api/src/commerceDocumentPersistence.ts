import {
  cloneData, dataField, materializeDocument, materializeUpdate, processedTimestampForUpdate,
  setDataField, timestampString, type StoredDocument,
} from './commerceDocumentCodec.js';
import {
  CommerceRepositoryError, type CommerceDocumentKey, type CommerceDocumentWriteData,
  type CommerceJsonValue, type CommerceTimestamp,
} from './commerceRepositoryTypes.js';
import {
  assertStripeCheckoutMetadataRoot, materializeStripeCheckoutState, splitStripeCheckoutWrite, type StripeCheckoutWrite,
} from './stripeCheckout/writes.js';

export type DocumentWrite = { metadata: CommerceDocumentWriteData; state?: StripeCheckoutWrite['state'] };

export function documentWrite(key: CommerceDocumentKey, fields: CommerceDocumentWriteData): DocumentWrite {
  return key.kind === 'stripe_checkout' ? splitStripeCheckoutWrite(fields) : { metadata: fields };
}

function patchMetadata(current: StoredDocument | null, write: DocumentWrite, now: CommerceTimestamp) {
  const updates = write.metadata;
  if (current && !Object.keys(updates).length) return { data: current.data, processedAt: current.processedAt };
  const data = current ? cloneData(current.data) : {};
  let processedAt = current?.processedAt ?? null;
  for (const [fieldPath, update] of Object.entries(updates)) {
    const parts = fieldPath.split('.');
    if (parts.some(part => !part)) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid commerce field path.');
    }
    if (write.state && parts.length > 1) assertStripeCheckoutMetadataRoot(parts[0]);
    const previous = dataField(data, fieldPath) as CommerceJsonValue | undefined;
    const value = materializeUpdate(previous, update, now);
    setDataField(data, fieldPath, value);
    if (fieldPath === 'processedAt') processedAt = processedTimestampForUpdate(processedAt, previous, update, value, now);
  }
  return { data, processedAt };
}

export function prepareDocument(
  key: CommerceDocumentKey,
  current: StoredDocument | null,
  version: number,
  now: CommerceTimestamp,
  write: DocumentWrite,
  replace: boolean,
): StoredDocument {
  const { data, processedAt } = replace ? materializeDocument(write.metadata, now) : patchMetadata(current, write, now);
  const checkoutState = write.state
    ? materializeStripeCheckoutState(key.path, version, replace ? null : current?.checkoutState ?? null, write.state, now, replace)
    : null;
  const unchanged = checkoutState && current && !replace &&
    (data === current.data || JSON.stringify(data) === JSON.stringify(current.data));
  const updateTime = timestampString(now);
  return {
    key, version, processedAt, updateTime, checkoutState,
    createTime: current?.createTime ?? updateTime,
    data: unchanged ? current.data : data,
  };
}

export function commerceDocumentWriteStatement(
  db: Pick<D1Database, 'prepare'>,
  path: string,
  document: StoredDocument | null,
  original: StoredDocument | null | undefined,
): D1PreparedStatement {
  if (!document) {
    return db.prepare('DELETE FROM commerce_documents WHERE document_path = ?').bind(path);
  }
  if (document.key.kind === 'stripe_checkout' && original && document.data === original.data) {
    return db.prepare(`UPDATE commerce_documents SET version = ?, update_time = ?,
      processed_at_seconds = ?, processed_at_nanos = ? WHERE document_path = ?`).bind(
      document.version, document.updateTime, document.processedAt?.seconds ?? null,
      document.processedAt?.nanos ?? null, path);
  }
  return db.prepare(`INSERT INTO commerce_documents (
    document_path, document_kind, drop_id, document_id, document_json,
    version, create_time, update_time, processed_at_seconds, processed_at_nanos
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(document_path) DO UPDATE SET
    document_kind = excluded.document_kind,
    drop_id = excluded.drop_id,
    document_id = excluded.document_id,
    document_json = excluded.document_json,
    version = excluded.version,
    create_time = excluded.create_time,
    update_time = excluded.update_time,
    processed_at_seconds = excluded.processed_at_seconds,
    processed_at_nanos = excluded.processed_at_nanos`).bind(
    document.key.path,
    document.key.kind,
    document.key.dropId,
    document.key.documentId,
    JSON.stringify(document.data),
    document.version,
    document.createTime,
    document.updateTime,
    document.processedAt?.seconds ?? null,
    document.processedAt?.nanos ?? null,
  );
}
