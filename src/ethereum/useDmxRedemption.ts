import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EthereumSession } from '../../shared/ethereum/api';
import type { DmxRedemptionStatus } from '../../shared/ethereum/dmxRedemption';
import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { dmxStripeNetwork } from '../../shared/ethereum/dmxStripe';
import { ethereumAssetId } from '../../shared/ethereum/protocol';
import { resolveTarotConfig } from '../../shared/ethereum/tarot';
import type { ShipmentPageRequest } from '../../shared/shipmentHistory';
import { parseDeliveryOrderSummary } from '../../shared/deliveryOrderSummary';
import { ADDRESS_ENCRYPTION_PUBLIC_KEY } from '../config/addressEncryption';
import { useShipmentHistory, type ShipmentHistoryIdentity } from '../hooks/useShipmentHistory';
import { encryptAddressPayload } from '../lib/solana';
import { ethereumApi, EthereumApiError } from './api';
import { authenticateEthereumWallet } from './auth';
import { dmxControllerScope, dmxPurchaseGas } from './dmxSale';
import { checkedDmxRedemption, dmxAddressFingerprint, dmxRedemptionApi, dmxRedemptionScope, dmxRedemptionStorageKey,
  readDmxRedemptionState, validDmxRedemptionIds, writeDmxRedemptionState, type DmxRedemptionJournal } from './dmxRedemption';
import { definiteEthereumSubmissionRejection } from './dropOperations';
import { ethereumPollInterval, rememberEthereumCooldown, runEthereumRead } from './readRetry';
import { clearEthereumSession, readEthereumSession, runEthereumOperation, subscribeEthereumStorage,
  withDmxJournalLock } from './state';
import type { EthereumWallet } from './useEthereum111k';
import { ethereumAddress, ethereumOperation, ethereumWalletError } from './wallet';

type DeliveryAddress = { formatted: string; country: string; countryCode: string; email: string };
const failedShipmentMessage = 'Your shipment did not complete. Select your cards to try again.';
const statusKey = (scope: string | null, requestId?: string) => ['dmx-redemption-status', scope, requestId] as const;

