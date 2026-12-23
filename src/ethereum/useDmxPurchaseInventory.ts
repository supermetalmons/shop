import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DmxDiscountQuote } from '../../shared/ethereum/dmxDiscounts';
import type { DmxSaleChainId, DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { ethereumHexQuantity } from '../../shared/ethereum/protocol';
import { subscribeBrowserRefreshEvents } from '../lib/browserRefreshEvents';
import type { DmxSaleRuntimeProps } from './dmxSalePresentation';
import v2 from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {
  dmxControllerScope, dmxInventoryKey, dmxPurchaseKey, dmxPurchaseReceipt, dmxPurchases, dmxReceiptsKey, dmxSaleConfigKey,
  dmxReceiptConflictsWithQuote, dmxTrackingLifetime, fetchDmxInventory, persistDmxReceipt, readDmxOwned, readDmxPurchase,
  reconcileDmxOwnership, type DmxPurchase,
} from './dmxSale';
import { readBlock, validDmxNonce } from './dmxSubmissionAnchor';
import { subscribeEthereumStorage, withDmxJournalLock, writeEthereumStorage } from './state';
import type { EthereumWallet } from './useEthereumWallet';
import { ethereumAddress } from './wallet';

type ReceiptCheck = 'recovery' | 'scheduled';
type ProvisionalRevert = { snapshot: string; status: 'verified' | 'superseded' };
type PurchaseFeedback = Pick<DmxSaleRuntimeProps, 'purchaseNotices' | 'suspended'> & {
  vending: boolean;
  updateMint: (scope: string, key: string, purchase: DmxPurchase | undefined, failed: boolean) => void;
};
const unverifiedMint = 'Couldn’t verify your previous mint. Please try again.';

export function useDmxPurchaseInventory(chainId: DmxSaleChainId, config: DmxSaleConfig | undefined,
  wallet: EthereumWallet, mintHash: string | undefined, feedback: PurchaseFeedback) {
  const owner = ethereumAddress(wallet.address);
  const scope = owner && config?.controllerAddress ? `${dmxControllerScope(config)}:${owner}` : null;
  const legacy = config?.v3 && config.chainId === 1 && config.collectionAddress === v2.collection && config.controllerAddress !== v2.controller
    ? {...config, controllerAddress: v2.controller, v3: undefined, saleOpen: false} : undefined;
  const legacyScope = owner && legacy ? `${dmxControllerScope(legacy)}:${owner}` : null;
  const refreshReceipts = useDmxReceipts(chainId, config, wallet, owner, scope, scope, feedback, mintHash);
  useDmxReceipts(chainId, legacy, wallet, owner, legacyScope, scope, feedback);
  const inventoryKey = useMemo(() => dmxInventoryKey(scope), [scope]);
  const reconciled = useRef<{scope: string; receipts: Map<string, string | undefined>} | null>(null);

  const owned = useQuery({
    queryKey: inventoryKey,
    enabled: Boolean(scope && owner),
    initialData: () => scope ? readDmxOwned(scope)?.ids : undefined,
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal }) => {
      const checked = reconciled.current?.scope === scope ? reconciled.current.receipts : undefined;
      const legacyOwned = legacyScope && !checked ? readDmxOwned(legacyScope) : undefined;
      const history = () => [...dmxPurchases(scope!), ...(legacyScope ? dmxPurchases(legacyScope) : [])];
      const expectedIds = (owned: ReturnType<typeof readDmxOwned>, purchases: ReturnType<typeof dmxPurchases>) => {
        const receipts = !owned || !checked ? purchases : purchases.filter(p =>
          !p.settled || p.blockNumber === undefined || p.blockNumber > owned.observedBlock || checked.get(dmxPurchaseKey(p)) !== p.blockHash);
        const cached = [owned, legacyOwned].flatMap(snapshot => [...(snapshot?.ids ?? []), ...(snapshot?.receiptCheck?.ids ?? [])]);
        return [...new Set([...cached, ...receipts.flatMap(p => p.cardIds)])];
      };
      let previous = readDmxOwned(scope!);
      let expected = expectedIds(previous, history());
      for (let pass = 0; ; pass++) {
        const snapshot = await fetchDmxInventory(owner!, expected, signal, chainId);
        const covered = new Set([...expected, ...snapshot.ids]);
        const ids = await withDmxJournalLock(scope!, () => {
          const latest = readDmxOwned(scope!);
          const changed = JSON.stringify(latest) !== JSON.stringify(previous);
          if ((changed && !latest) || (latest && (latest.observedBlock > snapshot.observedBlock ||
            changed && latest.observedBlock === snapshot.observedBlock))) return latest?.ids ?? [];
          const purchases = history();
          const needed = expectedIds(latest, purchases);
          if (needed.some(id => !covered.has(id))) {
            if (pass > 0) return latest?.ids ?? [];
            previous = latest;
            expected = [...new Set([...needed, ...snapshot.ids])];
            return null;
          }
          const result = reconcileDmxOwnership(snapshot, purchases, latest);
          reconciled.current = {scope: scope!, receipts: new Map(purchases.map(p => [dmxPurchaseKey(p), p.blockHash]))};
          if (latest?.receiptCheck && snapshot.observedBlock < latest.receiptCheck.block) result.receiptCheck = latest.receiptCheck;
          writeEthereumStorage(`${scope}:owned`, result);
          return result.ids;
        }, {signal, allowUnlocked: true});
        if (ids !== null) return ids;
        signal.throwIfAborted();
      }
    },
    refetchInterval: 30_000, retry: 1,
  });
  return { scope, owner, owned, legacy, legacyScope, refreshReceipts };
}

