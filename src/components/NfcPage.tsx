import { lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import type { TarotRequest } from '../../shared/ethereum/tarot';
import type { NfcLink } from '../ethereum/tarotLink';
import type { EthereumWallet } from '../ethereum/useEthereumWallet';
import { useTarotCardTransition } from '../hooks/useTarotCardTransition';
import { loadTarotClaim } from '../shop/productPages';
import { LazyRoute } from './LazyRoute';
import { NfcClaimPage } from './NfcClaimPage';
import { NfcTarotCard } from './NfcTarotCard';

const TarotClaimRuntime = lazy(loadTarotClaim);

type Props = {
  link: NfcLink; wallet: EthereumWallet; header?: ReactNode; suspended?: boolean; headerWalletOpen?: boolean;
  onModalOpenChange?: (open: boolean) => void;
  recoveryBlocked?: boolean;
};

function TarotCardPage({
  tokenId, request, wallet, header, suspended = false, headerWalletOpen = false, onModalOpenChange, recoveryBlocked,
}: Omit<Props, 'link'> & { tokenId: number; request?: TarotRequest }) {
  const [eligible, setEligible] = useState(false);
  const { visible: walletModalVisible } = useWalletModal();
  const pickerOpen = Boolean(request && wallet.status === 'choosing');
  const { cardRef, artworkRef, receiptRef, receiptState, compact, transitioning, animateCard } =
    useTarotCardTransition(eligible, suspended || walletModalVisible || pickerOpen || headerWalletOpen);
  const initialScrollPending = useRef(true);
  useEffect(() => {
    if (walletModalVisible || pickerOpen || headerWalletOpen || !initialScrollPending.current) return;
    const frame = requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0 });
      initialScrollPending.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [walletModalVisible, pickerOpen, headerWalletOpen]);

  return <>
    {header}
    <main className={`nfc-claim-page nfc-tarot-page${compact ? '' : ' nfc-claim-page--artwork'}${transitioning ? ' nfc-claim-page--entering' : ''}`}
      aria-label={compact ? 'NFC claim' : 'Tarot card'}>
      {compact && <h1 className="nfc-claim-page__title nfc-claim-reveal">You got 2 NFTs:</h1>}
      <ul className="nfc-claim-nfts" aria-label={compact ? 'Your NFTs' : undefined} role={compact ? 'list' : 'presentation'}>
        <li className="nfc-claim-nft" role={compact ? undefined : 'presentation'}>
          <NfcTarotCard tokenId={tokenId} cardRef={cardRef} artworkRef={artworkRef} animate={animateCard} />
          {compact && <div className="nfc-claim-nft__copy nfc-claim-reveal"><h2>Mutating Card #{tokenId}</h2><p>Evolve it and get it physically delivered when you’re ready.</p></div>}
        </li>
        {eligible && <li className="nfc-claim-nft nfc-claim-reveal" hidden={!compact}>
          <img ref={receiptRef} className="nfc-claim-nft__image--certificate nfc-tarot-receipt"
            data-ready={receiptState === 'ready'} hidden={receiptState === 'failed'}
            src={`https://cdn.lil.org/nft/dmx/receipts/${tokenId}.webp`}
            alt="NFC Card Receipt" width={1400} height={1400} style={{ aspectRatio: '1 / 1' }}
            loading="eager" decoding="async" draggable={false} referrerPolicy="no-referrer" />
          {receiptState === 'failed' && <span className="nfc-claim-nft__image--certificate nfc-tarot-receipt__fallback">
            Receipt image unavailable
          </span>}
          <div className="nfc-claim-nft__copy"><h2>NFC Card Receipt #{tokenId}</h2><p>Proves the authenticity of the physical card you just scanned.</p></div>
        </li>}
      </ul>
      {request && <LazyRoute recoveryBlocked={recoveryBlocked}>
        <TarotClaimRuntime request={request} wallet={wallet} suspended={suspended}
          headerWalletOpen={headerWalletOpen} walletModalVisible={walletModalVisible} compact={compact} transitioning={transitioning}
          onEligibleChange={setEligible} onModalOpenChange={onModalOpenChange} />
      </LazyRoute>}
    </main>
  </>;
}

export function NfcPage({ link, ...props }: Props) {
  if (link.kind === 'placeholder') return <>{props.header}<NfcClaimPage /></>;
  if (link.kind === 'invalid') return <>{props.header}<main className="nfc-claim-page" aria-label="NFC claim">
    <p className="nfc-claim-error" role="alert">This Tarot claim link is invalid.</p>
  </main></>;
  if (link.kind === 'artwork') return <TarotCardPage key={link.key} {...props} tokenId={link.tokenId} />;
  return <TarotCardPage key={link.key} {...props} request={link.request} tokenId={link.request.tokenId} />;
}
