import type { QueryClient } from '@tanstack/react-query';
import type { EthereumInventoryItem, EthereumInventoryResponse, EthereumTransactionConfirmResponse } from '../../shared/ethereum/api';
import type { Ethereum111kConfig } from '../../shared/ethereum/config';
import { ETHEREUM_MAX_EXPECTED_IDS } from '../../shared/ethereum/protocol';
import { abortScope } from '../lib/abortScope';
import { ethereumApi, EthereumApiError } from './api';
import { retainEthereumMetadata } from './catalogRevision';
import { hasEthereumConfirmedInventory, readEthereumConfirmedInventory, rememberEthereumConfirmedInventory } from './confirmedInventory';
import {
  ETHEREUM_DROP_OPERATION_TTL, hasStoredEthereumDropOperation, migrateEthereumDropOperation, readEthereumDropOperations,
  createTransactionObservations, subscribeEthereumDropOperations, wasEthereumDropOperationReplaced,
  writeEthereumDropOperation, type EthereumDropOperation,
} from './dropOperations';
import { readEthereumSubmittedTransaction, ethereumSubmittedNonceConsumed } from './recovery';
import { watchRecovery } from './watchRecovery';
import { ethereumInventoryQueryKey, readEthereumExpected, writeEthereumExpected, forgetEthereumRevealJob, isEthereumCrateUnpack, rememberEthereumRevealJob, type EthereumRevealJob } from './state';
import type { EthereumWallet } from './useEthereumWallet';
import { abortableEthereumOperation, ethereumAddress, ethereumChainId, ethereumOperation } from './wallet';

type ReconciliationContext = {
  client: QueryClient;
  scope: string;
  owner: string;
  config: Ethereum111kConfig;
  currentWallet: () => EthereumWallet | null;
  isCurrent: () => boolean;
  isTrackingReveal: (hash: string) => boolean;
  publishOperations: (operations: EthereumDropOperation[]) => void;
  publishUnpack: (hash: string, items: EthereumInventoryItem[]) => void;
  publishUnpackError: (hash: string, message: string) => void;
  setError: (message: string) => void;
  refresh: () => void;
};

function mergeStored(records: Map<string, EthereumDropOperation>, stored: EthereumDropOperation[]) {
  for (const operation of stored) {
    const local = records.get(operation.id);
    if (!operation.hash && local?.hash && local.submittedAt === operation.submittedAt) continue;
    records.set(operation.id, operation);
  }
}

