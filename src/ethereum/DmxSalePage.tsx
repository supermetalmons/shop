import { lazy, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { DMX_SALE_MAX_REMAINING } from '../../shared/ethereum/dmxSale';
import { isDmxStripeSessionId } from '../../shared/ethereum/dmxStripe';
import { formatEtherAmount } from '../../shared/ethereum/protocol';
import { LazyRoute } from '../components/LazyRoute';
import { MintPanelAvailability, MintPanelFrame, MintPanelPurchaseFooter, MintPanelTitle, MintQuantityControl } from '../components/MintPanel';
import { MintPanelActions } from '../components/MintPanelActions';
import { dmxCover as cover } from '../shop/products';
import { currentDmxGuestSubject } from '../lib/dmxGuestSession';
import { canRestoreFocus } from '../lib/focusTrap';
import { watchPurchaseDeparture } from '../navigation';
import { loadDmxSaleRoute } from '../shop/productPages';
import { formatStripeUsdAmountCents } from '../shop/purchase/useMintPanelForm';
import { DmxVendingPreview } from './DmxVendingPreview';
import { advanceDmxSaleQueue, captureDmxMintWallet, idleDmxQueue, type DmxSaleIntent, type DmxSaleQueue } from './dmxSaleIntent';
import { dmxSaleControls, dmxSaleOffer, type DmxSalePageProps, type DmxSalePresentation } from './dmxSalePresentation';

const DmxSaleRuntime = lazy(loadDmxSaleRoute);
const formId = 'dmx-sale-mint';
const inactive = () => {};

function useReportBusy(notify: ((busy: boolean) => void) | undefined, busy: boolean) {
  useLayoutEffect(() => { notify?.(busy); }, [notify, busy]);
  useLayoutEffect(() => () => { notify?.(false); }, [notify]);
}

function useDmxSaleQueue({ wallet, blocked, suspended, showToast, purchaseNotices }: DmxSalePageProps) {
  const showPurchaseError = purchaseNotices?.showPurchaseError ?? showToast;
  const [queue, setQueue] = useState<DmxSaleQueue>(idleDmxQueue);
  const current = useRef(queue);
  const replace = useCallback((expected: DmxSaleQueue, next: DmxSaleQueue) => {
    if (current.current !== expected || next === expected) return false;
    current.current = next;
    setQueue(next);
    return true;
  }, []);
  const takeQueuedIntent = useCallback((intent: DmxSaleIntent) => replace(intent, idleDmxQueue), [replace]);
  const pendingIntent = queue.kind === 'idle' ? null : queue;
  useLayoutEffect(() => {
    if (!pendingIntent) return;
    return watchPurchaseDeparture(() => takeQueuedIntent(pendingIntent)).dispose;
  }, [pendingIntent, takeQueuedIntent]);
  useLayoutEffect(() => {
    if (!pendingIntent) return;
    const { next, error } = advanceDmxSaleQueue(pendingIntent, wallet, blocked || suspended);
    if (replace(pendingIntent, next) && error) showPurchaseError(error);
  }, [pendingIntent, wallet.address, wallet.provider, wallet.status, wallet.error, blocked, suspended, replace, showPurchaseError]);
  return { pendingIntent, takeQueuedIntent, enqueue: (intent: DmxSaleIntent) => replace(idleDmxQueue, intent) };
}

function useDmxSaleShell(props: DmxSalePageProps) {
  const { chainId, wallet, suspended, blocked, onWalletBusyChange, onStripeBusyChange } = props;
  const [selectedQuantity, setQuantity] = useState(1);
  const [purchaseAttention, setPurchaseAttention] = useState(0);
  const [presentation, setPresentation] = useState<DmxSalePresentation | null>(null);
  const { pendingIntent, takeQueuedIntent, enqueue } = useDmxSaleQueue(props);
  const recoveryOpener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (presentation?.recovering) return;
    const opener = recoveryOpener.current;
    recoveryOpener.current = null;
    if (opener && presentation && !presentation.vending.reveal && document.activeElement === document.body && canRestoreFocus(opener)) {
      opener.focus({preventScroll: true});
    }
  }, [presentation?.recovering]);
  const stripeBusy = pendingIntent?.kind === 'checkout' || Boolean(presentation?.stripeBusy);
  useReportBusy(onWalletBusyChange, presentation?.walletMutationPending ?? false);
  useReportBusy(onStripeBusyChange, stripeBusy);

  const config = presentation?.config ?? props.config;
  const configError = presentation?.configError ?? props.configError ?? false;
  const offer = dmxSaleOffer(chainId, config, configError, selectedQuantity);
  const { quantity, unitPriceWei } = offer;
  const saleControls = presentation?.controls ?? dmxSaleControls(offer, wallet);
  const returnParams = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  const awaitingReturn = !presentation && returnParams.get('stripe_checkout') === 'success' &&
    isDmxStripeSessionId(returnParams.get('session_id')?.trim(), chainId);
  const interactionBlocked = blocked || suspended || awaitingReturn || Boolean(pendingIntent);
  const controls = interactionBlocked
    ? { ...saleControls, disabled: true, actionDisabled: true, checkoutDisabled: true, showPurchaseAttention: false }
    : saleControls;
  const { mintAction, unitAmountCents, actionDisabled, checkoutDisabled } = controls;
  const selection = presentation?.selection?.quantity === quantity ? presentation.selection : undefined;
  const start = (kind: DmxSaleIntent['kind'], opener: HTMLElement | null = null) => {
    if (kind === 'mint' ? actionDisabled : checkoutDisabled) return;
    setPurchaseAttention(0);
    const intent: DmxSaleIntent = kind === 'mint'
      ? { kind, mintAction, chainId, quantity, priceWei: unitPriceWei, selection, config, wallet: captureDmxMintWallet(wallet), opener }
      : { kind, quantity, unitAmountCents, config, authSubject: currentDmxGuestSubject() };
    if (kind === 'mint' && mintAction === 'recover') recoveryOpener.current = opener;
    if (presentation) presentation.start(intent);
    else enqueue(intent);
  };

  return {
    runtime: { selectedQuantity, pendingIntent, takeQueuedIntent, onPresentation: setPresentation },
    panel: {
      offer, controls, presentation, selection, stripeBusy, suspended: suspended || wallet.status === 'choosing',
      purchaseAttention, setPurchaseAttention, setQuantity, start,
    },
  };
}

