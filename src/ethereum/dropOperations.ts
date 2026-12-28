import { decodeReturn, encodeCall } from '../../shared/ethereum/abi';
import { ETHEREUM_FUNCTIONS, type EthereumContainerKind } from '../../shared/ethereum/protocol';
import { migrateEthereumRevealJob, readEthereumTransaction, writeEthereumStorage, type EthereumSubmission } from './state';

import {
  flushRecoveryUpdates, queueRecoveryUpdate, readRecoveryValue, recoveryLifetime, recoveryRecords, saveRecoveryValue, wasRecoveryValueReplaced,
} from './recoveryStorage';

export const ETHEREUM_DROP_OPERATION_TTL = recoveryLifetime;
export type EthereumDropOperation = Omit<EthereumSubmission, 'action'> & {
  id: string;
  action: 'mint' | 'relic-claim' | 'unbox';
  kind: EthereumContainerKind;
  quantity: number;
  sourceTokenIds: string[];
  discountedQuantity: number;
  relicId?: number;
  hash?: string;
};

export function definiteEthereumSubmissionRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  if ([4001, 4100, 4200, -32600, -32601, -32602].includes(Number(error.code))) return true;
  return [-32000, -32003].includes(Number(error.code)) && 'message' in error && typeof error.message === 'string' &&
    /insufficient funds|intrinsic gas too low|exceeds block gas limit|invalid sender|invalid transaction/i.test(error.message);
}

const scopePrefix = (scope: string) => `drop-operation:v1:${scope}:`;
const eventName = 'ethereum111k-drop-operations';
const requests = new WeakMap<Window, Map<string, string>>();
const unverified = new WeakMap<Window, Map<string, EthereumDropOperation>>();
const storageKey = (scope: string, id: string) => `${scopePrefix(scope)}${id}`;

function valid(value: unknown, scope: string): value is EthereumDropOperation {
  if (!value || typeof value !== 'object') return false;
  const row = value as EthereumDropOperation;
  return row.scope === scope && typeof row.id === 'string' && /^[a-zA-Z0-9-]+$/.test(row.id) &&
    ['mint', 'relic-claim', 'unbox'].includes(row.action) && ['crate', 'warehouse', 'relic'].includes(row.kind) &&
    Number.isSafeInteger(row.submittedAt) && row.submittedAt >= 0 && Number.isInteger(row.quantity) && row.quantity > 0 && row.quantity <= 15 &&
    Number.isInteger(row.discountedQuantity) && row.discountedQuantity >= 0 && row.discountedQuantity <= row.quantity &&
    Array.isArray(row.sourceTokenIds) && row.sourceTokenIds.every(id => typeof id === 'string' && /^\d+$/.test(id)) &&
    (row.hash === undefined || /^0x[0-9a-f]{64}$/.test(row.hash)) &&
    (row.nonce === undefined || /^0x[0-9a-f]+$/.test(row.nonce)) &&
    (row.transactionSender === undefined || /^0x[0-9a-f]{40}$/.test(row.transactionSender)) &&
    (row.relicId === undefined || Number.isInteger(row.relicId) && row.relicId >= 1 && row.relicId <= 18) &&
    Boolean(row.intent && /^0x[0-9a-f]{40}$/i.test(row.intent.to) && /^0x(?:[0-9a-f]{2})*$/i.test(row.intent.data) && /^0x[0-9a-f]+$/i.test(row.intent.value));
}

export function readEthereumDropOperations(scope: string, now = Date.now(), includeExpired = false, onReadError?: () => void): EthereumDropOperation[] {
  if (typeof window === 'undefined') return [];
  const result: EthereumDropOperation[] = [];
  let incomplete = false;
  const records = recoveryRecords(scopePrefix(scope), () => { incomplete = true; });
  if (incomplete) onReadError?.();
  for (const [key, operation] of unverified.get(window) ?? []) {
    if (operation.submittedAt + ETHEREUM_DROP_OPERATION_TTL <= now) unverified.get(window)?.delete(key);
    else if (operation.scope === scope) {
      if (!incomplete && records.has(key)) unverified.get(window)?.delete(key);
      else if (!records.get(key)) records.set(key, { ...operation, hash: undefined });
    }
  }
  for (const [key, value] of records) {
    if (valid(value, scope) && storageKey(scope, value.id) === key &&
      (includeExpired || value.submittedAt + ETHEREUM_DROP_OPERATION_TTL > now)) result.push(value);
  }
  return result.sort((a, b) => a.submittedAt - b.submittedAt || a.id.localeCompare(b.id));
}

export function hasStoredEthereumDropOperation({ scope, id, hash }: EthereumDropOperation): boolean {
  let failed = false;
  const stored = readRecoveryValue(storageKey(scope, id), () => { failed = true; });
  return !failed && valid(stored, scope) && stored.id === id && stored.hash === hash &&
    stored.submittedAt + ETHEREUM_DROP_OPERATION_TTL > Date.now();
}

function operationNotifier(scope: string) {
  const browser = window;
  return () => browser.dispatchEvent(new browser.CustomEvent(eventName, { detail: scope }));
}

export function wasEthereumDropOperationReplaced({ scope, id, hash }: EthereumDropOperation): boolean {
  return !!hash && wasRecoveryValueReplaced(storageKey(scope, id), hash);
}

