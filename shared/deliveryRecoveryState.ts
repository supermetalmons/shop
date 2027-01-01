import { isCommerceDocumentSegment } from './commerceDocumentPath.ts';
import { decodePendingReceiptSubmission, type PendingReceiptSubmission } from './pendingReceiptSubmission.ts';
import {
  nextPreparedDeliveryRecoveryDelayMs,
  normalizeRecoveryCount,
  positiveRecoveryTimeMs,
  processingRecoveryRetryAtMs,
} from './deliveryRecovery.ts';

export type DeliveryRecoveryRecord = {
  parentPath: string;
  generation: string;
  revision: number;
  leaseId: string | null;
  receiptRecoveryJson: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  preparedDelayMs: number | null;
  preparedExplicitAtMs: number | null;
  processingRetryAtMs: number | null;
  leaseExpiresAtMs: number | null;
  typed: boolean;
  attemptCount: number | null;
  lastAttemptAtMs: number | null;
  preparedProbeCount: number | null;
  journalPatchJson: string | null;
};

const BASE_COLUMNS = {
  parentPath: 'parent_path', generation: 'generation', revision: 'revision', leaseId: 'lease_id',
  receiptRecoveryJson: 'receipt_recovery_json', createdAtMs: 'created_at_ms', updatedAtMs: 'updated_at_ms',
  preparedDelayMs: 'prepared_delay_ms', preparedExplicitAtMs: 'prepared_explicit_at_ms',
  processingRetryAtMs: 'processing_retry_at_ms', leaseExpiresAtMs: 'lease_expires_at_ms',
} as const;

