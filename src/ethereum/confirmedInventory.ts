import { normalizeEthereumTokenId } from '../../shared/ethereum/protocol';
import { purgeExpiredRecoveryValue, readRecoveryValue, recoveryLifetime, recoveryRecords, saveRecoveryValue } from './recoveryStorage';

type ConfirmedInventory = {
  submittedAt: number;
  tokenIds: string[];
  burnedTokenIds: string[];
};

const scopePrefix = (scope: string) => `confirmed-inventory:v1:${scope}:`;
const storageKey = (scope: string, operationId: string) => `${scopePrefix(scope)}${encodeURIComponent(operationId)}`;

function tokenIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string' && normalizeEthereumTokenId(id) === id);
}

function parse(value: unknown): ConfirmedInventory | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as ConfirmedInventory;
  return Number.isSafeInteger(record.submittedAt) && record.submittedAt >= 0 &&
    tokenIds(record.tokenIds) && tokenIds(record.burnedTokenIds) ? record : null;
}

export function readEthereumConfirmedInventory(scope: string, now = Date.now()): { tokenIds: string[]; burnedTokenIds: string[] } {
  if (typeof window === 'undefined') return { tokenIds: [], burnedTokenIds: [] };
  const records: ConfirmedInventory[] = [];
  for (const [key, value] of recoveryRecords(scopePrefix(scope))) {
    const record = parse(value);
    if (!record) continue;
    if (record.submittedAt + recoveryLifetime <= now) purgeExpiredRecoveryValue(key, now);
    else if (record.submittedAt <= now) records.push(record);
  }
  const burnedTokenIds = new Set(records.flatMap(record => record.burnedTokenIds));
  return {
    tokenIds: [...new Set(records.flatMap(record => record.tokenIds))].filter(id => !burnedTokenIds.has(id)),
    burnedTokenIds: [...burnedTokenIds],
  };
}

export function hasEthereumConfirmedInventory(scope: string, operationId: string, now = Date.now()): boolean {
  if (typeof window === 'undefined') return false;
  const record = parse(readRecoveryValue(storageKey(scope, operationId)));
  return Boolean(record && record.submittedAt <= now && record.submittedAt + recoveryLifetime > now);
}

export function rememberEthereumConfirmedInventory(
  scope: string,
  operationId: string,
  confirmedTokenIds: readonly string[],
  burnedTokenIds: readonly string[],
  submittedAt: number,
): void {
  if (typeof window === 'undefined' || !operationId || !Number.isSafeInteger(submittedAt) || submittedAt < 0) return;
  const key = storageKey(scope, operationId);
  const previous = parse(readRecoveryValue(key));
  const originalSubmission = Math.min(submittedAt, previous?.submittedAt ?? submittedAt);
  const now = Date.now();
  if (originalSubmission > now || originalSubmission + recoveryLifetime <= now) { saveRecoveryValue(key, null); return; }
  const normalized = (ids: readonly string[]) => [...new Set(ids.filter(id => normalizeEthereumTokenId(id) === id))];
  saveRecoveryValue(key, {
    submittedAt: originalSubmission,
    tokenIds: normalized([...previous?.tokenIds ?? [], ...confirmedTokenIds]),
    burnedTokenIds: normalized([...previous?.burnedTokenIds ?? [], ...burnedTokenIds]),
  });
}
