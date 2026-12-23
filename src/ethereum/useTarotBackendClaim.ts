import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TarotBackendClaim, TarotRequest, TarotStatus } from '../../shared/ethereum/tarot';
import type { EthereumWallet } from './useEthereumWallet';
import { ethereumAddress } from './wallet';
import { TarotApiError, tarotApi } from './tarotApi';
import { getInjectedEthereumProviderAvailability, listInjectedEthereumProviders } from '../wallet/injectedEthereumProviders';
import {
  claimNeedsWallet, planTarotRecovery, reconcileTarotClaim, reconcileTarotHistory, sameClaimObservation,
  tarotClaimView, WALLET_RETRY, type TarotClaimIntent as Intent,
} from './tarotBackendRecovery';
import { readIntent, validRecipient, writeIntent } from './tarotBackendStorage';

type Options = {
  request: TarotRequest; status: TarotStatus | null; wallet: EthereumWallet; suspended: boolean; blocked: boolean; refreshing: boolean;
  refresh: (background?: boolean) => Promise<TarotStatus | null>; reportError: (error: TarotApiError) => void;
};

export function useTarotBackendClaim(options: Options) {
  const browser = useRef(window).current;
  const { request, status } = options;
  const identity = JSON.stringify(request);
  const collection = status?.config.contractAddress;
  const scope = collection ?
    `mons.shop.tarot.backend:${status.config.chainId}:${collection}:${request.tokenId}` : null;
  const latest = useRef(options);
  latest.current = options;
  const lifetime = useRef<AbortController | null>(null);
  const activeScope = useRef(scope);
  const intentRef = useRef<Intent | null>(null);
  const finalizedCard = useRef<string | null>(null);
  const sponsorshipLimit = useRef<string | null>(null);
  const recoveryRequest = useRef<string | null>(null);
  const sending = useRef(false);
  const historyInFlight = useRef(false);
  const retryAt = useRef(0);
  const [intentState, setIntentState] = useState<{ scope: string | null; intent: Intent | null }>({ scope: null, intent: null });
  const [formVisible, setFormVisible] = useState(false);
  const [recipient, setRecipient] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [walletProgress, setWalletProgress] = useState<string | null>(null);
  const intent = scope ? intentState.scope === scope ? intentState.intent : readIntent(browser, scope) : null;
  const { operation, pending, watching, claimedPasskeyWallet } = tarotClaimView(intent, status);
  const sponsorshipLimited = () => scope !== null && sponsorshipLimit.current === scope;
  const requiresWallet = (candidate: TarotBackendClaim | null | undefined) =>
    claimNeedsWallet(intentRef.current, candidate, sponsorshipLimited());
  const backgroundObservation = () => latest.current.status?.claimed === true && latest.current.status.config.confirmationBlocks === 1;
  const providerAvailable = () => Boolean(latest.current.wallet.provider || latest.current.wallet.providerAvailability === 'available' ||
    getInjectedEthereumProviderAvailability() === 'available');
  const providerUnavailable = () => !providerAvailable() && (latest.current.wallet.providerAvailability === 'unavailable' ||
    getInjectedEthereumProviderAvailability() === 'unavailable');
  const intentPending = () => Boolean(intentRef.current && !intentRef.current.rejected && intentRef.current.operation?.state !== 'failed');
  const current = (controller: AbortController, expectedScope: string) => lifetime.current === controller &&
    !controller.signal.aborted && activeScope.current === expectedScope;
  const update = (key: string, next: Intent | null) => {
    writeIntent(browser, key, next);
    if (activeScope.current !== key) return;
    intentRef.current = next;
    setIntentState({ scope: key, intent: next });
  };
  const accept = (key: string, incoming: TarotBackendClaim, passkey = false) => {
    const previous = intentRef.current;
    const next = reconcileTarotClaim(previous, incoming, {
      status: latest.current.status, passkey, sponsorshipLimited: sponsorshipLimited(), cardFinalized: finalizedCard.current === key,
    });
    if (!next) return;
    setWalletProgress(null);
    update(key, next.intent);
    setError(next.error);
    if (next.form === 'recover' && providerUnavailable()) {
      if (recoveryRequest.current !== incoming.requestId) {
        recoveryRequest.current = incoming.requestId;
        setRecipient(previous?.recipient ?? incoming.recipient);
      }
      setFormVisible(true);
    } else if (next.form !== 'keep') setFormVisible(false);
  };

  useLayoutEffect(() => {
    activeScope.current = scope;
    intentRef.current = scope ? readIntent(browser, scope) : null;
    recoveryRequest.current = null;
    setIntentState({ scope, intent: intentRef.current });
    setFormVisible(false);
    setRecipient('');
    setError(null);
    setDiscovering(false);
    setWalletProgress(null);
    retryAt.current = 0;
    const controller = new AbortController();
    lifetime.current = controller;
    return () => { controller.abort(); sending.current = false; };
  }, [identity, scope]);

  useLayoutEffect(() => {
    if (!scope || !status) return;
    if (status.backendClaim) accept(scope, status.backendClaim);
    if (status.claimed) {
      if (status.config.confirmationBlocks === 3 && !intentRef.current?.passkey && intentRef.current?.operation?.revision === undefined) update(scope, null);
      setFormVisible(false);
      setError(null);
    } else if (intentRef.current?.rejected && !intentRef.current.operation?.transactionHash) {
      if (recoveryRequest.current !== intentRef.current.requestId) {
        recoveryRequest.current = intentRef.current.requestId;
        setRecipient(intentRef.current.recipient);
      }
      setFormVisible(!intentRef.current.passkey && !requiresWallet(null) && providerUnavailable());
      setError(requiresWallet(null) ? WALLET_RETRY : intentRef.current.rejectionError ?? null);
    }
  }, [scope, status]);

  useEffect(() => {
    if (formVisible && !pending && providerAvailable()) setFormVisible(false);
  }, [options.wallet.provider, options.wallet.providerAvailability, formVisible, pending]);

  const checkPasskey = async (saved: Intent, key: string, controller: AbortController) => {
    if (!collection || sending.current || saved.needsSignIn || saved.rejected || !current(controller, key)) return;
    const unchanged = () => current(controller, key) && intentRef.current?.requestId === saved.requestId;
    const first = saved.passkey === 'unsubmitted';
    const operation = {tokenId: request.tokenId, expectedWallet: saved.recipient, expectedCollection: collection,
      ...(request.testnet ? {} : {chainId: 1 as const})};
    sending.current = true;
    try {
      let result = first ? null : await tarotApi.passkeyClaimStatus({...operation, operationId: saved.requestId}, controller.signal);
      if (!unchanged()) return;
      if (!result) {
        if (saved.passkey === 'observing') throw new Error('Missing saved claim operation.');
        update(key, { ...saved, passkey: 'uncertain' });
        result = await tarotApi.passkeyClaim({ ...request, ...operation, requestId: saved.requestId }, controller.signal);
      }
      if (!unchanged()) return;
      retryAt.current = 0;
      setWalletProgress(null);
      setError(null);
      if (result.state === 'admitted') {
        accept(key, result.backendClaim, true);
        if (result.backendClaim.transactionHash || result.backendClaim.state === 'failed') void latest.current.refresh(backgroundObservation());
      } else if (result.state === 'queued') {
        update(key, { ...saved, requestId: result.operationId, passkey: 'observing' });
        retryAt.current = Date.now() + 15_000;
        if (result.recoveryRequired) setError(result.message ?? 'Wallet deployment needs attention. Mons is checking your claim.');
        else setWalletProgress(result.message ?? 'Your NFC claim is queued.');
      } else {
        update(key, { ...saved, requestId: result.operationId, passkey: 'observing',
          rejected: result.error.sponsorshipExhausted ? 'wallet' : 'retry', rejectionError: result.error.message });
        setError(result.error.message);
        void latest.current.refresh(backgroundObservation());
      }
    } catch (cause) {
      if (!unchanged()) return;
      const error = cause instanceof TarotApiError ? cause : null;
      if (error?.status === 409 && error.kind === 'passkey-claim-operation-exists' && error.operationId && error.operationId !== saved.requestId) {
        update(key, { ...saved, requestId: error.operationId, passkey: 'observing', operation: null });
        setWalletProgress('Checking the existing claim for this wallet…');
        setError(null);
        retryAt.current = 0;
      } else if (error?.claimAccepted === false && (first || error.status === 400 && error.kind === 'passkey-claim-id-unavailable')) {
        update(key, { ...saved, rejected: 'retry', rejectionError: error.message });
        setError(error.message);
        if (error.status === 429) latest.current.reportError(error);
        else void latest.current.refresh(backgroundObservation());
      } else if (error?.status === 401 || error?.kind === 'passkey-wallet-changed' ||
          error?.status === 409 && error.kind === 'passkey-wallet-not-provisioned') {
        update(key, { ...saved, passkey: saved.passkey === 'observing' ? 'observing' : 'uncertain', needsSignIn: true });
        setError(null);
      } else {
        retryAt.current = error?.retryAt ?? Date.now() + 5_000;
        setError(error?.message ?? 'Checking the status of your original claim…');
      }
    } finally { if (lifetime.current === controller) sending.current = false; }
  };

  const send = async (expected: Intent, key: string, controller: AbortController) => {
    if (sending.current || expected.rejected || intentRef.current?.rejected || !current(controller, key) ||
      retryAt.current > Date.now() || latest.current.status?.claimed) return;
    sending.current = true;
    try {
      const response = await tarotApi.claim({ ...latest.current.request, requestId: expected.requestId, recipient: expected.recipient }, controller.signal);
      if (!current(controller, key) || intentRef.current?.requestId !== expected.requestId) return;
      accept(key, response.backendClaim);
      retryAt.current = 0;
      void latest.current.refresh(backgroundObservation());
    } catch (cause) {
      if (!current(controller, key) || intentRef.current?.requestId !== expected.requestId) return;
      if (cause instanceof TarotApiError && (cause.status === 401 || cause.status === 403)) latest.current.reportError(cause);
      if (intentRef.current.operation?.transactionHash && cause instanceof TarotApiError &&
        (cause.sponsorshipExhausted || cause.field === 'recipient' || cause.claimAccepted === false)) {
        void latest.current.refresh(backgroundObservation());
        return;
      }
      if (cause instanceof TarotApiError && latest.current.status?.config.confirmationBlocks === 1 &&
        (cause.sponsorshipExhausted || cause.field === 'recipient' || cause.claimAccepted === false)) {
        if (cause.sponsorshipExhausted) sponsorshipLimit.current = key;
        update(key, { ...intentRef.current, rejected: cause.sponsorshipExhausted ? 'wallet' : 'retry',
          rejectionError: cause.status === 401 || cause.status === 403 ? null : cause.message });
        setRecipient(expected.recipient);
        setFormVisible(!latest.current.status.claimed && !cause.sponsorshipExhausted);
        setError(latest.current.status.claimed || cause.status === 401 || cause.status === 403 ? null
          : cause.sponsorshipExhausted ? WALLET_RETRY : cause.message);
        if (cause.status === 429) {
          retryAt.current = cause.retryAt ?? Date.now() + 60_000;
          latest.current.reportError(cause);
        }
        return;
      }
      if (cause instanceof TarotApiError && cause.sponsorshipExhausted) {
        sponsorshipLimit.current = key;
        update(key, null);
        setFormVisible(false);
        setError(latest.current.status?.claimed ? null : WALLET_RETRY);
        void latest.current.refresh(backgroundObservation());
      } else if (cause instanceof TarotApiError && (cause.field === 'recipient' || cause.claimAccepted === false)) {
        update(key, null);
        setRecipient(expected.recipient);
        setFormVisible(true);
        setError(latest.current.status?.claimed || cause.status === 401 || cause.status === 403 ? null : cause.message);
        if (cause.status === 429) latest.current.reportError(cause);
      } else {
        retryAt.current = cause instanceof TarotApiError ? cause.retryAt ?? Date.now() + 4_000 : Date.now() + 4_000;
        if (cause instanceof TarotApiError && cause.status === 429) {
          latest.current.reportError(cause);
        }
        setError(!latest.current.status?.claimed && cause instanceof TarotApiError && cause.status === 429 ? cause.message : null);
        void latest.current.refresh(backgroundObservation());
      }
    } finally { if (lifetime.current === controller) sending.current = false; }
  };

  useEffect(() => {
    const controller = lifetime.current;
    if (!scope || !watching || !controller || options.suspended) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (active && current(controller, scope)) timer = setTimeout(() => { void poll(); }, Math.max(4_000, retryAt.current - Date.now()));
    };
    const poll = async () => {
      if (!active || !current(controller, scope)) return;
      if (document.visibilityState === 'hidden' || latest.current.suspended) return schedule();
      const savedPasskey = intentRef.current;
      if (savedPasskey?.passkey && !savedPasskey.rejected) {
        if (!savedPasskey.needsSignIn && retryAt.current <= Date.now() && !latest.current.refreshing) {
          const status = latest.current.status;
          if (savedPasskey.passkey === 'unsubmitted' && (status?.claimed || !status?.config.enabled || !status.passkeyEnabled)) {
            update(scope, null);
          } else await checkPasskey(savedPasskey, scope, controller);
        }
        return schedule();
      }

      const background = backgroundObservation();
      const snapshot = await latest.current.refresh(background);
      if (!active || !current(controller, scope)) return;
      schedule();
      const saved = intentRef.current;
      if (!snapshot || !saved || retryAt.current > Date.now()) return;
      const recovery = planTarotRecovery(saved, snapshot, background);
      if (recovery.action === 'send') {
        void send(saved, scope, controller);
        return;
      }
      if (recovery.action !== 'history' || historyInFlight.current) return;

      const unchanged = () => sameClaimObservation(saved, intentRef.current);
      historyInFlight.current = true;
      try {
        const history = await tarotApi.status({ ...latest.current.request, ...recovery.query }, controller.signal);
        if (!active || !current(controller, scope)) return;
        const result = reconcileTarotHistory(saved, intentRef.current, snapshot, history, latest.current.status?.claimed === true);
        if (!result) return;
        if (result.finalized) {
          finalizedCard.current = scope;
          update(scope, null);
          setFormVisible(false);
          setError(null);
        } else if (result.operation) accept(scope, result.operation);
        if (unchanged()) retryAt.current = 0;
      } catch (cause) {
        if (!active || !current(controller, scope) || !unchanged()) return;
        const error = cause instanceof TarotApiError ? cause : null;
        retryAt.current = error?.retryAt ?? Date.now() + 4_000;
        if (error && (error.status === 401 || error.status === 403 || error.status === 429)) {
          latest.current.reportError(error);
        }
        setError(!latest.current.status?.claimed && error?.status === 429 ? error.message : null);
        schedule();
      } finally { historyInFlight.current = false; }
    };
    timer = setTimeout(() => { void poll(); }, 4_000);
    return () => { active = false; if (timer) clearTimeout(timer); };
  }, [identity, scope, watching, options.suspended]);

  const claim = (walletClaim: () => void) => {
    if (latest.current.blocked || latest.current.refreshing || pending || intentPending() || discovering || latest.current.suspended || !latest.current.status?.config.enabled) return;
    if (providerAvailable()) { walletClaim(); return; }
    if (requiresWallet(intentRef.current?.operation ?? operation)) { setFormVisible(false); setError(WALLET_RETRY); return; }
    if (providerUnavailable()) {
      setError(null);
      setFormVisible(true);
      return;
    }
    const controller = lifetime.current;
    setDiscovering(true);
    void listInjectedEthereumProviders().then(() => {
      if (!controller || controller.signal.aborted || latest.current.suspended || latest.current.blocked || latest.current.refreshing) return;
      if (providerAvailable()) walletClaim();
      else if (requiresWallet(intentRef.current?.operation ?? latest.current.status?.backendClaim)) { setFormVisible(false); setError(WALLET_RETRY); }
      else if (getInjectedEthereumProviderAvailability() === 'unavailable') { setError(null); setFormVisible(true); }
    }).catch(() => {}).finally(() => { if (controller && !controller.signal.aborted) setDiscovering(false); });
  };

  const submitPasskey = (address: string) => {
    const controller = lifetime.current;
    if (!scope || !controller || !current(controller, scope) || !latest.current.status?.config.enabled || latest.current.status.passkeyEnabled !== true || !ethereumAddress(address) ||
        pending || intentPending() || sending.current || latest.current.blocked || latest.current.suspended ||
        requiresWallet(intentRef.current?.operation ?? operation)) return false;
    const next: Intent = { requestId: crypto.randomUUID(), recipient: address, operation: null, passkey: 'unsubmitted' };
    setError(null);
    setFormVisible(false);
    retryAt.current = 0;
    update(scope, next);
    if (!latest.current.refreshing) void checkPasskey(next, scope, controller);
    return true;
  };

  const resumePasskey = (address: string) => {
    const expected = intentRef.current;
    const controller = lifetime.current;
    if (!scope || !controller || !current(controller, scope) || !expected?.passkey || !expected.needsSignIn || sending.current ||
        expected.recipient.toLowerCase() !== address.toLowerCase() || latest.current.suspended) return false;
    const next: Intent = { ...expected, needsSignIn: false };
    update(scope, next);
    setError(null);
    retryAt.current = 0;
    void checkPasskey(next, scope, controller);
    return true;
  };

  const submitRecipient = () => {
    const controller = lifetime.current;
    if (!scope || !controller || !formVisible || pending || intentPending() || sending.current || latest.current.blocked || latest.current.refreshing || latest.current.suspended) return;
    if (requiresWallet(intentRef.current?.operation ?? operation)) { setFormVisible(false); setError(WALLET_RETRY); return; }
    if (providerAvailable()) { setFormVisible(false); setError(null); return; }
    if (!validRecipient(recipient)) { setError('Enter a valid Ethereum address or ENS name.'); return; }
    const next: Intent = { requestId: crypto.randomUUID(), recipient: recipient.trim(), operation: null };
    setError(null);
    retryAt.current = 0;
    update(scope, next);
    void send(next, scope, controller);
  };

  return { claim, submitRecipient, resumePasskey, reauthenticationWallet: intent?.needsSignIn ? intent.recipient : null, walletProgress: pending && !operation?.transactionHash ? walletProgress : null, closeRecipient: () => setFormVisible(false), submitPasskey, passkeyAvailable: !requiresWallet(operation), claimedPasskeyWallet,
    formVisible: formVisible && (!operation?.transactionHash || operation.state === 'failed') && !status?.claimed, recipient,
    setRecipient: (value: string) => {
      setRecipient(value);
      setError(null);
      if (scope && intentRef.current?.rejectionError) update(scope, { ...intentRef.current, rejectionError: null });
    },
    recipientValid: validRecipient(recipient), error, pending, discovering,
    transactionHash: pending ? operation?.transactionHash ?? null : null };
}
