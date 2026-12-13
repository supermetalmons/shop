import { lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DMX_SALE_MAX_REMAINING } from '../../shared/ethereum/dmxSale';
import { dmxStripeNetwork, isDmxStripeSessionId } from '../../shared/ethereum/dmxStripe';
import { formatEtherAmount } from '../../shared/ethereum/protocol';
import { LazyRoute } from '../components/LazyRoute';
import { MintPanelAvailability, MintPanelFrame, MintPanelPurchaseFooter, MintPanelTitle, MintQuantityControl } from '../components/MintPanel';
import { MintPanelActions } from '../components/MintPanelActions';
import { resolveUpcomingDropRouteByPath } from '../lib/dropConfig';
import { currentDmxGuestSubject } from '../lib/dmxGuestSession';
import { canRestoreFocus } from '../lib/focusTrap';
import { loadDmxSaleRoute } from '../shop/productPages';
import { DmxVendingPreview } from './DmxVendingPreview';
import { dmxSaleOffer, type DmxSaleIntent, type DmxSalePageProps, type DmxSalePresentation } from './dmxSalePresentation';

const DmxSaleRuntime = lazy(loadDmxSaleRoute);
const cover = resolveUpcomingDropRouteByPath('/divination_machina_x')!;
const formId = 'dmx-sale-mint';
const closeIdlePreview = () => {};

