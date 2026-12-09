import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DmxSaleChainId, DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import {
  dmxControllerScope, dmxInventoryKey, dmxPurchaseKey, dmxPurchaseReceipt, dmxPurchases, dmxReceiptsKey, dmxSaleConfigKey,
  dmxTrackingLifetime, fetchDmxInventory, persistDmxReceipt, readDmxOwned, readDmxPurchase,
  reconcileDmxOwnership,
} from './dmxSale';
import { subscribeEthereumStorage, withDmxJournalLock, writeEthereumStorage } from './state';
import type { EthereumWallet } from './useEthereum111k';
import { ethereumAddress } from './wallet';

type ReceiptCheck = 'recovery' | 'scheduled';

export function useDmxPurchaseInventory(chainId: DmxSaleChainId, config: DmxSaleConfig | undefined,
  wallet: EthereumWallet, mintHash: string | undefined) {
  const client = useQueryClient();
  const owner = ethereumAddress(wallet.address);
  const scope = owner && config?.controllerAddress ? `${dmxControllerScope(config)}:${owner}` : null;
  const inventoryKey = useMemo(() => dmxInventoryKey(scope), [scope]);
  const receiptKey = useMemo(() => dmxReceiptsKey(scope), [scope]);
  const scheduledReceiptKey = useMemo(() => [...receiptKey, 'scheduled'] as const, [receiptKey]);
  const busyReceipts = useMemo(() => new Set<string>(), [scope]);
  const writingPollResult = useRef(false);
  const reconciled = useRef<{scope: string; receipts: Map<string, string | undefined>} | null>(null);

  const owned = useQuery({
    queryKey: inventoryKey,
    enabled: Boolean(scope && owner),
    initialData: () => scope ? readDmxOwned(scope)?.ids : undefined,
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal }) => {
      const checked = reconciled.current?.scope === scope ? reconciled.current.receipts : undefined;
      const expectedIds = (owned: ReturnType<typeof readDmxOwned>, purchases: ReturnType<typeof dmxPurchases>) => {
        const receipts = !owned || !checked ? purchases : purchases.filter(p =>
          !p.settled || p.blockNumber === undefined || p.blockNumber > owned.observedBlock || checked.get(dmxPurchaseKey(p)) !== p.blockHash);
        return [...new Set([...(owned?.ids ?? []), ...(owned?.receiptCheck?.ids ?? []), ...receipts.flatMap(p => p.cardIds)])];
      };
      let previous = readDmxOwned(scope!);
      let expected = expectedIds(previous, dmxPurchases(scope!));
      for (let pass = 0; ; pass++) {
        const snapshot = await fetchDmxInventory(owner!, expected, signal, chainId);
        const covered = new Set([...expected, ...snapshot.ids]);
        const ids = await withDmxJournalLock(scope!, () => {
          const latest = readDmxOwned(scope!);
          const changed = JSON.stringify(latest) !== JSON.stringify(previous);
          if ((changed && !latest) || (latest && (latest.observedBlock > snapshot.observedBlock ||
            changed && latest.observedBlock === snapshot.observedBlock))) return latest?.ids ?? [];
          const purchases = dmxPurchases(scope!);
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
  function receiptsToCheck(mode: ReceiptCheck, now: number) {
    return scope ? dmxPurchases(scope).filter(row => !row.settled && (mode === 'recovery' ||
      busyReceipts.has(dmxPurchaseKey(row)) || row.hash === mintHash || row.cardIds.length > 0 ||
      row.nonce || row.blockNumber !== undefined || now - row.submittedAt < dmxTrackingLifetime)) : [];
  }
  async function checkReceipts(mode: ReceiptCheck, signal: AbortSignal) {
    const scheduled = client.getQueryState(scheduledReceiptKey);
    if (mode === 'recovery' && scheduled && scheduled.fetchStatus !== 'idle') {
      await client.cancelQueries({queryKey: scheduledReceiptKey, exact: true});
    }
    if (mode === 'scheduled' && client.getQueryState(receiptKey)?.fetchStatus !== 'idle') return false;
    const busy = new Set<string>();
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
      if (JSON.stringify(nextPurchase) === snapshot) continue;
      const saved = await withDmxJournalLock(scope!, () => {
        if (JSON.stringify(readDmxPurchase(scope!, key)) !== snapshot) return false;
        writingPollResult.current = true;
        try { persistDmxReceipt(scope!, purchase, nextPurchase); }
        finally { writingPollResult.current = false; }
        return true;
      }, {signal, allowUnlocked: true, onBusy: () => { busy.add(key); return false; }});
      if (!saved || !changed && result.settled === purchase.settled) continue;
      if (changed) {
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

  return { scope, owner, owned };
}
