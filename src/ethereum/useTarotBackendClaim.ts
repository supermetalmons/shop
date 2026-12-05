import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TarotBackendClaim, TarotRequest, TarotStatus } from '../../shared/ethereum/tarot';
import type { EthereumWallet } from './useEthereum111k';
import { ethereumAddress } from './wallet';
import { TarotApiError, tarotApi } from './tarotApi';
import { getInjectedEthereumProviderAvailability, listInjectedEthereumProviders } from '../wallet/injectedEthereumProviders';

type Intent = { passkey?: 'unsubmitted' | 'uncertain' | 'observing'; needsSignIn?: boolean; requestId: string; recipient: string; operation: TarotBackendClaim | null;
  rejected?: 'retry' | 'wallet'; rejectionError?: string | null };
type Options = {
  request: TarotRequest; status: TarotStatus | null; wallet: EthereumWallet; suspended: boolean; blocked: boolean; refreshing: boolean;
  refresh: (background?: boolean) => Promise<TarotStatus | null>; reportError: (error: TarotApiError) => void;
};
const memory = new WeakMap<Window, Map<string, Intent | null>>();
const terminal = (operation: TarotBackendClaim) => operation.state === 'failed' || operation.state === 'confirmed';
const canObserveCard = (operation: TarotBackendClaim | null | undefined) =>
  !operation?.transactionHash || operation.state === 'failed' && operation.finalized === true;
const WALLET_RETRY = 'This sponsored claim failed. Connect an Ethereum wallet to try again.';

function readIntent(browser: Window, key: string): Intent | null {
  const cached = memory.get(browser);
  if (cached?.has(key)) return cached.get(key) ?? null;
  try {
    const passkey = browser.sessionStorage.getItem(key + ':passkey');
    const value: unknown = JSON.parse(passkey ?? browser.sessionStorage.getItem(key) ?? 'null');
    if (value && typeof value === 'object' && 'requestId' in value && typeof value.requestId === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.requestId) &&
      'recipient' in value && typeof value.recipient === 'string' && validRecipient(value.recipient) &&
      (!('rejected' in value) || value.rejected === 'retry' || value.rejected === 'wallet') &&
      (!('rejectionError' in value) || value.rejectionError === null || typeof value.rejectionError === 'string')) {
      return { requestId: value.requestId, recipient: value.recipient, operation: null,
        ...(passkey !== null ? { passkey: 'acknowledged' in value && value.acknowledged === true ? 'observing' as const :
          'attempted' in value && value.attempted === false ? 'unsubmitted' as const : 'uncertain' as const,
          needsSignIn: 'needsSignIn' in value && value.needsSignIn === true } : {}),
        ...('rejected' in value ? { rejected: value.rejected as 'retry' | 'wallet' } : {}),
        ...('rejectionError' in value ? { rejectionError: value.rejectionError as string | null } : {}) };
    }
  } catch {}
  return null;
}

function writeIntent(browser: Window, key: string, value: Intent | null) {
  let cache = memory.get(browser);
  if (!cache) memory.set(browser, cache = new Map());
  cache.set(key, value);
  try {
    const passkey = key + ':passkey';
    const storageKey = value?.passkey ? passkey : key;
    browser.sessionStorage.removeItem(value?.passkey ? key : passkey);
    if (value && (value.passkey || !(value.operation?.finalized === true && terminal(value.operation) && !value.rejected))) {
      browser.sessionStorage.setItem(storageKey, JSON.stringify({ requestId: value.requestId, recipient: value.recipient, attempted: value.passkey && value.passkey !== 'unsubmitted', acknowledged: value.passkey === 'observing' || undefined, needsSignIn: value.needsSignIn || undefined,
        ...(value.rejected ? { rejected: value.rejected } : {}),
        ...(value.rejectionError !== undefined ? { rejectionError: value.rejectionError } : {}) }));
    } else browser.sessionStorage.removeItem(storageKey);
  } catch {}
}