export function createEthereumOperationReconciliation() {
  const initiated = new Set<string>();
  const localKey = (scope: string, id: string) => `${scope}:${id}`;
  const localOperations = new Map<string, { operation: EthereumDropOperation; unpack?: 'confirmed' | 'revealed' }>();
  const retiring = new Set<string>();
  let watcher: {
    scope: string;
    reconcile: (operation: EthereumDropOperation, result: EthereumTransactionConfirmResponse) => Promise<void>;
    refresh: () => void;
  } | null = null;

  const rememberLocal = (operation: EthereumDropOperation) => {
    const key = localKey(operation.scope, operation.id);
    const local = localOperations.get(key);
    if (local && local.operation.hash === operation.hash) local.operation = operation;
    else localOperations.set(key, { operation });
  };
  const retireOperation = (operation: EthereumDropOperation, replaced = false) => {
    const key = localKey(operation.scope, operation.id);
    retiring.add(key);
    try {
      writeEthereumDropOperation(operation.scope, operation.id, null, replaced && operation.hash
        ? { hash: operation.hash, submittedAt: operation.submittedAt } : undefined);
    } finally { retiring.delete(key); }
  };
  const confirmUnpack = (key: string) => {
    const local = localOperations.get(key);
    if (!local) return;
    if (local.unpack === 'revealed') localOperations.delete(key);
    else local.unpack = 'confirmed';
  };
  const readPending = (scope: string) => {
    const now = Date.now();
    const stored = readEthereumDropOperations(scope, now);
    const pending = new Map<string, EthereumDropOperation>();
    for (const { operation, unpack } of localOperations.values()) {
      if (operation.scope === scope && unpack !== 'confirmed' && operation.submittedAt + ETHEREUM_DROP_OPERATION_TTL > now &&
        !wasEthereumDropOperationReplaced(operation)) {
        pending.set(operation.id, operation);
      }
    }
    mergeStored(pending, stored);
    return [...pending.values()];
  };
  function* localReveals(scope: string, hash: string) {
    for (const [key, local] of localOperations) {
      const { operation } = local;
      if (operation.scope === scope && operation.hash === hash && isEthereumCrateUnpack(operation)) yield [key, local] as const;
    }
  }
  const settleReveal = (scope: string, hash: string, outcome: 'revealed' | 'failed') => {
    let removed = false;
    for (const [key, local] of localReveals(scope, hash)) {
      if (outcome === 'failed' || local.unpack === 'confirmed') {
        localOperations.delete(key);
        removed = true;
      } else local.unpack = 'revealed';
    }
    if (removed && watcher?.scope === scope) watcher.refresh();
  };
  const revealCompleted = (scope: string, hash: string) => settleReveal(scope, hash, 'revealed');
  const revealFailed = (scope: string, hash: string, client: QueryClient) => {
    for (const operation of readEthereumDropOperations(scope)) {
      if (operation.action !== 'unbox' || operation.hash !== hash) continue;
      localOperations.delete(localKey(scope, operation.id));
      retireOperation(operation);
    }
    settleReveal(scope, hash, 'failed');
    void client.invalidateQueries({ queryKey: ethereumInventoryQueryKey(scope) });
  };
  const retainReveal = (scope: string | null, job: EthereumRevealJob) => {
    if (!scope) return false;
    for (const [, { operation, unpack }] of localReveals(scope, job.transactionHash)) {
      if (unpack !== 'revealed' && operation.submittedAt + ETHEREUM_DROP_OPERATION_TTL > Date.now()) return true;
    }
    return false;
  };
  const reserve = (operation: EthereumDropOperation) => {
    initiated.add(localKey(operation.scope, operation.id));
    writeEthereumDropOperation(operation.scope, operation.id, operation);
  };
  const submitted = (operation: EthereumDropOperation & { hash: string }) => {
    rememberLocal(operation);
    writeEthereumDropOperation(operation.scope, operation.id, operation);
    if (isEthereumCrateUnpack(operation)) rememberEthereumRevealJob(operation.scope, operation.hash, operation.submittedAt, operation);
  };

  const watch = ({ client, scope, owner, config, currentWallet, isCurrent, isTrackingReveal, publishOperations,
    publishUnpack, publishUnpackError, setError, refresh }: ReconciliationContext) => {
    const controller = new AbortController();
    let running = false;
    let sweeping = false;
    const { record: recordObservation, flush: flushObservations } = createTransactionObservations(scope);
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') flushObservations();
    };
    const exists = (operation: EthereumDropOperation, includeConfirmed = false): operation is EthereumDropOperation & { hash: string } => {
      if (controller.signal.aborted || operation.scope !== scope || !operation.hash ||
        operation.submittedAt + ETHEREUM_DROP_OPERATION_TTL <= Date.now()) return false;
      const local = localOperations.get(localKey(scope, operation.id));
      if (local) return local.operation.hash === operation.hash && (includeConfirmed || local.unpack !== 'confirmed');
      return hasStoredEthereumDropOperation(operation);
    };
    const remove = (operation: EthereumDropOperation, reason: 'expired' | 'failed' | 'replaced' | 'peer', message?: string) => {
      const key = localKey(scope, operation.id);
      const confirmed = localOperations.get(key)?.unpack === 'confirmed';
      localOperations.delete(key);
      if (reason !== 'peer') retireOperation(operation, reason === 'replaced');
      if (operation.hash && operation.action === 'unbox' && localReveals(scope, operation.hash).next().done) {
        forgetEthereumRevealJob(scope, operation.hash);
      }
      if (!message && operation.action === 'unbox' && operation.hash && isCurrent()) {
        publishUnpackError(operation.hash, confirmed ? 'Opening confirmed. Check your inventory for artwork updates.'
          : 'Couldn’t confirm this opening. Check your inventory or wallet.');
      }
      if (message && isCurrent()) {
        if (operation.action === 'unbox' && operation.hash) publishUnpackError(operation.hash, message);
        if (operation.action !== 'unbox' && initiated.has(key)) setError(message);
      }
      if (reason !== 'peer') refresh();
    };
    const reconcile = async (operation: EthereumDropOperation, result: EthereumTransactionConfirmResponse) => {
      if (!exists(operation)) return;
      await client.cancelQueries({ queryKey: ethereumInventoryQueryKey(scope) });
      if (!exists(operation)) return;
      rememberEthereumConfirmedInventory(scope, operation.id, result.items.map(item => item.tokenId), result.burnedTokenIds, operation.submittedAt);
      const burned = new Set(readEthereumConfirmedInventory(scope).burnedTokenIds);
      const accepted = result.items.filter(item => !burned.has(item.tokenId));
      const added = new Set(accepted.map(item => item.tokenId));
      writeEthereumExpected(scope, [...new Set([...readEthereumExpected(scope).filter(id => !burned.has(id)), ...added])].slice(-ETHEREUM_MAX_EXPECTED_IDS));
      client.setQueryData<EthereumInventoryResponse>(ethereumInventoryQueryKey(scope, config), previous => ({ nextCursor: null,
        ...(config.catalogRevision !== undefined || previous?.catalogRevision !== undefined
          ? { catalogRevision: Math.max(config.catalogRevision ?? 0, previous?.catalogRevision ?? 0) } : {}),
        ...(config.deploymentId !== undefined && { deploymentId: config.deploymentId }),
        observedBlock: previous?.observedBlock ?? 0, items: [...accepted.map(item => retainEthereumMetadata(previous?.items.find(value => value.id === item.id), item)), ...(previous?.items ?? []).filter(item => !burned.has(item.tokenId) && !added.has(item.tokenId))] }));
      const hash = operation.hash;
      const key = localKey(scope, operation.id);
      if (isEthereumCrateUnpack(operation)) confirmUnpack(key);
      else {
        localOperations.delete(key);
        if (operation.action === 'unbox') publishUnpack(hash, result.items);
      }
      retireOperation(operation);
      refresh();
    };
    const check = async (operation: EthereumDropOperation) => {
      if (!exists(operation, true)) return;
      if (isEthereumCrateUnpack(operation)) {
        const unpack = localOperations.get(localKey(scope, operation.id))?.unpack;
        if (unpack !== 'revealed' && !isTrackingReveal(operation.hash)) {
          const mode = operation.id.startsWith('legacy-') ? 'restore' : 'start';
          if (rememberEthereumRevealJob(scope, operation.hash, operation.submittedAt, operation, mode) === 'closed') revealCompleted(scope, operation.hash);
        }
        if (unpack === 'confirmed') return;
      }
      const { signal, dispose } = abortScope([controller.signal], 10_000);
      try {
        const result = await abortableEthereumOperation(ethereumApi.confirm(operation.hash, config, owner, signal, operation), signal);
        if (!exists(operation)) return;
        if (result.status === 'confirmed' && result.confirmations >= 1) { await reconcile(operation, result); return; }
        if (wasEthereumDropOperationReplaced(operation)) { remove(operation, 'peer'); return; }
        const wallet = currentWallet();
        if (!wallet?.provider || ethereumAddress(wallet.address) !== owner) return;
        const background = ethereumOperation(() => currentWallet() ?? { address: null, provider: null }, config);
        const cancellation = abortScope([signal, background.signal]);
        const provider = { ...wallet.provider, request: (request: Parameters<NonNullable<EthereumWallet['provider']>['request']>[0]) => abortableEthereumOperation(wallet.provider!.request(request), cancellation.signal) };
        try {
          if (ethereumChainId(await provider.request({ method: 'eth_chainId' })) !== config.chainId || !exists(operation)) return;
          background.assertCurrent();
          let observed = operation;
          if (!operation.transactionSender && operation.intent) {
            const actual = await readEthereumSubmittedTransaction(provider, operation.hash, config.chainId, owner, operation.intent);
            background.assertCurrent();
            if (!exists(operation)) return;
            if (actual) {
              observed = { ...operation, ...actual };
              rememberLocal(observed);
              recordObservation(observed);
              if (document.visibilityState === 'hidden') {
                queueMicrotask(flushWhenHidden);
                return;
              }
            }
          }
          const consumed = await ethereumSubmittedNonceConsumed(provider, observed, config.chainId);
          background.assertCurrent();
          if (consumed && ethereumChainId(await provider.request({ method: 'eth_chainId' })) === config.chainId && exists(operation)) remove(operation, 'replaced');
        } finally { cancellation.dispose(); background.dispose(); }
      } catch (cause) {
        if (!exists(operation)) return;
        if (cause instanceof EthereumApiError && (cause.code === 'transaction-reverted' || cause.code === 'operation-failed')) {
          remove(operation, 'failed', cause.code === 'transaction-reverted' ? 'The transaction reverted. You can try again.' : cause.message);
        } else if (wasEthereumDropOperationReplaced(operation)) remove(operation, 'peer');
      } finally { dispose(); }
    };
    const tick = async (stored: EthereumDropOperation[]) => {
      if (controller.signal.aborted || sweeping) return;
      const records = new Map<string, EthereumDropOperation>();
      for (const { operation } of localOperations.values()) {
        if (operation.scope === scope) records.set(operation.id, operation);
      }
      mergeStored(records, stored);
      const pending: EthereumDropOperation[] = [];
      sweeping = true;
      try {
        for (const operation of records.values()) {
          if (operation.submittedAt + ETHEREUM_DROP_OPERATION_TTL <= Date.now()) remove(operation, 'expired');
          else {
            if (operation.hash) rememberLocal(operation);
            pending.push(operation);
          }
        }
      } finally { sweeping = false; }
      if (running || !pending.length) return;
      running = true;
      try {
        for (let offset = 0; offset < pending.length && !controller.signal.aborted; offset += 4) {
          if (document.visibilityState === 'hidden') break;
          await Promise.allSettled(pending.slice(offset, offset + 4).map(check));
        }
      } finally {
        flushObservations();
        running = false;
      }
    };
    let observed = new Set<string>();
    let migrated = false;
    const polling = watchRecovery(scope, subscribeEthereumDropOperations, keepPolling => {
      if (!migrated) {
        migrated = true;
        migrateEthereumDropOperation(scope, () => { migrated = false; keepPolling(); });
      }
      const stored = readEthereumDropOperations(scope, Date.now(), true, keepPolling);
      publishOperations(stored);
      if (!config.enabled) return;
      const next = new Set(stored.map(operation => operation.id));
      let externallyRetired = false;
      for (const id of observed) {
        const key = localKey(scope, id);
        if (!next.has(id) && !retiring.has(key)) {
          externallyRetired = true;
          const operation = localOperations.get(key)?.operation;
          if (operation?.hash && hasEthereumConfirmedInventory(scope, id)) {
            if (operation.action !== 'unbox') localOperations.delete(key);
            else if (isEthereumCrateUnpack(operation)) confirmUnpack(key);
          }
        }
      }
      observed = next;
      if (externallyRetired) void client.cancelQueries({ queryKey: ethereumInventoryQueryKey(scope) }).then(() => {
        if (!controller.signal.aborted && isCurrent()) refresh();
      });
      if (observed.size || [...localOperations.values()].some(({ operation }) => operation.scope === scope)) keepPolling();
      void tick(stored);
    });
    document.addEventListener('visibilitychange', flushWhenHidden);
    window.addEventListener('pagehide', flushObservations);
    if (config.enabled) watcher = { scope, reconcile, refresh: polling.refresh };
    return () => {
      controller.abort(); polling.stop();
      document.removeEventListener('visibilitychange', flushWhenHidden);
      window.removeEventListener('pagehide', flushObservations);
      flushObservations();
      if (watcher?.reconcile === reconcile) watcher = null;
    };
  };
  const reconcile = async (operation: EthereumDropOperation, result: EthereumTransactionConfirmResponse) => {
    await watcher?.reconcile(operation, result);
  };
  return { reserve, submitted, reject: retireOperation, readPending, revealCompleted, revealFailed, retainReveal, reconcile, watch };
}
