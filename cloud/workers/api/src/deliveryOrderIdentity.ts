import { normalizeDropId } from '../../../../shared/deploymentCore.js';
import { parsePositiveSafeInteger } from '../../../../shared/positiveInteger.js';
import type { CommerceDocumentKey } from './commerceRepositoryTypes.js';
import { parseDropDeliveryOrderPath } from './dropPaths.js';

export function resolveDeliveryId(args: {
  deliveryDocId: unknown;
  storedDeliveryId?: unknown;
  dropId?: string;
  storedDropId?: unknown;
}): number | null {
  const { deliveryDocId, storedDeliveryId, dropId, storedDropId } = args;
  if (dropId !== undefined && storedDropId != null && storedDropId !== '' &&
      (typeof storedDropId !== 'string' || normalizeDropId(storedDropId) !== dropId)) return null;
  const id = parsePositiveSafeInteger(deliveryDocId);
  if (id === null || storedDeliveryId == null) return id;
  const stored = parsePositiveSafeInteger(typeof storedDeliveryId === 'string' ? storedDeliveryId.trim() : storedDeliveryId);
  return stored === id ? id : null;
}

export function resolveDeliveryOrderIdentity(key: CommerceDocumentKey, order: Record<string, unknown>) {
  const path = parseDropDeliveryOrderPath(key.path);
  if (!path || key.kind !== 'delivery_order' || key.documentId !== path.documentId || key.dropId !== path.dropId) return null;
  const dropId = normalizeDropId(path.dropId);
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(dropId)) return null;
  const deliveryId = resolveDeliveryId({
    deliveryDocId: path.deliveryId, storedDeliveryId: order.deliveryId, dropId, storedDropId: order.dropId,
  });
  return deliveryId === null ? null : { dropId, deliveryId };
}

export function resolveDeliveryRecoveryIdentity(key: CommerceDocumentKey, order: Record<string, unknown>) {
  const identity = resolveDeliveryOrderIdentity(key, order);
  return identity?.dropId === key.dropId ? identity : null;
}