export function createTransactionObservations(scope: string) {
  const notify = operationNotifier(scope);
  const record = (observed: EthereumDropOperation) => {
    if (observed.scope !== scope || !observed.hash || !observed.transactionSender || !observed.nonce) return;
    queueRecoveryUpdate(storageKey(scope, observed.id), current => {
      if (!valid(current, scope) || current.transactionSender || current.id !== observed.id || current.hash !== observed.hash ||
        current.submittedAt !== observed.submittedAt || current.submittedAt + ETHEREUM_DROP_OPERATION_TTL <= Date.now() ||
        current.intent?.to !== observed.intent?.to || current.intent?.data !== observed.intent?.data ||
        current.intent?.value !== observed.intent?.value) return;
      const { transactionSender, nonce, transactionCallHash } = observed;
      return { ...current, transactionSender, nonce, transactionCallHash };
    }, notify);
  };
  return { record, flush: () => flushRecoveryUpdates() };
}

export function writeEthereumDropOperation(scope: string, id: string, value: EthereumDropOperation | null,
  replaced?: { hash: string; submittedAt: number }): void {
  const notify = operationNotifier(scope);
  saveRecoveryValue(storageKey(scope, id), value, notify, replaced);
  notify();
}

export function subscribeEthereumDropOperations(scope: string, listener: () => void): () => void {
  const changed = (event: Event) => { if ((event as CustomEvent<string>).detail === scope) listener(); };
  const storage = (event: StorageEvent) => { if (event.key === null || event.key.startsWith(`ethereum111k:${scopePrefix(scope)}`)) listener(); };
  window.addEventListener(eventName, changed);
  window.addEventListener('storage', storage);
  return () => { window.removeEventListener(eventName, changed); window.removeEventListener('storage', storage); };
}

export function readEthereumDropBusy(scope: string): string | null {
  return requests.get(window)?.get(scope) ?? null;
}

export async function runEthereumDropRequest<T>(scope: string, label: string, action: () => Promise<T>): Promise<T> {
  if (readEthereumDropBusy(scope)) throw new Error('A request is already open. Check your wallet.');
  const browserWindow = window;
  let active = requests.get(browserWindow);
  if (!active) requests.set(browserWindow, active = new Map());
  active.set(scope, label);
  const notify = () => browserWindow.dispatchEvent(new browserWindow.CustomEvent(eventName, { detail: scope }));
  notify();
  try {
    if (typeof navigator.locks?.request === 'function') {
      return await navigator.locks.request(`ethereum111k-drop-submission:${scope}`, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('A request is already open. Check your wallet.');
        return action();
      });
    }
    return await action();
  } finally {
    active.delete(scope);
    notify();
  }
}

export function migrateEthereumDropOperation(scope: string, onReadError?: () => void): void {
  let failed = false;
  const transaction = readEthereumTransaction(scope, () => { failed = true; });
  if (!transaction) { if (failed) onReadError?.(); return; }
  const { hash: savedHash, awaitingHash, ...legacy } = transaction;
  if (!['mint', 'relic-claim', 'unbox'].includes(legacy.action) || !legacy.intent) return;
  const methods = [
    [ETHEREUM_FUNCTIONS.mintCrates, 'mint', 'crate', ['uint256']],
    [ETHEREUM_FUNCTIONS.mintCratesDiscounted, 'mint', 'crate', ['uint256', 'bytes32[]']],
    [ETHEREUM_FUNCTIONS.mintWarehouses, 'mint', 'warehouse', ['uint256']],
    [ETHEREUM_FUNCTIONS.claimRelic, 'relic-claim', 'relic', ['uint256']],
    [ETHEREUM_FUNCTIONS.unboxCrate, 'unbox', 'crate', ['uint256']],
    [ETHEREUM_FUNCTIONS.unboxCrates, 'unbox', 'crate', ['uint256[]']],
    [ETHEREUM_FUNCTIONS.unboxWarehouse, 'unbox', 'warehouse', ['uint256']],
    [ETHEREUM_FUNCTIONS.unboxRelic, 'unbox', 'relic', ['uint256']],
  ] as const;
  const method = methods.find(([signature, action]) => action === legacy.action && legacy.intent!.data.slice(0, 10) === encodeCall(signature, [], []));
  if (!method) return;
  try {
    const [argument] = decodeReturn([...method[3]], `0x${legacy.intent.data.slice(10)}`);
    const sourceTokenIds = method[1] === 'unbox' ? (Array.isArray(argument) ? argument : [argument]).map(String) : [];
    const hash = awaitingHash ? undefined : savedHash;
    const id = `legacy-${hash?.slice(2) ?? legacy.submittedAt}`;
    const operation: EthereumDropOperation = { ...legacy, id, action: method[1], kind: method[2], hash,
      quantity: method[1] === 'mint' ? Number(argument) : sourceTokenIds.length || 1, sourceTokenIds,
      discountedQuantity: method[0] === ETHEREUM_FUNCTIONS.mintCratesDiscounted ? Number(argument) : 0,
      ...(method[1] === 'relic-claim' ? { relicId: Number(argument) } : {}),
      ...(!hash || !legacy.transactionSender ? { nonce: undefined } : {}),
    };
    if (valid(operation, scope) && operation.submittedAt + ETHEREUM_DROP_OPERATION_TTL > Date.now()) {
      const retryReveal = hash && operation.action === 'unbox' && operation.kind === 'crate' &&
        !migrateEthereumRevealJob(scope, hash, operation);
      const key = storageKey(scope, id);
      const records = recoveryRecords(key, () => { failed = true; });
      if (failed) {
        let cached = unverified.get(window);
        if (!cached) unverified.set(window, cached = new Map());
        cached.set(key, operation);
        onReadError?.();
        return;
      }
      const existing = records.get(key);
      // A retired record still has a key. Retrying reveal metadata must not revive it.
      if (!records.has(key) || hash && valid(existing, scope) && !existing.hash) writeEthereumDropOperation(scope, id, operation);
      if (retryReveal) { onReadError?.(); return; }
    }
    writeEthereumStorage(`${scope}:pending`, null);
  } catch {}
}