export const DELIVERY_RECOVERY_FIELD_COLUMNS = {
  ...BASE_COLUMNS, typed: 'typed_revision', attemptCount: 'attempt_count', lastAttemptAtMs: 'last_attempt_at_ms',
  preparedProbeCount: 'prepared_probe_count', journalPatchJson: 'journal_patch_json',
} as const satisfies Record<keyof DeliveryRecoveryRecord, string>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function integer(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function payload(raw: string | null): unknown {
  if (raw === null) return undefined;
  if (typeof raw !== 'string') throw new Error('Invalid delivery recovery JSON.');
  try { return JSON.parse(raw); }
  catch { throw new Error('Invalid delivery recovery JSON.'); }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown) {
  if (value === undefined) return null;
  try { return Math.min(Number.MAX_SAFE_INTEGER, normalizeRecoveryCount(value)); }
  catch { return 0; }
}

function legacyFields(raw: string | null) {
  const value = payload(raw);
  const recovery = object(value) ? value : {};
  return {
    attemptCount: count(recovery.attemptCount),
    lastAttemptAtMs: finite(recovery.lastAttemptAt) ? recovery.lastAttemptAt : null,
    preparedProbeCount: count(recovery.preparedProbeCount),
    preparedExplicitAtMs: positiveRecoveryTimeMs(recovery.nextPreparedProbeAt),
    leaseExpiresAtMs: finite(recovery.leaseExpiresAt) ? recovery.leaseExpiresAt : null,
  };
}

type RecoveryJournalPatch = {
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  lastPreparedProbeAt?: number | null;
  pendingSubmission?: PendingReceiptSubmission | null;
  status?: null;
};

type StoredJournalPatch = RecoveryJournalPatch & { nextPreparedProbeAt?: null };

function journalPatch(raw: string | null): StoredJournalPatch {
  if (raw === null) return {};
  const patch = payload(raw);
  if (!object(patch) || !Object.entries(patch).every(([key, value]) => {
    switch (key) {
      case 'lastErrorCode':
      case 'lastErrorMessage': return value === null || typeof value === 'string';
      case 'lastPreparedProbeAt': return value === null || finite(value);
      case 'pendingSubmission': return value === null || decodePendingReceiptSubmission(value, 'typed') !== null;
      case 'nextPreparedProbeAt':
      case 'status': return value === null;
      default: return false;
    }
  })) throw new Error('Invalid delivery recovery journal.');
  return patch;
}

export function deliveryRecoveryPayload(record: DeliveryRecoveryRecord): unknown {
  const raw = payload(record.receiptRecoveryJson);
  if (!record.typed) return raw;
  const view = object(raw) ? raw : {};
  const assign = (key: string, value: unknown) => {
    if (value === null) delete view[key];
    else view[key] = value;
  };
  if (record.attemptCount !== count(view.attemptCount) ||
    record.lastAttemptAtMs !== (finite(view.lastAttemptAt) ? view.lastAttemptAt : null)) {
    assign('attemptCount', record.attemptCount);
    assign('lastAttemptAt', record.lastAttemptAtMs);
  }
  if (record.preparedProbeCount !== count(view.preparedProbeCount)) assign('preparedProbeCount', record.preparedProbeCount);
  assign('leaseExpiresAt', record.leaseExpiresAtMs);
  for (const [key, value] of Object.entries(journalPatch(record.journalPatchJson))) assign(key, value);
  if (record.preparedExplicitAtMs !== positiveRecoveryTimeMs(view.nextPreparedProbeAt)) {
    assign('nextPreparedProbeAt', record.preparedExplicitAtMs);
  }
  return !object(raw) && !Object.keys(view).length ? raw : view;
}

export function parseDeliveryRecoveryRecord(value: unknown): DeliveryRecoveryRecord {
  if (!object(value)) throw new Error('Invalid delivery recovery record.');
  const row = value;
  const path = typeof row.parentPath === 'string' ? /^drops\/([^/]+)\/deliveryOrders\/([^/]+)$/.exec(row.parentPath) : null;
  if (!path || !isCommerceDocumentSegment(path[1]) || !isCommerceDocumentSegment(path[2]) ||
    typeof row.generation !== 'string' || !UUID_PATTERN.test(row.generation) ||
    (row.leaseId !== null && (typeof row.leaseId !== 'string' || !UUID_PATTERN.test(row.leaseId))) ||
    !integer(row.revision, 1) || !integer(row.createdAtMs) || !integer(row.updatedAtMs) ||
    row.updatedAtMs < row.createdAtMs || (row.receiptRecoveryJson !== null && typeof row.receiptRecoveryJson !== 'string') ||
    typeof row.typed !== 'boolean' || (row.journalPatchJson !== null && typeof row.journalPatchJson !== 'string')) {
    throw new Error('Invalid delivery recovery record.');
  }
  if (row.typed) {
    payload(row.receiptRecoveryJson);
    journalPatch(row.journalPatchJson);
  } else if (row.journalPatchJson !== null ||
    Object.entries(legacyFields(row.receiptRecoveryJson)).some(([field, expected]) => row[field] !== expected)) {
    throw new Error('Invalid delivery recovery projections.');
  }
  if ((row.attemptCount !== null && !integer(row.attemptCount)) ||
    (row.preparedProbeCount !== null && !integer(row.preparedProbeCount)) ||
    (row.lastAttemptAtMs !== null && !finite(row.lastAttemptAtMs)) ||
    (row.leaseExpiresAtMs !== null && !finite(row.leaseExpiresAtMs)) ||
    (row.preparedExplicitAtMs !== null && (!finite(row.preparedExplicitAtMs) || row.preparedExplicitAtMs <= 0)) ||
    row.preparedDelayMs !== nextPreparedDeliveryRecoveryDelayMs(row.preparedProbeCount) ||
    row.processingRetryAtMs !== processingRecoveryRetryAtMs(row.lastAttemptAtMs)) {
    throw new Error('Invalid delivery recovery projections.');
  }
  return Object.fromEntries(Object.keys(DELIVERY_RECOVERY_FIELD_COLUMNS).map((field) => [field, row[field]])) as DeliveryRecoveryRecord;
}

export function createDeliveryRecoveryRecord(input: {
  parentPath: string;
  receiptRecoveryJson: string | null;
  nowMs: number;
  generation: string;
}): DeliveryRecoveryRecord {
  const fields = legacyFields(input.receiptRecoveryJson);
  return parseDeliveryRecoveryRecord({
    parentPath: input.parentPath, generation: input.generation, revision: 1, leaseId: null,
    receiptRecoveryJson: input.receiptRecoveryJson, createdAtMs: input.nowMs, updatedAtMs: input.nowMs,
    ...fields, typed: false, journalPatchJson: null,
    preparedDelayMs: nextPreparedDeliveryRecoveryDelayMs(fields.preparedProbeCount),
    processingRetryAtMs: processingRecoveryRetryAtMs(fields.lastAttemptAtMs),
  });
}

type RecoveryChanges = Partial<Pick<DeliveryRecoveryRecord,
  'leaseId' | 'leaseExpiresAtMs' | 'attemptCount' | 'lastAttemptAtMs' | 'preparedProbeCount' | 'preparedExplicitAtMs'>> &
  { journal?: RecoveryJournalPatch };

export function updateDeliveryRecoveryRecord(
  value: DeliveryRecoveryRecord,
  changes: Partial<Pick<DeliveryRecoveryRecord, 'receiptRecoveryJson' | 'leaseId'>>,
  nowMs: number,
): DeliveryRecoveryRecord {
  const record = parseDeliveryRecoveryRecord(value);
  const replacement = changes.receiptRecoveryJson === undefined ? record :
    createDeliveryRecoveryRecord({ ...record, receiptRecoveryJson: changes.receiptRecoveryJson, nowMs: record.createdAtMs });
  return parseDeliveryRecoveryRecord({
    ...replacement, typed: record.typed, leaseId: changes.leaseId === undefined ? record.leaseId : changes.leaseId,
    revision: record.revision + 1, updatedAtMs: Math.max(record.updatedAtMs, nowMs),
  });
}

export function advanceDeliveryRecovery(
  value: DeliveryRecoveryRecord, changes: RecoveryChanges, nowMs: number,
): DeliveryRecoveryRecord {
  const { journal, ...fields } = changes;
  const next = { ...parseDeliveryRecoveryRecord(value), ...fields };
  const updateLegacyDeadline = fields.preparedExplicitAtMs !== undefined && value.receiptRecoveryJson !== null;
  if (journal || updateLegacyDeadline) {
    const patch = { ...journalPatch(value.journalPatchJson), ...journal };
    if (updateLegacyDeadline) {
      if (fields.preparedExplicitAtMs === null) patch.nextPreparedProbeAt = null;
      else delete patch.nextPreparedProbeAt;
    }
    next.journalPatchJson = Object.keys(patch).length ? JSON.stringify(patch) : null;
  }
  return parseDeliveryRecoveryRecord({
    ...next, typed: true, revision: value.revision + 1, updatedAtMs: Math.max(value.updatedAtMs, nowMs),
    preparedDelayMs: nextPreparedDeliveryRecoveryDelayMs(next.preparedProbeCount),
    processingRetryAtMs: processingRecoveryRetryAtMs(next.lastAttemptAtMs),
  });
}

export function parseDeliveryRecoveryRow(value: unknown): DeliveryRecoveryRecord {
  if (!object(value)) throw new Error('Invalid delivery recovery row.');
  const typed = value.typed_revision != null;
  const row = Object.fromEntries(Object.entries(DELIVERY_RECOVERY_FIELD_COLUMNS).map(([field, column]) => [field, value[column]]));
  if (typed) {
    if (value.typed_revision !== value.revision) throw new Error('Stale delivery recovery revision.');
    return parseDeliveryRecoveryRecord({ ...row, typed });
  }
  if (value.attempt_count != null || value.last_attempt_at_ms != null || value.prepared_probe_count != null ||
    value.journal_patch_json != null) throw new Error('Invalid delivery recovery row.');
  const { attemptCount, lastAttemptAtMs, preparedProbeCount } = legacyFields(row.receiptRecoveryJson as string | null);
  return parseDeliveryRecoveryRecord({ ...row, typed, attemptCount, lastAttemptAtMs, preparedProbeCount, journalPatchJson: null });
}

export function deliveryRecoveryRow(value: DeliveryRecoveryRecord): Record<string, string | number | null> {
  const record = parseDeliveryRecoveryRecord(value);
  const columns = record.typed ? DELIVERY_RECOVERY_FIELD_COLUMNS : BASE_COLUMNS;
  return Object.fromEntries(Object.entries(columns).map(([field, column]) =>
    [column, field === 'typed' ? record.revision : record[field as keyof Omit<DeliveryRecoveryRecord, 'typed'>]]));
}
