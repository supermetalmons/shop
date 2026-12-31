import { resolveDeliveryRecoveryIdentity } from '../../cloud/workers/api/src/deliveryOrderIdentity.ts';
import { positiveRecoveryTimeMs } from '../../shared/deliveryRecovery.ts';
import { parseDeliveryRecoveryRow } from '../../shared/deliveryRecoveryState.ts';
import { parseNotificationOutboxRow } from '../../shared/notificationOutbox.ts';
import { parsePackStatusOutboxRow } from '../../shared/packStatusOutbox.ts';
import { parseStripeCheckoutStateRow } from '../../shared/stripeCheckoutState.ts';
import { parseCommerceD1DocumentRow, safeInteger, type CommerceD1Row } from './commerceD1Maintenance.ts';

const outboxParent = {
  alias: 'outbox',
  columns: `outbox.*, document.document_kind AS parent_kind, document.drop_id AS parent_drop_id,
    document.document_path AS parent_document_path`,
  joins: 'LEFT JOIN commerce_documents AS document ON document.document_path = outbox.parent_path',
};

export const NOTIFICATION_OUTBOX_SCAN = { ...outboxParent, table: 'commerce_notification_outbox', keys: ['parent_path', 'family'] };
export const PACK_STATUS_OUTBOX_SCAN = { ...outboxParent, table: 'commerce_pack_status_outbox', keys: ['parent_path'] };

function validateOutboxParent(row: CommerceD1Row, record: { parentPath: string; dropId: string },
  kind: 'delivery_order' | 'stripe_checkout', invalidParent: string): void {
  if (row.parent_document_path !== record.parentPath || row.parent_drop_id !== record.dropId || row.parent_kind !== kind) {
    throw new Error(invalidParent);
  }
}

export function validateNotificationOutboxRow(row: CommerceD1Row, invalidParent = 'Notification outbox parent identity is invalid.'): void {
  const record = parseNotificationOutboxRow(row);
  validateOutboxParent(row, record, record.family === 'stripe_terminal' ? 'stripe_checkout' : 'delivery_order', invalidParent);
}

export function validatePackStatusOutboxRow(row: CommerceD1Row, invalidParent = 'Pack-status outbox parent identity is invalid.'): void {
  validateOutboxParent(row, parsePackStatusOutboxRow(row), 'delivery_order', invalidParent);
}

export const STRIPE_CHECKOUT_AUDIT_COLUMNS = `checkout.*, document.document_path AS parent_path,
  document.document_kind AS parent_kind, document.version AS parent_version`;

export function validateStripeCheckoutRow(row: CommerceD1Row, invalidParent = 'Stripe checkout state parent or version is invalid.'): void {
  const state = parseStripeCheckoutStateRow(row);
  if (row.parent_kind !== 'stripe_checkout' || row.parent_path !== state.documentPath || row.parent_version !== state.documentVersion) {
    throw new Error(invalidParent);
  }
}

export const LEGACY_DELIVERY_RECOVERY_COUNT_SQL = `SELECT COUNT(*) AS count FROM commerce_documents
  WHERE document_kind = 'delivery_order' AND json_type(document_json, '$.receiptRecovery') IS NOT NULL`;

export function inspectLegacyDeliveryRecovery(rows: CommerceD1Row[]) {
  if (rows.length !== 1) throw new Error('Invalid legacy delivery recovery metadata count.');
  const count = safeInteger(rows[0].count, 'Legacy delivery recovery metadata count');
  return { count, error: count === 0 ? null : 'Commerce D1 delivery recovery metadata is not canonical.' };
}

export const DELIVERY_RECOVERY_AUDIT_COLUMNS = `recovery.*, document.document_path, document.document_kind,
  document.drop_id, document.document_id, json_remove(document.document_json, '$.receiptRecovery') AS document_json,
  document.version, document.create_time, document.update_time, inputs.recovery_metadata_valid,
  inputs.recovery_delivery_id, inputs.recovery_created_at_ms`;

export const DELIVERY_RECOVERY_INPUTS_JOIN = `LEFT JOIN commerce_documents AS inputs INDEXED BY commerce_documents_delivery_owner_status
  ON inputs.document_kind = 'delivery_order' AND inputs.owner IS document.owner AND inputs.status IS document.status
    AND inputs.document_path = document.document_path AND inputs.drop_id = document.drop_id`;

export function validateDeliveryRecoveryRow(row: CommerceD1Row, invalidParent = 'Delivery recovery state parent is invalid.'): void {
  if (row.parent_path === null) throw new Error(`Delivery recovery state is missing: ${String(row.document_path)}.`);
  if (row.document_kind !== 'delivery_order' || row.document_path !== row.parent_path) {
    throw new Error(invalidParent);
  }
  const document = parseCommerceD1DocumentRow(row);
  parseDeliveryRecoveryRow(row);
  const identity = resolveDeliveryRecoveryIdentity(document, document.data);
  if (row.recovery_metadata_valid !== 1 || row.recovery_delivery_id !== (identity?.deliveryId ?? null) ||
      row.recovery_created_at_ms !== positiveRecoveryTimeMs(document.data.createdAt)) {
    throw new Error(`Invalid delivery recovery order projections: ${document.path}.`);
  }
}
