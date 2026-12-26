import {
  commerceKeys,
  type CommerceDocumentData,
  type CommerceDocumentKey,
  type CommerceDocumentRecord,
  type CommerceUnitOfWork,
  type D1CommerceRepository,
} from './commerceRepository.js';
import {
  readCommerceRecord,
  requireCommerceKey,
  type CommerceReadContext,
} from './commerceTransactions.js';
import { ProfileReadError } from './dataAccess.js';
import {
  parseDeliveryFulfillmentState,
  type DeliveryFulfillmentState,
} from './deliveryOrderReadModel.js';
import type { FulfillmentUpdates } from './fulfillmentDeliveryOrderUpdates.js';
import type { DeliveryOrderUpdates } from './deliveryOrderUpdates.js';
import type { DeliveryOrderCreate } from './deliveryOrderCreate.js';
import type { RecoverySnapshot } from './deliveryRecoveryPersistence.js';
export type { RecoverySnapshot } from './deliveryRecoveryPersistence.js';

export type DeliveryOrderKey = CommerceDocumentKey<'delivery_order'>;
export type DeliveryOrderDocument = CommerceDocumentRecord<CommerceDocumentData, 'delivery_order'>;
export type DeliveryOrderFulfillmentDocument = DeliveryOrderDocument & {
  fulfillment: DeliveryFulfillmentState;
};

export function deliveryOrderKey(path: string): DeliveryOrderKey {
  const key = requireCommerceKey(path);
  if (key.kind !== 'delivery_order') throw new Error('Invalid delivery order document path.');
  return { ...key, kind: key.kind };
}

function deliveryOrderDocument(record: CommerceDocumentRecord): DeliveryOrderDocument {
  if (record.key.kind !== 'delivery_order') throw new Error('Invalid delivery order document kind.');
  return { ...record, key: { ...record.key, kind: record.key.kind } };
}

export function deliveryOrderFulfillmentDocument(record: DeliveryOrderDocument): DeliveryOrderFulfillmentDocument {
  return { ...record, fulfillment: parseDeliveryFulfillmentState(record.data) };
}

export async function stageFulfillmentOrder(
  unit: CommerceUnitOfWork, record: DeliveryOrderDocument, updates?: FulfillmentUpdates,
): Promise<DeliveryOrderDocument> {
  if (!updates) return record;
  await updateDeliveryOrder(unit, record.key, updates);
  return deliveryOrderDocument(unit.stagedDocument(record.key));
}

export function updateDeliveryOrder(
  transaction: Pick<CommerceUnitOfWork, 'update'>,
  key: DeliveryOrderKey,
  updates: DeliveryOrderUpdates,
): Promise<void> {
  return transaction.update(key, updates);
}

export async function createDeliveryOrder(
  transaction: Pick<CommerceUnitOfWork, 'create'>,
  key: DeliveryOrderKey,
  data: DeliveryOrderCreate,
): Promise<DeliveryOrderDocument> {
  return deliveryOrderDocument(await transaction.create(key, data));
}

export async function readDeliveryOrder(
  context: CommerceReadContext,
  key: DeliveryOrderKey,
  transaction?: CommerceUnitOfWork,
): Promise<DeliveryOrderDocument | null> {
  const document = await readCommerceRecord(context, key, transaction);
  return document ? deliveryOrderDocument(document) : null;
}

export function readDeliveryRecovery(
  context: { repository: Pick<D1CommerceRepository, 'getRecoverySnapshot'> },
  key: DeliveryOrderKey,
  transaction?: CommerceUnitOfWork,
): Promise<RecoverySnapshot | null> {
  return (transaction ?? context.repository).getRecoverySnapshot(key);
}

export async function loadDeliveryOrderDocument(
  context: { repository: Pick<D1CommerceRepository, 'get'> },
  dropId: string,
  deliveryId: number,
): Promise<DeliveryOrderDocument> {
  const document = await context.repository.get(commerceKeys.deliveryOrder(dropId, String(deliveryId)));
  if (!document) throw new ProfileReadError('not-found', 404, 'Delivery order not found');
  return deliveryOrderDocument(document);
}