function validRecipient(input: string): boolean {
  const value = input.trim();
  const address = ethereumAddress(value);
  if (address) return !/^0x0{40}$/.test(address);
  return value.length <= 255 && !/^0x/i.test(value) && !/\s/.test(value) && value.includes('.') && value.split('.').every(Boolean);
}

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
  const reported = status?.backendClaim;
  const operation = intent?.operation ?? (reported && (!intent?.passkey || intent.rejected) && (!intent || reported.requestId === intent.requestId || !terminal(reported)) ? reported : null);
  const requiresWallet = (candidate: TarotBackendClaim | null | undefined) =>
    scope !== null && sponsorshipLimit.current === scope || intentRef.current?.rejected === 'wallet' ||
    candidate?.state === 'failed' && candidate.finalized === true && candidate.transactionHash !== null;
  const pending = !status?.claimed && Boolean(operation ? operation.state !== 'failed' : intent && !intent.rejected);
  const watching = intent?.passkey
    ? !intent.rejected && !intent.needsSignIn && (!operation?.finalized || operation.state === 'confirmed' && !status?.claimed)
    : pending || status?.config.confirmationBlocks === 1 && Boolean(
    status.claimed && intent?.rejected && canObserveCard(operation) || (operation ? operation.finalized !== true &&
      (operation.transactionHash !== null || !terminal(operation)) : intent && !intent.rejected));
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
    if (!passkey && previous?.passkey && !previous.rejected) return;
    if (previous?.requestId === incoming.requestId && previous.rejected && !incoming.transactionHash && incoming.state !== 'failed') return;
    const activeSigned = previous?.operation?.transactionHash && previous.operation.state !== 'failed';
    if (!passkey && previous && previous.requestId !== incoming.requestId && terminal(incoming) &&
      (!requiresWallet(incoming) || activeSigned)) return;
    const existing = previous?.requestId === incoming.requestId ? previous.operation : null;
    if (existing) {
      const versioned = existing.revision !== undefined && incoming.revision !== undefined;
      const newer = versioned && incoming.revision! > existing.revision!;
      if (versioned && incoming.revision! < existing.revision! ||
        terminal(existing) && !terminal(incoming) && !(newer && existing.finalized !== true && existing.transactionHash &&
          incoming.transactionHash === existing.transactionHash) || existing.transactionHash && !incoming.transactionHash) return;
    }
    setWalletProgress(null);
    const rejected = latest.current.status?.config.confirmationBlocks === 1 && finalizedCard.current !== key &&
      incoming.state === 'failed' && canObserveCard(incoming);
    update(key, { requestId: incoming.requestId,
      ...(passkey ? { passkey: 'observing' as const } : {}),
      recipient: previous?.requestId === incoming.requestId ? previous.recipient : incoming.recipient, operation: incoming,
      ...(rejected ? { rejected: incoming.transactionHash ? 'wallet' : previous?.rejected ?? 'retry',
        rejectionError: previous?.requestId === incoming.requestId && previous.rejectionError !== undefined
          ? previous.rejectionError : incoming.error ?? 'This claim could not be completed. Please try again later.' } : {}) });
    if (latest.current.status?.claimed) {
      setFormVisible(false);
      setError(null);
      return;
    }
    setError(requiresWallet(incoming) ? WALLET_RETRY : rejected ? intentRef.current?.rejectionError ?? null
      : incoming.state === 'failed' || incoming.state === 'recovery-required'
        ? incoming.error ?? 'This claim could not be completed. Please try again later.' : null);
    if (incoming.state === 'failed' && !previous?.passkey && !requiresWallet(incoming) && providerUnavailable()) {
      if (recoveryRequest.current !== incoming.requestId) {
        recoveryRequest.current = incoming.requestId;
        setRecipient(previous?.recipient ?? incoming.recipient);
      }
      setFormVisible(true);
    } else setFormVisible(visible => visible && incoming.state === 'submitting' && incoming.transactionHash === null &&
      previous?.requestId === incoming.requestId);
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
      if (document.visibilityState !== 'hidden' && !latest.current.suspended) {
        const savedPasskey = intentRef.current;
        if (savedPasskey?.passkey && !savedPasskey.rejected) {
          if (!savedPasskey.needsSignIn && retryAt.current <= Date.now() && !latest.current.refreshing) {
            if (savedPasskey.passkey === 'unsubmitted' && (latest.current.status?.claimed || !latest.current.status?.config.enabled || !latest.current.status.passkeyEnabled)) update(scope, null);
            else await checkPasskey(savedPasskey, scope, controller);
          }
          schedule();
          return;
        }
        const background = backgroundObservation();
        const snapshot = await latest.current.refresh(background);
        if (!active || !current(controller, scope)) return;
        schedule();
        const saved = intentRef.current;
        if (snapshot && saved && !snapshot.claimed && !saved.operation && !saved.rejected && (!snapshot.backendClaim ||
          terminal(snapshot.backendClaim) && snapshot.backendClaim.requestId !== saved.requestId) && retryAt.current <= Date.now()) {
          void send(saved, scope, controller);
        } else if (snapshot && saved && !historyInFlight.current && retryAt.current <= Date.now() &&
          (snapshot.claimed ? snapshot.backendClaim?.requestId !== saved.requestId || saved.rejected && canObserveCard(saved.operation) : snapshot.backendClaim && saved.operation &&
            (!terminal(saved.operation) || saved.operation.state === 'confirmed' && saved.operation.finalized !== true) &&
            terminal(snapshot.backendClaim) && snapshot.backendClaim.requestId !== saved.requestId)) {
          const unchanged = () => intentRef.current?.requestId === saved.requestId && intentRef.current.rejected === saved.rejected &&
            intentRef.current.operation?.revision === saved.operation?.revision &&
            intentRef.current.operation?.state === saved.operation?.state &&
            intentRef.current.operation?.transactionHash === saved.operation?.transactionHash &&
            intentRef.current.operation?.finalized === saved.operation?.finalized;
          historyInFlight.current = true;
          try {
            const finalizedClaim = snapshot.backendClaim?.state === 'confirmed' && snapshot.backendClaim.finalized === true;
            const history = await tarotApi.status({ ...latest.current.request, requestId: saved.requestId,
              ...(background ? { background: true } : {}),
              ...(background && canObserveCard(saved.operation) && !finalizedClaim ? { includeFinalized: true } : {}) }, controller.signal);
            if (active && current(controller, scope) && intentRef.current?.requestId === saved.requestId &&
              (snapshot.claimed || !history.claimed) &&
              history.config.chainId === snapshot.config.chainId && history.config.contractAddress === snapshot.config.contractAddress) {
              if ((!history.backendClaim || history.backendClaim.state === 'failed' && canObserveCard(history.backendClaim)) &&
                unchanged() && canObserveCard(saved.operation) &&
                latest.current.status?.claimed && (finalizedClaim || history.finalizedState?.claimed === true)) {
                finalizedCard.current = scope;
                update(scope, null);
                setFormVisible(false);
                setError(null);
              } else if (history.backendClaim?.requestId === saved.requestId) accept(scope, history.backendClaim);
              if (unchanged()) retryAt.current = 0;
            }
          } catch (cause) {
            if (active && current(controller, scope) && unchanged()) {
              retryAt.current = cause instanceof TarotApiError ? cause.retryAt ?? Date.now() + 4_000 : Date.now() + 4_000;
              if (cause instanceof TarotApiError && (cause.status === 401 || cause.status === 403 || cause.status === 429)) {
                latest.current.reportError(cause);
              }
              setError(!latest.current.status?.claimed && cause instanceof TarotApiError && cause.status === 429 ? cause.message : null);
              schedule();
            }
          } finally { historyInFlight.current = false; }
        }
      } else schedule();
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

  const claimedPasskeyWallet = intent?.passkey && !intent.needsSignIn && operation &&
    operation.recipient.toLowerCase() === intent.recipient.toLowerCase() && operation.requestId === intent.requestId &&
    operation.state === 'confirmed' && operation.transactionHash && status?.claimed ? operation.recipient : null;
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