export function useDmxRedemption(config: DmxSaleConfig | undefined, wallet: EthereumWallet, showToast: (message: string) => void) {
  const client = useQueryClient();
  const owner = ethereumAddress(wallet.address);
  const scope = config && owner ? dmxRedemptionScope(config, owner) : null;
  const authScope = config ? { chainId: config.chainId, dropId: dmxStripeNetwork(config.chainId).dropId } : null;
  const [authentication, setAuthentication] = useState<{ scope: string | null; session: EthereumSession | null }>();
  const session = authentication?.scope === scope ? authentication.session
    : scope && authScope && owner ? readEthereumSession(scope, authScope, owner) : null;
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const current = useRef({ scope, config, wallet, mounted: true });
  useLayoutEffect(() => {
    current.current = { scope, config, wallet, mounted: true };
    return () => { current.current.mounted = false; };
  }, [scope, config, wallet]);
  useEffect(() => { setOpen(false); setBusy(false); }, [scope]);
  const snapshot = useSyncExternalStore(useCallback(listener => scope
    ? subscribeEthereumStorage(dmxRedemptionStorageKey(scope), listener) : () => {}, [scope]),
  () => {
    try { return scope ? JSON.stringify(readDmxRedemptionState(scope)) : 'null'; }
    catch { return 'unreadable'; }
  }, () => 'null');
  const local = useMemo<{ state: ReturnType<typeof readDmxRedemptionState>; error: string | null }>(() => {
    try { return { state: scope ? readDmxRedemptionState(scope) : { active: null, burnedIds: [] }, error: null }; }
    catch (error) { return { state: { active: null, burnedIds: [] }, error: ethereumWalletError(error) }; }
  }, [scope, snapshot]);
  const journal = local.state.active;
  const usableSession = session && session.expiresAtMs > Date.now() + 10_000 ? session : null;
  const historyKey = useMemo(() => ['dmx-redemption-shipments', scope, usableSession?.expiresAtMs] as const,
    [scope, usableSession?.expiresAtMs]);
  const rejectSession = useCallback((error: unknown, capturedSession: EthereumSession) => {
    if (!(error instanceof EthereumApiError) || error.status !== 401 || !scope) return;
    clearEthereumSession(scope, capturedSession.token);
    if (current.current.scope === scope && current.current.mounted) setAuthentication(previous => {
      if (previous?.scope === scope && previous.session && previous.session.token !== capturedSession.token) return previous;
      return { scope, session: readEthereumSession(scope, capturedSession, capturedSession.address) };
    });
  }, [scope]);

  const loadPage = useCallback(async (page: ShipmentPageRequest, signal: AbortSignal) => {
    if (!usableSession) throw new Error('Sign in to view your shipments.');
    try {
      const result = await runEthereumRead({ client, queryKey: historyKey, signal },
        readSignal => ethereumApi.shipments(usableSession, readSignal, page));
      const orders = result.orders.map(order => parseDeliveryOrderSummary(order));
      if (orders.some(order => !order || order.dropId !== usableSession.dropId)) throw new Error('The shipment service returned an invalid response.');
      return { ...result, orders: orders.filter((order): order is NonNullable<typeof order> => order !== null) };
    } catch (error) { rejectSession(error, usableSession); throw error; }
  }, [client, historyKey, usableSession, rejectSession]);
  const historyPage = useQuery({
    queryKey: historyKey, enabled: Boolean(usableSession),
    queryFn: ({ signal }) => loadPage({}, signal),
    refetchInterval: query => ethereumPollInterval(query, 30_000), retry: false,
  });
  const identity = useMemo<ShipmentHistoryIdentity | null>(() => usableSession && scope
    ? { authSubject: `${scope}:${usableSession.expiresAtMs}`, sessionWallet: usableSession.address, scope: 'wallet', owner: usableSession.address }
    : null, [scope, usableSession]);
  const historyRuntime = useMemo(() => ({
    loadPage: (_identity: ShipmentHistoryIdentity, page: ShipmentPageRequest, signal: AbortSignal) => loadPage(page, signal),
  }), [loadPage]);
  const history = useShipmentHistory({ identity, initialPage: historyPage.data, revision: historyPage.dataUpdatedAt,
    namespace: config?.chainId === 1 ? 'dmx-mainnet' : 'dmx' }, historyRuntime);
  const profile = useQuery({ queryKey: ['dmx-redemption-profile', scope, usableSession?.expiresAtMs], enabled: Boolean(usableSession),
    queryFn: async ({ signal }) => {
      try { return await ethereumApi.profile(usableSession!, signal); }
      catch (error) { rejectSession(error, usableSession!); throw error; }
    }, retry: false });

  const observe = useCallback(async (capturedScope: string, status: DmxRedemptionStatus) => {
    const failed = await withDmxJournalLock(capturedScope, () => {
      const latest = readDmxRedemptionState(capturedScope);
      if (latest.active?.requestId !== status.requestId) return;
      if (status.state === 'confirmed' && status.finalized && status.orderPublished) {
        writeDmxRedemptionState(capturedScope, { active: null, burnedIds: [...new Set([...latest.burnedIds, ...status.tokenIds])] });
      } else if (status.state === 'failed' && status.finalized) {
        writeDmxRedemptionState(capturedScope, { ...latest, active: null, failedRequestId: status.requestId });
        return true;
      } else {
        writeDmxRedemptionState(capturedScope, { ...latest, active: { ...latest.active, status,
          ...(status.transactionHash ? { transactionHash: status.transactionHash, attempted: true } : {}) } });
      }
    });
    if (failed && current.current.scope === capturedScope && current.current.mounted) showToast(failedShipmentMessage);
    if (status.state === 'confirmed' || status.state === 'failed') {
      void client.invalidateQueries({ queryKey: ['dmx-sale', 'inventory'] });
      void client.invalidateQueries({ queryKey: ['dmx-redemption-shipments', capturedScope] });
    }
  }, [client, showToast]);

  const status = useQuery({
    queryKey: statusKey(scope, journal?.requestId), enabled: Boolean(scope && journal && usableSession && !busy && !local.error),
    queryFn: context => runEthereumRead(context, async signal => {
      const active = readDmxRedemptionState(scope!).active;
      if (!active || active.requestId !== journal!.requestId) return null;
      try {
        const expected = { chainId: config!.chainId, requestId: active.requestId, tokenIds: active.tokenIds };
        const result = active.transactionHash && active.prepared
          ? await dmxRedemptionApi.confirm({ chainId: config!.chainId, orderId: active.prepared.orderId, transactionHash: active.transactionHash }, expected, usableSession!, signal)
          : await dmxRedemptionApi.status(expected, usableSession!, signal);
        signal.throwIfAborted();
        await observe(scope!, result);
        return result;
      } catch (error) {
        rejectSession(error, usableSession!);
        throw error;
      }
    }),
    refetchInterval: query => query.state.error instanceof EthereumApiError && query.state.error.status === 404 &&
      journal && !journal.prepared && !journal.attempted ? false : ethereumPollInterval(query, 5_000),
    retry: false,
  });

  const authenticate = async () => {
    if (!scope || !config || !owner || !authScope) throw new Error('Connect your Ethereum wallet first.');
    const capturedScope = scope;
    const operation = ethereumOperation(() => current.current.mounted && current.current.scope === capturedScope
      ? current.current.wallet : { address: null, provider: null }, resolveTarotConfig({ testnet: config.chainId !== 1, contractAddress: config.collectionAddress }));
    try {
      const authenticated = await authenticateEthereumWallet(operation, authScope, capturedScope);
      operation.assertCurrent();
      if (current.current.scope === capturedScope && current.current.mounted) setAuthentication({ scope: capturedScope, session: authenticated });
      return authenticated;
    } finally { operation.dispose(); }
  };

  const signIn = async () => {
    if (!scope || !config || !owner || busy) return false;
    setBusy(true);
    try {
      await runEthereumOperation(`${dmxControllerScope(config)}:${owner}`, 'Sign in for shipping…', authenticate);
      return current.current.scope === scope && current.current.mounted;
    } catch (error) { if (current.current.scope === scope && current.current.mounted) showToast(ethereumWalletError(error)); return false; }
    finally { if (current.current.scope === scope && current.current.mounted) setBusy(false); }
  };

  const openShipment = async () => {
    if (local.error) { showToast(local.error); return; }
    if (await signIn()) setOpen(true);
  };

  const submit = async (tokenIds: string[], address: DeliveryAddress) => {
    if (!scope || !config || !owner || !authScope || busy) return false;
    if (local.error) throw new Error(local.error);
    if (!validDmxRedemptionIds(tokenIds)) throw new Error('Select up to 24 cards to ship.');
    const capturedScope = scope;
    const selected = [...tokenIds].sort((left, right) => Number(left) - Number(right));
    let authenticated: EthereumSession | null = null;
    setBusy(true);
    try {
      return await runEthereumOperation(`${dmxControllerScope(config)}:${owner}`, 'Confirm shipment in your wallet…', () =>
        runEthereumOperation(capturedScope, 'Confirm shipment in your wallet…', async () => {
          const operation = ethereumOperation(() => current.current.mounted && current.current.scope === capturedScope
            ? current.current.wallet : { address: null, provider: null }, resolveTarotConfig({ testnet: config.chainId !== 1, contractAddress: config.collectionAddress }));
          try {
            authenticated = await authenticateEthereumWallet(operation, authScope, capturedScope);
            setAuthentication({ scope: capturedScope, session: authenticated });
            operation.assertCurrent();
            const fingerprint = await dmxAddressFingerprint(address);
            operation.assertCurrent();
            let active = readDmxRedemptionState(capturedScope).active;
            let missing: DmxRedemptionJournal | null = null;
            if (active) {
              try {
                const expected = { chainId: config.chainId, requestId: active.requestId, tokenIds: active.tokenIds };
                const observed = await runEthereumRead({ client, queryKey: statusKey(capturedScope, active.requestId), signal: operation.signal },
                  signal => dmxRedemptionApi.status(expected, authenticated!, signal));
                await observe(capturedScope, observed);
              } catch (error) {
                if (!(error instanceof EthereumApiError && error.status === 404 && !active.attempted && !active.prepared)) throw error;
                missing = active;
              }
              operation.assertCurrent();
              active = readDmxRedemptionState(capturedScope).active;
            }
            if (active?.attempted) throw new Error('Your previous shipment is still confirming. Check its status before sending again.');
            if (active && (JSON.stringify(active.tokenIds) !== JSON.stringify(selected) || active.addressFingerprint !== fingerprint)) {
              if (!missing) throw new Error('A shipment is already prepared. Retry with the same cards and shipping details, or wait for it to expire.');
              await withDmxJournalLock(capturedScope, () => {
                operation.assertCurrent();
                const latest = readDmxRedemptionState(capturedScope);
                if (JSON.stringify(latest.active) !== JSON.stringify(missing)) throw new Error('Your shipment changed. Please try again.');
                writeDmxRedemptionState(capturedScope, { ...latest, active: null });
              });
              active = null;
            }
            if (!active) {
              const encrypted = encryptAddressPayload(address.formatted, ADDRESS_ENCRYPTION_PUBLIC_KEY);
              const saved = await ethereumApi.saveAddress({ encrypted: encrypted.cipherText, hint: encrypted.hint,
                country: address.country, countryCode: address.countryCode, email: address.email }, authenticated);
              operation.assertCurrent();
              active = { requestId: crypto.randomUUID(), tokenIds: selected, addressId: saved.address.id,
                addressFingerprint: fingerprint, createdAt: Date.now(), attempted: false };
              const reservation = active;
              await withDmxJournalLock(capturedScope, () => {
                operation.assertCurrent();
                const latest = readDmxRedemptionState(capturedScope);
                if (latest.active) throw new Error('Another shipment is already being prepared.');
                writeDmxRedemptionState(capturedScope, { burnedIds: latest.burnedIds, active: reservation });
              });
            }
            const savedRequest = active;
            const deferStatus = (error: unknown) => {
              const queryKey = statusKey(capturedScope, savedRequest.requestId);
              rememberEthereumCooldown(client.getQueryCache().build(client, { queryKey }), error);
            };
            const prepared = await dmxRedemptionApi.prepare({ chainId: config.chainId, tokenIds: selected,
              addressId: savedRequest.addressId, requestId: savedRequest.requestId }, authenticated, operation.signal)
              .catch((error: unknown) => { deferStatus(error); throw error; });
            operation.assertCurrent();
            const transaction = checkedDmxRedemption(prepared, config, owner, selected, savedRequest.requestId);
            const commit = (change: (row: DmxRedemptionJournal) => DmxRedemptionJournal) => {
              const latest = readDmxRedemptionState(capturedScope);
              if (latest.active?.requestId !== savedRequest.requestId) throw new Error('Your shipment changed. Please try again.');
              writeDmxRedemptionState(capturedScope, { ...latest, active: change(latest.active) });
            };
            await withDmxJournalLock(capturedScope, () => { operation.assertCurrent(); commit(row => ({ ...row, prepared })); });
            let dispatched = false;
            let reservedForSend = false;
            let transactionHash: string;
            try {
              transactionHash = await operation.send(transaction, () => withDmxJournalLock(capturedScope, () => {
                operation.assertCurrent();
                checkedDmxRedemption(prepared, config, owner, selected, savedRequest.requestId);
                if (readDmxRedemptionState(capturedScope).active?.attempted) throw new Error('Your shipment is already confirming.');
                commit(row => ({ ...row, attempted: true }));
                reservedForSend = true;
              }), dmxPurchaseGas, () => {
                dispatched = true;
              });
            } catch (error) {
              if (reservedForSend && (!dispatched || definiteEthereumSubmissionRejection(error))) {
                await withDmxJournalLock(capturedScope, () => commit(row => row.transactionHash || row.status?.state === 'confirmed'
                  ? row : { ...row, attempted: false }));
              } else if (dispatched) {
                if (current.current.scope === capturedScope && current.current.mounted) {
                  setOpen(false);
                  showToast('Checking your wallet request. Your shipment will appear after confirmation.');
                }
                return true;
              }
              throw error;
            }
            await withDmxJournalLock(capturedScope, () => {
              const latest = readDmxRedemptionState(capturedScope);
              if (latest.active?.requestId !== savedRequest.requestId) return;
              writeDmxRedemptionState(capturedScope, { ...latest, active: { ...latest.active, transactionHash } });
            });
            if (current.current.scope === capturedScope && current.current.mounted) {
              setOpen(false);
              showToast('Shipment submitted. It will appear after confirmation.');
            }
            try {
              const confirmed = await dmxRedemptionApi.confirm({ chainId: config.chainId, orderId: prepared.orderId, transactionHash },
                savedRequest, authenticated);
              await observe(capturedScope, confirmed);
            } catch (error) {
              deferStatus(error);
              rejectSession(error, authenticated);
            }
            return true;
          } finally { operation.dispose(); }
        }));
    } catch (error) {
      if (authenticated) rejectSession(error, authenticated);
      throw error;
    } finally {
      if (current.current.scope === capturedScope && current.current.mounted) setBusy(false);
      void client.invalidateQueries({ queryKey: ['dmx-redemption-status', capturedScope] });
    }
  };

  const hiddenIds = new Set(local.state.burnedIds);
  if (journal?.status?.state === 'confirmed') journal.tokenIds.forEach(id => hiddenIds.add(id));
  const pendingIds = new Set(config && journal?.attempted ? journal.tokenIds.map(id => ethereumAssetId(config.chainId, config.collectionAddress, id)) : []);
  return {
    scope, open, busy, session: usableSession, defaultEmail: profile.data?.email ?? '', journal,
    hiddenIds, pendingIds, error: local.error, failure: local.state.failedRequestId ? failedShipmentMessage : null,
    history, historyReady: historyPage.isSuccess,
    historyError: historyPage.error, statusError: status.error,
    close: () => { if (!busy) setOpen(false); }, openShipment, submit, signIn,
    refresh: () => { void status.refetch(); void historyPage.refetch(); },
  };
}