function DmxSaleShell(props: DmxSalePageProps) {
  const { panel, runtime } = useDmxSaleShell(props);
  return <>
    <div className="drop-page-frame drop-page-frame--active">
      {props.header}
      <DmxMintPanel sale={panel} />
    </div>
    <LazyRoute recoveryBlocked={props.recoveryBlocked}>
      <DmxSaleRuntime {...props} {...runtime} />
    </LazyRoute>
  </>;
}

export default function DmxSalePage(props: DmxSalePageProps) {
  return <DmxSaleShell key={props.chainId} {...props} />;
}

export function DmxMintPanel({ sale }: { sale?: ReturnType<typeof useDmxSaleShell>['panel'] }) {
  const {
    offer = dmxSaleOffer(1, undefined), controls = dmxSaleControls(offer, { ready: false, status: 'disconnected' }),
    presentation, selection, stripeBusy = false, suspended, purchaseAttention = 0,
    setPurchaseAttention = inactive, setQuantity = inactive, start = inactive,
  } = sale ?? {};
  const { max, showControls, quantity, unitPriceWei, status, config } = offer;
  const { disabled, actionDisabled, checkoutDisabled, showPurchaseAttention, unitAmountCents } = controls;
  const label = `${quantity} ${quantity === 1 ? 'card' : 'cards'}`;
  const discount = selection?.discount;
  const pendingMints = selection?.pending ?? [];
  return <MintPanelFrame ariaLabel={`${cover.title} mint`} quantity={1} quantityLabel={cover.title}
    previewContent={<DmxVendingPreview quantity={quantity} reveal={presentation?.vending.reveal ?? null}
      renderReveal={presentation?.vending.renderReveal} suspended={suspended || presentation?.recovering}
      onDismissStart={() => setQuantity(1)} onClose={presentation?.vending.onClose ?? inactive}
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
        showStripePaymentButton={controls.showStripePaymentButton}
        showMintButton stripePaymentPending={stripeBusy}
        stopStripeRedirect={presentation?.stopStripeRedirect}
        stripePaymentDisabled={checkoutDisabled}
        attentionToken={showPurchaseAttention ? purchaseAttention : 0}
        onAttentionEnd={token => setPurchaseAttention(current => current === token ? 0 : current)}
        submitBusy={Boolean(presentation?.actionPending || presentation?.recovering)}
        busyLabel={presentation?.recovering ? 'Checking…' : undefined} disabled={actionDisabled} useDiscountMint={Boolean(discount)} showQuantitySlider={false}
        actionLabel={controls.actionLabel}
        quantityLabel={label} currencyLabel="ETH" totalPriceLabel={formatEtherAmount(BigInt(unitPriceWei) * BigInt(quantity), 18)}
        totalDiscountPriceLabel={discount ? formatEtherAmount(BigInt(discount.unitPriceWei) * BigInt(quantity), 18) : ''}
        showPrice={controls.showPrice}
        stripePaymentDisplayPriceLabel={formatStripeUsdAmountCents(unitAmountCents * quantity)}
        onStripePayment={async () => start('checkout')} />}
    />
    {presentation?.confirmPreviousMint && <div className="dmx-mint-review" role="alert">
      <span title={pendingMints.join('\n')}>An earlier mint could still go through. Check your wallet for {pendingMints.map(hash => hash.slice(0, 8) + '…' + hash.slice(-6)).join(', ')}.</span>
      <button type="button" disabled={disabled} onClick={presentation.confirmPreviousMint}>I checked my wallet</button>
    </div>}
  </MintPanelFrame>;
}
