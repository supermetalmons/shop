import type { FulfillmentOrdersCursor } from './contracts.ts';

export const FULFILLMENT_ORDER_LIMIT = 1000;

export function isFulfillmentOrdersCursor(
  value: unknown,
  previous?: FulfillmentOrdersCursor | null,
  includeUndated = false,
): value is FulfillmentOrdersCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== 2 || !Object.hasOwn(value, 'id') || !Object.hasOwn(value, 'processedAt')) return false;
  const { id, processedAt } = value as Partial<FulfillmentOrdersCursor>;
  if (typeof id !== 'string' || !id || id.length > 128) return false;
  if (processedAt === null) return includeUndated && (previous?.processedAt !== null || id < previous.id);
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
  return id < previous.id;
}
