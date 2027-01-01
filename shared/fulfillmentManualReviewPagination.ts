import type { FulfillmentManualReviewCursor } from './contracts.ts';
import { isCommerceDocumentSegment } from './commerceDocumentPath.ts';

export const DEFAULT_MANUAL_REVIEW_LIMIT = 25;
export const MAX_MANUAL_REVIEW_LIMIT = 100;

export type ManualReviewSelection =
  | { dropId: string; dropIds?: never }
  | { dropIds: readonly string[]; dropId?: never };

function manualReviewSortAt(data: { failedAt?: unknown; createdAt?: unknown }): number {
  const failedAt = typeof data.failedAt === 'number' && Number.isFinite(data.failedAt) ? data.failedAt : 0;
  const createdAt = typeof data.createdAt === 'number' && Number.isFinite(data.createdAt) ? data.createdAt : 0;
  return failedAt || createdAt || 0;
}

const utf8 = new TextEncoder();

function compareSqliteBinary(left: string, right: string): number {
  if (left === right) return 0;
  const a = utf8.encode(left);
  const b = utf8.encode(right);
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export function isFulfillmentManualReviewCursor(
  value: unknown, dropIds: readonly string[], previous?: FulfillmentManualReviewCursor | null,
): value is FulfillmentManualReviewCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const cursor = value as Record<string, unknown>;
  const keys = ['version', 'dropId', 'sortAtMs', 'sessionId', 'documentPath'];
  if (Object.keys(cursor).length !== keys.length || !keys.every(key => Object.hasOwn(cursor, key)) ||
    cursor.version !== 1 || typeof cursor.dropId !== 'string' || !dropIds.includes(cursor.dropId) ||
    typeof cursor.sortAtMs !== 'number' || !Number.isFinite(cursor.sortAtMs) ||
    typeof cursor.sessionId !== 'string' || !cursor.sessionId || typeof cursor.documentPath !== 'string') return false;
  const prefix = `drops/${cursor.dropId}/stripeCheckouts/`;
  if (!cursor.documentPath.startsWith(prefix) || !isCommerceDocumentSegment(cursor.documentPath.slice(prefix.length))) return false;
  if (!previous) return true;
  if (cursor.sortAtMs !== previous.sortAtMs) return cursor.sortAtMs < previous.sortAtMs;
  if (cursor.dropId !== previous.dropId) return cursor.dropId > previous.dropId;
  const sessionOrder = compareSqliteBinary(cursor.sessionId, previous.sessionId);
  if (sessionOrder !== 0) return sessionOrder < 0;
  return cursor.documentPath < previous.documentPath;
}

export function manualReviewDocumentCursor(
  dropId: string,
  document: { key: { documentId: string; path: string }; data: Record<string, unknown> },
): FulfillmentManualReviewCursor {
  return {
    version: 1,
    dropId,
    sortAtMs: manualReviewSortAt(document.data),
    sessionId: typeof document.data.sessionId === 'string' && document.data.sessionId.trim()
      ? document.data.sessionId.trim() : document.key.documentId,
    documentPath: document.key.path,
  };
}