function usePurchaseUpdates(scope: string | null, { purchaseNotices: notices, suspended, vending, updateMint }: PurchaseFeedback,
  mintHash?: string) {
  const onRevert = useRef<((scope: string, key: string, revert: ProvisionalRevert) => void) | null>(null);
  const visibleScope = useRef<string | null>(null);
  const byScope = notices?.byScope;
  const show = vending ? null : notices?.show;
  useLayoutEffect(() => {
    if (!scope || (!byScope && !mintHash)) return;
    visibleScope.current = suspended || vending ? null : scope;
    let watched = byScope?.get(scope);
    if (!watched) {
      watched = new Map();
      byScope?.set(scope, watched);
    }
    const foreground = () => document.visibilityState === 'visible' && document.hasFocus();
    const canNotify = () => visibleScope.current === scope && foreground();
    const prefix = `${scope}:purchase:`;
    const observe = (key: string, revert?: ProvisionalRevert) => {
      const row = readDmxPurchase(scope, key);
      if (revert && revert.snapshot !== JSON.stringify(row)) return;
      const failed = Boolean(row?.failed && (row.settled || revert?.status === 'verified' && !suspended && foreground()));
      if (key === mintHash) updateMint(scope, key, row, failed);
      if (!byScope) return;
      if (!row || (row.settled && !row.failed)) { watched.delete(key); return; }
      const identity = row.manualPaymentFor ?? row.requestId ?? '';
      const entry = watched.get(key);
      if (entry?.identity !== identity) {
        if (row.failed) watched.delete(key);
        else watched.set(key, { identity, notified: false });
        return;
      }
      if (entry.notified) return;
      if (revert?.status === 'superseded') {
        // Replacing the entry invalidates a queued notice even while the journal still contains the revert.
        watched.set(key, {identity, notified: false});
        return;
      }
      if (!failed || !canNotify() || !show) return;
      const snapshot = revert?.snapshot ?? JSON.stringify(row);
      show('The purchase did not deliver any cards.', () => { entry.notified = true; }, {
        afterInterval: row.settled,
        isCurrent: () => canNotify() && watched.get(key) === entry && JSON.stringify(readDmxPurchase(scope, key)) === snapshot,
      });
    };
    const refresh = () => {
      const keys = new Set([...watched.keys(), ...dmxPurchases(scope).map(dmxPurchaseKey)]);
      if (mintHash) keys.add(mintHash);
      for (const key of keys) observe(key);
    };
    onRevert.current = (source, key, revert) => { if (source === scope) observe(key, revert); };
    const unsubscribe = subscribeEthereumStorage('', key => key ? observe(key.slice(prefix.length)) : refresh(), [prefix]);
    const stopRefresh = subscribeBrowserRefreshEvents(refresh);
    refresh();
    return () => {
      visibleScope.current = null;
      onRevert.current = null;
      unsubscribe();
      stopRefresh();
    };
  }, [scope, byScope, show, suspended, vending, mintHash, updateMint]);
  return onRevert;
}

