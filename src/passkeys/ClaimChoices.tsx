import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { TarotRequest } from '../../shared/ethereum/tarot';
import { actionError, passkeyApi, PasskeyError, type RegistrationProof, type UnprovisionedSession } from './client';
import { onPasskeySessionChange } from './sessionChanges';
import { passkeyNetworkName } from './network';

export default function ClaimChoices({ request, disabled, submit, close }: {
  request: TarotRequest & { expectedCollection: string }; disabled: boolean; submit: (address: string) => boolean; close: () => void;
}) {
  const chainId = request.testnet ? 11155111 : 1;
  const network = passkeyNetworkName(chainId);
  const active = useRef<AbortController | null>(null);
  const refresh = useRef<() => void>(() => {});
  const refreshAfterAction = useRef(false);
  const [phase, setPhase] = useState<'passkey' | 'saving' | 'confirming' | 'provisioning' | null>(null);
  const [sessionState, setSessionState] = useState<'checking' | 'ready' | 'unavailable'>('checking');
  const [created, setCreated] = useState<Awaited<ReturnType<typeof passkeyApi.verifyRegistration>> | null>(null);
  const [unverified, setUnverified] = useState<RegistrationProof | null>(null);
  const [existing, setExisting] = useState<string | null>(null);
  const [unprovisioned, setUnprovisioned] = useState<UnprovisionedSession | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let read: AbortController | null = null;
    const hide = () => {
      read?.abort();
      read = null;
      setExisting(null);
      setUnprovisioned(null);
      setSessionState('checking');
    };
    const check = () => {
      hide();
      if (active.current) { refreshAfterAction.current = true; return; }
      if (document.visibilityState === 'hidden') return;
      const controller = new AbortController();
      read = controller;
      void passkeyApi.session(controller.signal, chainId).then(session => {
        if (controller.signal.aborted) return;
        setExisting(session?.wallet?.address ?? null);
        setUnprovisioned(session?.wallet === null ? session : null);
        setSessionState('ready');
      }).catch(() => { if (!controller.signal.aborted) setSessionState('unavailable'); });
    };
    const leaving = () => {
      active.current?.abort();
      active.current = null;
      refreshAfterAction.current = false;
      flushSync(() => { hide(); setPhase(null); });
    };
    const returned = (event: PageTransitionEvent) => { if (event.persisted) check(); };
    refresh.current = check;
    check();
    const unsubscribe = onPasskeySessionChange(check);
    window.addEventListener('pagehide', leaving);
    window.addEventListener('pageshow', returned);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      read?.abort();
      active.current?.abort();
      unsubscribe();
      window.removeEventListener('pagehide', leaving);
      window.removeEventListener('pageshow', returned);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [chainId]);
  const claim = (address: string) => {
    if (submit(address)) close();
    else setError('The claim changed. Return to the card and try again.');
  };
  const start = async (action: 'create' | 'login' | 'claim' | 'provision') => {
    if (active.current || disabled || sessionState !== 'ready') return;
    const controller = new AbortController();
    active.current = controller;
    setPhase(action === 'claim' ? 'confirming' : action === 'provision' ? 'provisioning' : action === 'create' && unverified ? 'saving' : 'passkey');
    setError('');
    try {
      if (action === 'claim') {
        if (!existing) return;
        const session = await passkeyApi.session(controller.signal, chainId);
        if (controller.signal.aborted) return;
        if (session?.wallet?.address.toLowerCase() === existing.toLowerCase() && !refreshAfterAction.current) claim(existing);
        else {
          setExisting(session?.wallet?.address ?? null);
          setUnprovisioned(session?.wallet === null ? session : null);
          setError('Your wallet session changed. Review the destination before claiming.');
        }
      } else if (action === 'provision') {
        if (!unprovisioned) return;
        const result = await passkeyApi.provision(unprovisioned, controller.signal);
        if (controller.signal.aborted) return;
        setExisting(result.wallet.address);
        setUnprovisioned(null);
      } else if (action === 'create') {
        if (unverified && unverified.expiresAt <= Date.now()) {
          setUnverified(null);
          setError('Registration expired. Try signing in with the passkey, or create a new one.');
          return;
        }
        const proof = unverified ?? await passkeyApi.prepareRegistration(request, controller.signal);
        if (controller.signal.aborted) return;
        setUnverified(proof);
        setPhase('saving');
        const result = await passkeyApi.verifyRegistration(proof, controller.signal);
        if (!controller.signal.aborted) { setCreated(result); setUnverified(null); }
      } else {
        const result = await passkeyApi.login(controller.signal, created?.credentialId, undefined, chainId);
        if (controller.signal.aborted) return;
        if (created && result.wallet?.address.toLowerCase() !== created.wallet.address.toLowerCase()) {
          setError('Choose the passkey you just created.'); return;
        }
        if (created && result.wallet && document.visibilityState !== 'hidden') claim(result.wallet.address);
        else {
          setExisting(result.wallet?.address ?? null);
          setUnprovisioned(result.wallet === null ? result : null);
          setUnverified(null); setCreated(null);
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (action === 'claim') { setExisting(null); setSessionState('unavailable'); }
        if (action === 'create' && cause instanceof PasskeyError && cause.status >= 400 && cause.status < 500 && cause.status !== 408 && cause.status !== 429) {
          setUnverified(null);
        }
        setError(actionError(cause));
      }
    } finally {
      if (!controller.signal.aborted) {
        setPhase(null);
        active.current = null;
        if (refreshAfterAction.current) { refreshAfterAction.current = false; refresh.current(); }
      }
    }
  };
  const signedIn = !created && !unverified && !unprovisioned && existing;
  const busy = disabled || phase !== null;
  return <div className="nfc-passkey-choices" role="group" aria-label="Claim with a passkey">
    {sessionState === 'checking' ? <p role="status">Checking your wallet session…</p> :
      sessionState === 'unavailable' ? <><p>Couldn’t verify your wallet session.</p><button type="button" onClick={() => refresh.current()}>Check session again</button></> : <>
        <p>{signedIn ? <>Your signed-in wallet on {network} is <span className="passkey-address">{signedIn}</span>.</> :
          created ? <>Confirm your new passkey to claim both NFTs to <span className="passkey-address">{created.wallet.address}</span> on {network}.</> :
          unverified ? 'Your device created a passkey. Finish saving it to Mons to claim your NFTs.' :
          unprovisioned ? <>This passkey has no wallet on {network} yet. Create one to review the destination for your claim.</> :
          'Save a synced passkey in your password manager. If you lose access to the passkey and its copies, Mons can’t recover your NFTs.'}</p>
        {signedIn && <button type="button" disabled={busy} onClick={() => void start('claim')}>Claim to this wallet</button>}
        {unprovisioned && <button type="button" disabled={busy} onClick={() => void start('provision')}>Create wallet on {network}</button>}
        {created ? <button type="button" disabled={busy} onClick={() => void start('login')}>Confirm passkey and claim</button> : <>
          {!unprovisioned && <button type="button" disabled={busy} onClick={() => void start('create')}>{unverified ? 'Retry saving passkey' : 'Create a passkey'}</button>}
          <button type="button" disabled={busy} onClick={() => void start('login')}>{signedIn || unprovisioned ? 'Use another passkey' : 'Use an existing passkey'}</button>
        </>}
      </>}
    <button type="button" className="nfc-passkey-back" onClick={close}>Back</button>
    {phase && <span role="status">{phase === 'saving' ? 'Saving your passkey…' : phase === 'provisioning' ? 'Creating your wallet…' : phase === 'confirming' ? 'Verifying the destination…' : 'Waiting for your passkey…'}</span>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