function DmxSaleShell(props: DmxSalePageProps) {
  const { chainId, header, wallet, suspended, blocked, onWalletBusyChange } = props;
  const [selectedQuantity, setQuantity] = useState(1);
  const [purchaseAttention, setPurchaseAttention] = useState(0);
  const [presentation, setPresentation] = useState<DmxSalePresentation | null>(null);
  const [pendingIntent, setPendingIntent] = useState<DmxSaleIntent | null>(null);
  const pending = useRef<DmxSaleIntent | null>(null);
  const pendingConnectionStarted = useRef(false);
  const recoveryOpener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (presentation?.recovering) return;
    const opener = recoveryOpener.current;
    recoveryOpener.current = null;
    if (opener && presentation && !presentation.vending.reveal && document.activeElement === document.body && canRestoreFocus(opener)) {
      opener.focus({preventScroll: true});
    }
  }, [presentation?.recovering]);
  const onIntentHandled = useCallback((intent: DmxSaleIntent) => {
    if (pending.current !== intent) return false;
    pending.current = null;
    pendingConnectionStarted.current = false;
    setPendingIntent(null);
    return true;
  }, []);
  useEffect(() => {
    const cancel = () => {
      if (pending.current) onIntentHandled(pending.current);
    };
    window.addEventListener('pagehide', cancel);
    return () => window.removeEventListener('pagehide', cancel);
  }, [onIntentHandled]);
  useLayoutEffect(() => {
    if (!pendingIntent || pending.current !== pendingIntent) return;
    if (pendingIntent.kind === 'mint' && (wallet.status === 'connecting' || wallet.status === 'choosing')) {
      pendingConnectionStarted.current = true;
    }
    const connectionCancelled = pendingIntent.kind === 'mint' && pendingConnectionStarted.current && wallet.status === 'disconnected';
    const walletChanged = pendingIntent.kind === 'mint' && pendingIntent.wallet.address &&
      (wallet.address !== pendingIntent.wallet.address || wallet.provider !== pendingIntent.wallet.provider);
    if (blocked || suspended || walletChanged || connectionCancelled) {
      onIntentHandled(pendingIntent);
      if (walletChanged) props.showToast('Your Ethereum wallet changed. Try again.');
      else if (connectionCancelled) props.showToast(wallet.error ?? 'Wallet connection was cancelled. Try again when you’re ready.');
    } else if (pendingIntent.kind === 'mint' && !pendingIntent.wallet.address &&
      wallet.status === 'connected' && wallet.address && wallet.provider) {
      const boundIntent = { ...pendingIntent, wallet: { address: wallet.address, provider: wallet.provider } };
      pending.current = boundIntent;
      setPendingIntent(boundIntent);
    }
  }, [blocked, suspended, wallet.address, wallet.provider, wallet.status, wallet.error, pendingIntent, onIntentHandled, props.showToast]);
  const walletMutationPending = presentation?.walletMutationPending ?? false;
  useLayoutEffect(() => { onWalletBusyChange?.(walletMutationPending); }, [onWalletBusyChange, walletMutationPending]);
  useLayoutEffect(() => () => { onWalletBusyChange?.(false); }, [onWalletBusyChange]);

  const config = presentation?.config ?? props.config;
  const configError = presentation?.configError ?? props.configError ?? false;
  const { max, showControls, quantity, unitPriceWei, openingQuote, testnet, saleAvailable, status } =
    dmxSaleOffer(chainId, config, configError, selectedQuantity);
  const returnParams = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  const awaitingReturn = !presentation && returnParams.get('stripe_checkout') === 'success' &&
    isDmxStripeSessionId(returnParams.get('session_id')?.trim(), chainId);
  const interactionBlocked = blocked || suspended || awaitingReturn || Boolean(pendingIntent);
  const disabled = interactionBlocked || (presentation?.disabled ?? !saleAvailable);
  const actionDisabled = interactionBlocked || (presentation?.actionDisabled ?? disabled);
  const checkoutDisabled = interactionBlocked ||
    (presentation?.checkoutDisabled ?? (disabled || !openingQuote && !config?.stripeCheckout?.enabled));
  const showPurchaseAttention = !interactionBlocked && (presentation?.showPurchaseAttention ??
    (wallet.status !== 'choosing' && (saleAvailable && !actionDisabled || !checkoutDisabled)));
  const unitAmountCents = presentation?.unitAmountCents ?? config?.stripeCheckout?.unitAmountCents ?? dmxStripeNetwork(chainId).unitAmountCentsDefault;
  const label = `${quantity} ${quantity === 1 ? 'card' : 'cards'}`;
  const offers = presentation?.offers;
  const selection = offers?.selection?.quantity === quantity ? offers.selection : undefined;
  const discount = selection?.discount;
  const pendingMints = selection?.pending ?? [];
  const smaller = offers?.smaller;
  const start = (kind: DmxSaleIntent['kind'], opener: HTMLElement | null = null) => {
    if (pending.current || (kind === 'mint' ? actionDisabled : checkoutDisabled)) return;
    setPurchaseAttention(0);
    const intent: DmxSaleIntent = { kind, mintAction: presentation?.mintAction ?? 'mint', quantity, priceWei: unitPriceWei, selection, unitAmountCents, config,
      wallet: { address: wallet.address, provider: wallet.provider }, authSubject: currentDmxGuestSubject(), opener };
    if (kind === 'mint' && intent.mintAction === 'recover') recoveryOpener.current = opener;
    if (presentation) presentation.start(intent);
    else {
      pending.current = intent;
      pendingConnectionStarted.current = kind === 'mint' && (wallet.status === 'connecting' || wallet.status === 'choosing');
      setPendingIntent(intent);
    }
  };

  return <>
    <div className="drop-page-frame drop-page-frame--active">
      {header}
      <MintPanelFrame ariaLabel="Divination Machina X mint" quantity={1} quantityLabel="Divination Machina X"
        previewContent={<DmxVendingPreview quantity={quantity} reveal={presentation?.vending.reveal ?? null}
          renderReveal={presentation?.vending.renderReveal} suspended={suspended || wallet.status === 'choosing' || presentation?.recovering}
          onDismissStart={() => setQuantity(1)} onClose={presentation?.vending.onClose ?? closeIdlePreview}
          onPreviewClick={showPurchaseAttention ? () => setPurchaseAttention(token => token + 1) : undefined} />}
        boxMedia={{ imageSrc: cover.previewImageUrl, aspectRatio: cover.previewAspectRatio }}>
        <MintPanelPurchaseFooter hasControls={showControls}
          info={<>
            <MintPanelTitle title={cover.title} />
            {status ? <div className="mint-panel__remaining">{status}</div>
              : <MintPanelAvailability remaining={config?.remaining} total={DMX_SALE_MAX_REMAINING} showTotal={false} />}
          </>}
          controls={<form id={formId} className={showControls ? 'mint-panel__slider' : 'mint-panel__slider mint-panel__slider--hidden'}
            onSubmit={event => {
              event.preventDefault();
              start('mint', (event.nativeEvent as SubmitEvent).submitter ?? null);
            }}>
            {showControls && <MintQuantityControl quantity={quantity} max={max} quantityLabel={label} disabled={disabled || max === 1} onChange={setQuantity} />}
          </form>}
          actions={<MintPanelActions formId={formId}
            showStripePaymentButton={presentation?.showStripePaymentButton ?? (openingQuote || testnet || Boolean(config?.stripeCheckout?.enabled && saleAvailable))}
            showMintButton stripePaymentPending={pendingIntent?.kind === 'checkout' || Boolean(presentation?.stripeBusy)}
            stripePaymentDisabled={checkoutDisabled}
            attentionToken={showPurchaseAttention ? purchaseAttention : 0}
            onAttentionEnd={token => setPurchaseAttention(current => current === token ? 0 : current)}
            submitBusy={pendingIntent?.kind === 'mint' || Boolean(presentation?.actionPending || presentation?.recovering)}
            busyLabel={presentation?.recovering ? 'Checking…' : undefined} disabled={actionDisabled} useDiscountMint={Boolean(discount)} showQuantitySlider={false}
            actionLabel={presentation?.actionLabel}
            quantityLabel={label} currencyLabel="ETH" totalPriceLabel={formatEtherAmount(BigInt(unitPriceWei) * BigInt(quantity), 18)}
            totalDiscountPriceLabel={discount ? formatEtherAmount(BigInt(discount.unitPriceWei) * BigInt(quantity), 18) : ''}
            showPrice={presentation?.showPrice ?? ((openingQuote || Boolean(config?.controllerAddress)) && unitPriceWei !== '0')}
            stripePaymentDisplayPriceLabel={new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(unitAmountCents * quantity / 100)}
            onStripePayment={async () => start('checkout')} />}
        />
        {offers && (offers.regular || offers.error || !selection || discount || smaller || pendingMints.length > 0 || offers.exhausted) &&
          <div className="dmx-mint-offers" aria-live="polite">
            {offers.regular ? <span>Regular ETH price selected</span> : offers.error
              ? <><span>Couldn’t check your discount.</span><button type="button" disabled={disabled} onClick={offers.retry}>Retry</button></>
              : !selection ? <span>Checking your mint discount…</span> : <>
                <span>{selection.allowanceLeft} discounted {selection.allowanceLeft === 1 ? 'mint' : 'mints'} left for this wallet
                  {pendingMints.length > 0 && ` · ${pendingMints.length} pending`}</span>
                {offers.review && <>
                  <span title={pendingMints.join('\n')}>An earlier mint could still go through. Check your wallet for {pendingMints.map(hash => hash.slice(0, 8) + '…' + hash.slice(-6)).join(', ')}.</span>
                  <button type="button" disabled={disabled} onClick={offers.review}>I checked my wallet</button>
                </>}
                {smaller && <button type="button" disabled={disabled} onClick={() => setQuantity(smaller.maxQuantity)}>
                  Select {smaller.maxQuantity} at {formatEtherAmount(BigInt(smaller.unitPriceWei), 18)} ETH each
                </button>}
              </>}
            {(offers.regular || offers.error || !selection || discount || pendingMints.length > 0) &&
              <button type="button" disabled={disabled} onClick={offers.toggle}>{offers.regular ? 'Check discount' : 'Use regular price'}</button>}
          </div>}
      </MintPanelFrame>
    </div>
    <LazyRoute recoveryBlocked={props.recoveryBlocked}>
      <DmxSaleRuntime {...props} selectedQuantity={selectedQuantity} pendingIntent={pendingIntent}
        onIntentHandled={onIntentHandled} onPresentation={setPresentation} />
    </LazyRoute>
  </>;
}

export default function DmxSalePage(props: DmxSalePageProps) {
  return <DmxSaleShell key={props.chainId} {...props} />;
}
