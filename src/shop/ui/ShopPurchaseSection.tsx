import type { PublicKey } from '@solana/web3.js';
import { DropsPanel } from '../../components/DropsPanel';
import { MintPanel } from '../../components/MintPanel';
import { MiNotePackShowcasePreview } from '../../components/MiNotePackShowcasePreview';
import type { PrimaryMediaControls } from '../../components/MediaWithFallback';
import { isDropFamily } from '../../config/deployment';
import { initialMintStats } from '../../lib/mintSelection';
import type { purchaseDisplay } from '../purchase/media';
import type { MintStats } from '../../types';
import type { useShopPurchaseActions } from '../purchase/useShopPurchaseActions';
import type { useShopPurchaseState } from '../purchase/useShopPurchaseState';

function renderMiNotePackShowcase(media: PrimaryMediaControls) {
  return <MiNotePackShowcasePreview media={media} />;
}

type PurchaseControls = Pick<ReturnType<typeof useShopPurchaseActions>,
  'minting'
  | 'discountMinting'
  | 'stripePaymentBusy'
  | 'successfulMintToken'
  | 'discountAvailable'
  | 'discountMaxQuantity'
  | 'handleMint'
  | 'handleDiscountMint'
  | 'handleStripePayment'
> & Pick<ReturnType<typeof useShopPurchaseState>,
  'mintStatsReady'
  | 'packStatusBreakdown'
> & {
  effectiveMintStats: MintStats | undefined;
  connectedWallet: string | undefined;
  publicKey: PublicKey | null;
  walletBusy: boolean;
  stopStripeRedirect?: () => void;
  discountChecking?: boolean;
  walletActionBusy?: boolean;
  actionsBlocked?: boolean;
  revealActionBusy?: boolean;
  showToast: (message: string) => void;
  handleOpenNotify: () => void;
};

type ShopPurchaseSectionProps = ReturnType<typeof purchaseDisplay> & (PurchaseControls | { pending: true });

const inactive = () => {};

export function ShopPurchaseSection(props: ShopPurchaseSectionProps) {
  const {
    routeDrop, upcomingDropRoute, upcomingMintPreviewMedia, mintPreviewMedia, routeStripeOnly,
    packStatusDropId, packStatusDisplayLabels,
    routeStripePaymentVisible, routeStripePaymentUnitAmountCents,
  } = props;
  const controls = 'pending' in props ? undefined : props;
  const showMiNotePackShowcase = controls && (upcomingDropRoute?.dropFamily === 'mi_note_cards' || isDropFamily(routeDrop || undefined, 'mi_note_cards'));
  return (!routeDrop && upcomingDropRoute ? (
    <MintPanel
      mode="announcement"
      title={upcomingDropRoute.title}
      boxMedia={upcomingMintPreviewMedia}
      renderPreviewPrimary={showMiNotePackShowcase ? renderMiNotePackShowcase : undefined}
      previewPrimaryKey={showMiNotePackShowcase ? 'mi-note-cards-showcase' : undefined}
      boxNamePrefix={upcomingDropRoute.boxNamePrefix}
      dropId={upcomingDropRoute.dropFamily}
      terminalAction={{
        statusText: upcomingDropRoute.statusText || 'Soon',
        ...(upcomingDropRoute.externalAction ?? {
          buttonText: 'Notify Me',
          onClick: controls?.handleOpenNotify ?? inactive,
        }),
      }}
    />
  ) : !routeDrop ? (
    <DropsPanel />
  ) : (
    <MintPanel
      mode="purchase"
      stats={controls ? controls.effectiveMintStats : initialMintStats(routeDrop)}
      statsReady={controls?.mintStatsReady ?? Boolean(routeDrop.forceSoldOut)}
      onMint={controls?.handleMint ?? inactive}
      walletActionBusy={controls?.walletActionBusy}
      actionsBlocked={controls?.actionsBlocked}
      revealActionBusy={controls?.revealActionBusy}
      solanaMintVisible={!routeStripeOnly}
      busy={controls?.minting ?? false}
      onError={controls?.showToast}
      title={routeDrop.displayName || routeDrop.collectionName}
      boxMedia={mintPreviewMedia}
      renderPreviewPrimary={showMiNotePackShowcase ? renderMiNotePackShowcase : undefined}
      previewPrimaryKey={showMiNotePackShowcase ? 'mi-note-cards-showcase' : undefined}
      boxNamePrefix={routeDrop.namePrefix}
      dropId={routeDrop.dropId}
      receiptPoolId={routeDrop.receiptPoolId}
      priceSol={routeDrop.priceSol}
      discountPriceSol={routeDrop.discountPriceSol}
      maxSupply={routeDrop.maxSupply}
      maxPerTx={routeDrop.maxPerTx}
      discountAvailable={!routeStripeOnly && controls?.discountAvailable}
      discountChecking={controls?.discountChecking}
      discountMaxQuantity={!routeStripeOnly && controls?.connectedWallet && controls.publicKey ? controls.discountMaxQuantity : undefined}
      onDiscountMint={routeStripeOnly ? undefined : controls?.handleDiscountMint}
      discountBusy={controls && (controls.discountMinting || controls.minting || controls.walletBusy)}
      onStripePaymentClick={controls?.handleStripePayment ?? inactive}
      stripePaymentVisible={routeStripePaymentVisible}
      stripePaymentBusy={controls?.stripePaymentBusy}
      stopStripeRedirect={controls?.stopStripeRedirect}
      stripePaymentUnitAmountCents={routeStripePaymentUnitAmountCents ?? undefined}
      mintSelection={routeDrop.mintSelection}
      successfulMintToken={controls?.successfulMintToken}
      onNotifyNextDrops={controls?.handleOpenNotify ?? inactive}
      showPackStatusInfo={Boolean(packStatusDropId)}
      packStatusBreakdown={controls?.packStatusBreakdown ?? undefined}
      packStatusDisplayLabels={packStatusDisplayLabels ?? undefined}
    />
  ));
}