function useDmxReceipts(chainId: DmxSaleChainId, config: DmxSaleConfig | undefined, wallet: EthereumWallet,
  owner: string | null, scope: string | null, activeScope: string | null, feedback: PurchaseFeedback, mintHash?: string) {
  const client = useQueryClient();
  const inventoryKey = useMemo(() => dmxInventoryKey(activeScope), [activeScope]);
  const receiptKey = useMemo(() => dmxReceiptsKey(scope), [scope]);
  const scheduledReceiptKey = useMemo(() => [...receiptKey, 'scheduled'] as const, [receiptKey]);
  const busyReceipts = useMemo(() => new Set<string>(), [scope]);
  const onRevert = usePurchaseUpdates(scope, feedback, mintHash);
  const lastRecovery = useRef<{signal: AbortSignal; verified: Map<string, string>} | null>(null);
  const writingPollResult = useRef(false);
  function receiptsToCheck(mode: ReceiptCheck, now: number) {
    return scope ? dmxPurchases(scope).filter(row => !row.settled && (mode === 'recovery' ||
      busyReceipts.has(dmxPurchaseKey(row)) || row.hash === mintHash || row.cardIds.length > 0 ||
      row.nonce || row.blockNumber !== undefined || now - row.submittedAt < dmxTrackingLifetime)) : [];
  }
  async function checkReceipts(mode: ReceiptCheck, signal: AbortSignal) {
    if (mode === 'recovery') lastRecovery.current = null;
    const scheduled = client.getQueryState(scheduledReceiptKey);
    if (mode === 'recovery' && scheduled && scheduled.fetchStatus !== 'idle') {
      await client.cancelQueries({queryKey: scheduledReceiptKey, exact: true});
    }
    if (mode === 'scheduled' && client.getQueryState(receiptKey)?.fetchStatus !== 'idle') return false;
    const busy = new Set<string>();
    const verified = new Map<string, string>();
    let lastError: unknown;
    for (const purchase of receiptsToCheck(mode, Date.now()).reverse()) {
      signal.throwIfAborted();
      const key = dmxPurchaseKey(purchase);
      const result = await dmxPurchaseReceipt(wallet.provider!, config!, owner!, purchase).catch(error => { lastError = error; });
      signal.throwIfAborted();
      if (!result) {
        if (busyReceipts.has(key)) {
          const current = readDmxPurchase(scope!, key);
          if (current && !current.settled) busy.add(key);
        }
        continue;
      }
      const changed = purchase.cardIds.join(',') !== result.cardIds.join(',');
      const nextPurchase = { ...purchase, ...result };
      const snapshot = JSON.stringify(purchase);
      const nextSnapshot = JSON.stringify(nextPurchase);
      if (nextSnapshot !== snapshot) {
        const saved = await withDmxJournalLock(scope!, () => {
          if (JSON.stringify(readDmxPurchase(scope!, key)) !== snapshot) return false;
          writingPollResult.current = true;
          try { persistDmxReceipt(scope!, purchase, nextPurchase); }
          finally { writingPollResult.current = false; }
          return true;
        }, {signal, allowUnlocked: true, onBusy: () => { busy.add(key); return false; }});
        if (!saved) {
          if (!signal.aborted && purchase.failed && !result.failed) {
            onRevert.current?.(scope!, key, {snapshot, status: 'superseded'});
          }
          continue;
        }
      }
      verified.set(key, nextSnapshot);
      if (result.failed && !result.settled && !signal.aborted) {
        onRevert.current?.(scope!, key, {snapshot: nextSnapshot, status: 'verified'});
      }
      if (!changed && result.settled === purchase.settled) continue;
      if (changed && scope === activeScope) {
        await client.cancelQueries({ queryKey: inventoryKey });
        const latest = readDmxOwned(scope!);
        if (latest) client.setQueryData(inventoryKey, latest.ids);
      }
      void client.invalidateQueries({ queryKey: inventoryKey });
      void client.invalidateQueries({ queryKey: dmxSaleConfigKey(chainId) });
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    busyReceipts.clear();
    for (const key of busy) busyReceipts.add(key);
    if (mode === 'recovery') lastRecovery.current = {signal, verified};
    if (lastError) throw lastError;
    return busy.size > 0;
  }
  const receiptsEnabled = Boolean(scope && wallet.provider && config?.controllerAddress);
  const receiptRecovery = useQuery({
    queryKey: receiptKey, enabled: receiptsEnabled, retry: 1,
    queryFn: ({signal}) => checkReceipts('recovery', signal),
  });
  useQuery({
    queryKey: scheduledReceiptKey,
    enabled: receiptsEnabled && receiptRecovery.isFetchedAfterMount && receiptRecovery.fetchStatus === 'idle',
    initialData: false, staleTime: 'static', retry: 1,
    queryFn: ({signal}) => checkReceipts('scheduled', signal),
    refetchInterval: () => {
      const now = Date.now();
      const open = receiptsToCheck('scheduled', now);
      if (open.some(row => busyReceipts.has(dmxPurchaseKey(row)))) return 1_000;
      if (!open.length) return false;
      return open.some(row => !row.cardIds.length && now - row.submittedAt < 30 * 60_000) ? 5_000 : 30_000;
    },
  });
  useEffect(() => {
    if (!scope) return;
    const prefix = `${scope}:purchase:`;
    return subscribeEthereumStorage('', (key, fromPeer) => {
      if (fromPeer) {
        void client.invalidateQueries({queryKey: receiptKey});
      } else {
        if (writingPollResult.current || !key) return;
        const row = readDmxPurchase(scope, key.slice(prefix.length));
        if (!row?.settled || !row.cardIds.length) return;
      }
      void client.invalidateQueries({queryKey: inventoryKey});
    }, [prefix]);
  }, [client, inventoryKey, receiptKey, scope]);
  return async (keys: string[], quote: DmxDiscountQuote) => {
    const block = await readBlock(wallet.provider!, ethereumHexQuantity(quote.blockNumber));
    if (block?.number !== quote.blockNumber || block.hash !== quote.blockHash) throw new Error(unverifiedMint);
    const previous = lastRecovery.current;
    await receiptRecovery.refetch();
    const recovery = lastRecovery.current;
    if (!recovery || recovery === previous) throw new Error(unverifiedMint);
    const pending: string[] = [];
    const missing: string[] = [];
    for (const key of keys) {
      const row = readDmxPurchase(scope!, key);
      if (row && dmxReceiptConflictsWithQuote(row, quote)) throw new Error(unverifiedMint);
      if (!row || row.settled) continue;
      if (recovery.verified.get(key) !== JSON.stringify(row)) throw new Error(unverifiedMint);
      pending.push(key);
      if (row.blockHash) continue;
      const tx = await wallet.provider!.request({method: 'eth_getTransactionByHash', params: [row.hash]});
      if (tx === null) missing.push(key);
      else if (!tx || typeof tx !== 'object' || !('hash' in tx) || tx.hash !== row.hash ||
        !('nonce' in tx) || row.nonce === undefined || !validDmxNonce(tx.nonce, row.nonce) ||
        'blockNumber' in tx && tx.blockNumber != null) {
        throw new Error(unverifiedMint);
      }
    }
    const check = () => {
      if (recovery.signal.aborted || recovery !== lastRecovery.current) throw new Error(unverifiedMint);
      for (const key of pending) {
        if (recovery.verified.get(key) !== JSON.stringify(readDmxPurchase(scope!, key))) throw new Error(unverifiedMint);
      }
    };
    check();
    return {missing, check};
  };
}
