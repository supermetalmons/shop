import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ShopHeader } from '../components/ShopHeader';
import { TAROT_RECEIPT_OFFSET } from '../../shared/ethereum/tarot';
import { actionError, passkeyApi, PasskeyError, assetName, validAddress, type PasskeyWallet, type WalletAsset } from './client';
import { supportsPasskeys } from './support';
import { WalletTransfer } from './WalletTransfer';
import { onPasskeySessionChange } from './sessionChanges';

function Holdings({ wallet, signOut }: { wallet: PasskeyWallet; signOut: () => void }) {
  const [inventory, setInventory] = useState<Awaited<ReturnType<typeof passkeyApi.inventory>> | null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [selection, select] = useState<WalletAsset | null>(null);
  const [watching, setWatching] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void passkeyApi.inventory(wallet, controller.signal).then(result => {
      if (!controller.signal.aborted) setInventory(result);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof PasskeyError && cause.needsSignIn) signOut();
      else setError(actionError(cause));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [wallet, revision, signOut]);
  const showCollections = inventory?.assets.some(asset => asset.collection !== inventory.collection);
  return <>
    <section aria-label="Wallet address"><span className="passkey-network">Ethereum Sepolia</span>
      <p className="passkey-address">{wallet.address}</p></section>
    <section aria-label="Claimed NFTs">
      <div className="passkey-section-head"><h2>Your NFC claims</h2>
        <button type="button" disabled={loading} onClick={() => setRevision(n => n + 1)}>Refresh</button></div>
      {loading && <p role="status">Loading NFTs…</p>}
      {error && <p role="alert">{error}</p>}
      {!error && !loading && inventory?.assets.length === 0 && <p>You have no confirmed NFC claims in this wallet.</p>}
      {inventory && inventory.assets.length > 0 && <ul className="passkey-assets">
        {inventory.assets.map(asset => {
          const id = asset.kind === 'card' ? asset.tokenId : asset.tokenId - TAROT_RECEIPT_OFFSET;
          return <li key={asset.collection + ':' + asset.tokenId}>
            <img src={`https://cdn.lil.org/nft/dmx/${asset.kind === 'card' ? 'clean' : 'receipts'}/${id}.webp`} width={52} height={64} alt="" />
            <span>{assetName(asset)}{showCollections && <small className="passkey-collection">Collection {asset.collection}</small>}</span>
            <button type="button" disabled={Boolean(selection) || watching || loading || !!error}
              aria-label={'Send ' + assetName(asset) + (showCollections ? ' from ' + asset.collection : '')} onClick={() => select(asset)}>Send</button>
          </li>;
        })}
      </ul>}
    </section>
    <WalletTransfer wallet={wallet} selection={selection} revision={revision}
      onFreshReview={select} onClose={() => select(null)} onWatching={setWatching} onInventoryChanged={() => setRevision(n => n + 1)} onExpired={signOut} />
  </>;
}

export default function WalletPage({ expectedWallet }: { expectedWallet?: string }) {
  const expected = expectedWallet === undefined ? undefined : validAddress(expectedWallet)?.toLowerCase() ?? null;
  const [wallet, setWallet] = useState<PasskeyWallet | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [sessionUnavailable, setSessionUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const recheck = useRef<(() => void) | null>(null);
  const checkAfterAction = useRef(false);
  useEffect(() => {
    if (expected === null) { setRestoring(false); return; }
    let read: AbortController | null = null;
    const cancelRead = () => {
      read?.abort();
      read = null;
      setRestoring(true);
    };
    const restore = () => {
      if (document.visibilityState === 'hidden') { cancelRead(); return; }
      if (active.current) { checkAfterAction.current = true; return; }
      if (read) return;
      const controller = new AbortController();
      read = controller;
      setRestoring(true);
      setSessionUnavailable(false);
      void passkeyApi.session(controller.signal).then(session => {
        if (controller.signal.aborted) return;
        const next = session && (!expected || session.wallet.address.toLowerCase() === expected) ? session.wallet : null;
        setWallet(previous => previous?.address === next?.address ? previous : next);
        if (next) setError('');
      }).catch(cause => {
        if (!controller.signal.aborted) { setSessionUnavailable(true); setError(actionError(cause)); }
      }).finally(() => {
        if (!controller.signal.aborted) { read = null; setRestoring(false); }
      });
    };
    const invalidate = () => { cancelRead(); restore(); };
    const pageHidden = () => {
      active.current?.abort();
      active.current = null;
      flushSync(() => { cancelRead(); setBusy(false); });
    };
    const pageShown = (event: PageTransitionEvent) => { if (event.persisted) invalidate(); };
    recheck.current = restore;
    restore();
    window.addEventListener('focus', restore);
    window.addEventListener('pagehide', pageHidden);
    window.addEventListener('pageshow', pageShown);
    document.addEventListener('visibilitychange', restore);
    const unsubscribe = onPasskeySessionChange(invalidate);
    return () => {
      read?.abort();
      active.current?.abort();
      recheck.current = null;
      window.removeEventListener('focus', restore);
      window.removeEventListener('pagehide', pageHidden);
      window.removeEventListener('pageshow', pageShown);
      document.removeEventListener('visibilitychange', restore);
      unsubscribe();
    };
  }, [expected]);
  const expire = useRef(() => { setWallet(null); setError('Sign in with your passkey to continue.'); }).current;
  const changeSession = async () => {
    if (active.current || restoring) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      if (wallet) {
        await passkeyApi.logout(controller.signal, wallet);
        if (!controller.signal.aborted) setWallet(null);
      } else {
        const session = await passkeyApi.login(controller.signal, undefined, expected ?? undefined);
        if (!controller.signal.aborted) setWallet(session.wallet);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof PasskeyError && cause.needsSignIn) setWallet(null);
        setError(actionError(cause));
      }
    }
    finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
        if (checkAfterAction.current) { checkAfterAction.current = false; recheck.current?.(); }
      }
    }
  };
  return <div className="page"><ShopHeader />
    <main className="passkey-wallet">
      <header className="passkey-section-head"><h1>Passkey wallet</h1>{wallet && !restoring && !sessionUnavailable &&
        <button type="button" disabled={busy} onClick={() => void changeSession()}>Sign out</button>}</header>
      {expected === null ? <p role="alert">This wallet link contains an invalid address.</p> :
        restoring ? <p role="status">Opening wallet…</p> : null}
      {expected !== null && wallet && <div className="passkey-holdings" hidden={restoring || sessionUnavailable}><Holdings key={wallet.address} wallet={wallet} signOut={expire} /></div>}
      {expected !== null && !wallet && !restoring && !sessionUnavailable && <section className="passkey-login"><p>{expected ? <>Sign in with the passkey for <span className="passkey-address">{expected}</span> to see your claim.</> :
          'Sign in to see the NFTs you claimed on Sepolia.'}</p>
          {supportsPasskeys() ? <button type="button" disabled={busy} onClick={() => void changeSession()}>
            {busy ? 'Waiting for passkey…' : 'Use an existing passkey'}</button> :
            <p>Open this page in a browser that supports passkeys.</p>}
        </section>}
      {error && <p role="alert">{error}</p>}
      {sessionUnavailable && !restoring && <button type="button" onClick={() => recheck.current?.()}>Check session again</button>}
    </main>
  </div>;
}
