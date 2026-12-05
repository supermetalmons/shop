import { useEffect, useRef, useState } from 'react';
import { actionError, passkeyApi } from './client';
import type { PasskeyChainId } from '../../shared/passkeySafe';
import { passkeyNetworkName } from './network';

export default function ResumeClaim({ wallet, resume, disabled, chainId = 11155111 }: {
  wallet: string; resume: (address: string) => boolean; disabled: boolean; chainId?: PasskeyChainId;
}) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => active.current?.abort(), []);
  const signIn = async () => {
    if (active.current || disabled) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const session = await passkeyApi.login(controller.signal, undefined, wallet, chainId);
      if (controller.signal.aborted) return;
      if (session.wallet?.address.toLowerCase() !== wallet.toLowerCase()) {
        setError('That passkey belongs to another wallet. Choose the passkey you used for this claim.');
      } else if (!resume(session.wallet.address)) {
        setError('The claim changed. Reload the page to check its status.');
      }
    } catch (cause) { if (!controller.signal.aborted) setError(actionError(cause)); }
    finally { if (!controller.signal.aborted) { active.current = null; setBusy(false); } }
  };
  return <div className="nfc-passkey-choices">
    <p>Sign in with the passkey for <span className="passkey-address">{wallet}</span> on {passkeyNetworkName(chainId)} to check your original claim.</p>
    <button type="button" disabled={disabled || busy} onClick={() => void signIn()}>{busy ? 'Waiting for passkey…' : 'Sign in to resume claim'}</button>
    {error && <p role="alert">{error}</p>}
  </div>;
}
