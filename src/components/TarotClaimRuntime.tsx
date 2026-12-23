import { lazy, Suspense, useLayoutEffect, useState } from 'react';
import type { TarotRequest } from '../../shared/ethereum/tarot';
import type { EthereumWallet } from '../ethereum/useEthereumWallet';
import { useTarotClaim } from '../ethereum/useTarotClaim';
import { EthereumWalletPicker } from '../ethereum/EthereumWalletPicker';
import { supportsPasskeys } from '../passkeys/support';
import { passkeyWalletHref } from '../passkeys/network';
import { routeLoader } from '../lib/routeLoading';

const ClaimChoices = lazy(routeLoader(() => import('../passkeys/ClaimChoices')));
const ResumeClaim = lazy(routeLoader(() => import('../passkeys/ResumeClaim')));

type Props = {
  request: TarotRequest;
  wallet: EthereumWallet;
  suspended: boolean;
  headerWalletOpen: boolean;
  walletModalVisible: boolean;
  compact: boolean;
  transitioning: boolean;
  onEligibleChange: (eligible: boolean) => void;
  onModalOpenChange?: (open: boolean) => void;
};

export default function TarotClaimRuntime({
  request, wallet, suspended, headerWalletOpen, walletModalVisible, compact, transitioning, onEligibleChange, onModalOpenChange,
}: Props) {
  const model = useTarotClaim(request, wallet, suspended);
  const [passkeyOpen, setPasskeyOpen] = useState(false);
  const chainId = request.testnet ? 11155111 : 1;
  const eligible = Boolean(model.status && !model.status.claimed && (model.status.config.enabled || model.backendPending));
  const offerPasskey = model.status?.passkeyEnabled === true && model.passkeyAvailable && supportsPasskeys();
  const pickerOpen = wallet.status === 'choosing' && !model.status?.claimed;
  useLayoutEffect(() => { onEligibleChange(eligible); }, [eligible, onEligibleChange]);
  useLayoutEffect(() => { onModalOpenChange?.(pickerOpen && !suspended); }, [pickerOpen, suspended, onModalOpenChange]);
  useLayoutEffect(() => () => { onModalOpenChange?.(false); }, [onModalOpenChange]);

  return <>
    {compact && eligible && !model.reauthenticationWallet && <div className="nfc-tarot-page__action nfc-claim-reveal">
      {passkeyOpen && model.status?.passkeyEnabled === true && model.status.config.contractAddress && !model.pending
        ? <Suspense fallback={<span role="status">Loading passkeys…</span>}>
          <ClaimChoices key={chainId + ':' + model.status.config.contractAddress} request={{ ...request, expectedCollection: model.status.config.contractAddress }}
            disabled={transitioning || model.coolingDown || suspended || walletModalVisible || headerWalletOpen}
            submit={model.submitPasskey} close={() => setPasskeyOpen(false)} />
        </Suspense> : model.transactionUrl ? <a className="nfc-claim-button nfc-claim-transaction" href={model.transactionUrl}
        target="_blank" rel="noopener noreferrer" inert={transitioning}>View transaction</a> :
        model.recipientForm ? <form className="nfc-claim-recipient" onSubmit={event => { event.preventDefault(); if (!transitioning) model.submitRecipient(); }}>
          <input type="text" value={model.recipient} onChange={event => model.setRecipient(event.target.value)}
            aria-label="Ethereum address or ENS name" placeholder="Address or ENS" autoFocus autoComplete="off"
            autoCapitalize="none" spellCheck={false} aria-invalid={Boolean(model.recipientError)}
            aria-describedby={model.recipientError ? 'nfc-recipient-error' : undefined}
            disabled={transitioning || model.pending || model.coolingDown || suspended || walletModalVisible} />
          <button type="submit" disabled={!model.recipientValid || transitioning || model.pending || model.loading || model.coolingDown || suspended || walletModalVisible}>OK</button>
          {offerPasskey && !model.pending && <button type="button" onClick={model.closeRecipient}>Back</button>}
        </form> : <button type="button" className="nfc-claim-button" onClick={transitioning ? undefined : model.claim}
        inert={transitioning} disabled={model.pending || model.loading || model.coolingDown || suspended || walletModalVisible}>
        {model.submitted ? 'Claiming…' : model.connecting ? 'Connecting…' : model.pending ? 'Confirm in wallet…' : model.coolingDown ? 'Please wait…' : 'Claim'}
      </button>}
      {!passkeyOpen && !model.pending && offerPasskey && <button type="button" className="nfc-claim-button nfc-passkey-secondary"
          disabled={transitioning || model.loading || model.coolingDown || suspended || walletModalVisible || headerWalletOpen}
          onClick={() => setPasskeyOpen(true)}>Claim with a passkey</button>}
      {model.walletProgress && <p className="nfc-claim-error" role="status">{model.walletProgress}</p>}
      {model.recipientError && <p id="nfc-recipient-error" className="nfc-claim-error" role="alert">{model.recipientError}</p>}
    </div>}
    {model.reauthenticationWallet && <div className="nfc-tarot-page__action">
      <Suspense fallback={<span role="status">Loading passkeys…</span>}>
        <ResumeClaim key={chainId + ':' + model.reauthenticationWallet} chainId={chainId} wallet={model.reauthenticationWallet} resume={model.resumePasskey} disabled={suspended || walletModalVisible || headerWalletOpen} />
      </Suspense>
    </div>}
    {model.claimedPasskeyWallet ? <a className="nfc-open-wallet" href={passkeyWalletHref(chainId, model.claimedPasskeyWallet)}>Open wallet</a> :
      (request.testnet || model.status?.passkeyEnabled) && model.status?.claimed && !model.reauthenticationWallet && <a className="nfc-open-wallet" href={passkeyWalletHref(chainId)}>Sign in to wallet</a>}
    <EthereumWalletPicker wallet={wallet} suspended={suspended} onClose={model.connecting ? model.cancel : wallet.cancel} />
  </>;
}
