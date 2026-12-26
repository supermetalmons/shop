import type { FulfillmentOrdersCursor } from './contracts.ts';
import { isCommerceDocumentSegment } from './commerceDocumentPath.ts';

export const FULFILLMENT_ORDER_LIMIT = 1000;
export const MAX_FULFILLMENT_ORDER_DROPS = 20;

export function fulfillmentCursorPath(cursor: Pick<FulfillmentOrdersCursor, 'dropId' | 'id'>, singleDropId?: string): string {
  const dropId = cursor.dropId ?? singleDropId;
  if (!dropId) throw new Error('Missing fulfillment cursor drop');
  return `drops/${dropId}/deliveryOrders/${cursor.id}`;
}

export function isFulfillmentOrdersCursor(
  value: unknown,
  previous?: FulfillmentOrdersCursor | null,
  includeUndated = false,
  dropIds?: readonly string[],
): value is FulfillmentOrdersCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== (dropIds ? 3 : 2) || !Object.hasOwn(value, 'id') || !Object.hasOwn(value, 'processedAt')) return false;
  const { id, processedAt, dropId } = value as Partial<FulfillmentOrdersCursor>;
  if (dropIds && (!Object.hasOwn(value, 'dropId') || !dropId || !dropIds.includes(dropId) || !isCommerceDocumentSegment(id))) return false;
  if (typeof id !== 'string' || !id || id.length > 128) return false;
  const advances = (before: FulfillmentOrdersCursor) => dropIds
    ? !!before.dropId && fulfillmentCursorPath({ id, dropId }) < fulfillmentCursorPath(before)
    : id < before.id;
  if (processedAt === null) return includeUndated && (previous?.processedAt !== null || advances(previous));
  if (previous?.processedAt === null || !processedAt || typeof processedAt !== 'object' || Array.isArray(processedAt) ||
    Object.keys(processedAt).length !== 2 || !Object.hasOwn(processedAt, 'seconds') || !Object.hasOwn(processedAt, 'nanos')) {
    return false;
  }
  const { seconds, nanos } = processedAt;
  if (!Number.isSafeInteger(seconds) || seconds < 0 ||
    !Number.isInteger(nanos) || nanos < 0 || nanos > 999_999_999) return false;
  if (!previous) return true;
  if (seconds !== previous.processedAt.seconds) return seconds < previous.processedAt.seconds;
  if (nanos !== previous.processedAt.nanos) return nanos < previous.processedAt.nanos;
  return advances(previous);
}
