import { PublicKey } from '@solana/web3.js';
import { DropsPanel } from '../../components/DropsPanel';
import { MintPanel, type MintPanelBoxMedia } from '../../components/MintPanel';
import { MiNotePackShowcasePreview } from '../../components/MiNotePackShowcasePreview';
import type { PrimaryMediaControls } from '../../components/MediaWithFallback';
import {
  isDropFamily,
  type FrontendDeploymentConfig
} from '../../config/deployment';
import type { UpcomingDropRouteConfig } from '../../lib/dropConfig';
import type { MintStats } from '../../types';
import type { useShopPurchaseActions } from '../purchase/useShopPurchaseActions';
import type { useShopPurchaseState } from '../purchase/useShopPurchaseState';

function renderMiNotePackShowcase(media: PrimaryMediaControls) {
  return <MiNotePackShowcasePreview media={media} />;
}

type ShopPurchaseSectionProps = Pick<ReturnType<typeof useShopPurchaseActions>,
  'minting'
  | 'discountMinting'
  | 'stripePaymentLoading'
  | 'successfulMintToken'
  | 'discountAvailable'
  | 'discountMaxQuantity'
  | 'handleMint'
  | 'handleDiscountMint'
  | 'handleStripePayment'
> & Pick<ReturnType<typeof useShopPurchaseState>,
  'mintStatsReady'
  | 'packStatusDropId'
  | 'packStatusBreakdown'
  | 'packStatusDisplayLabels'
> & {
  routeDrop: FrontendDeploymentConfig | null;
  upcomingDropRoute: UpcomingDropRouteConfig | null;
  upcomingMintPreviewMedia: MintPanelBoxMedia;
  mintPreviewMedia: MintPanelBoxMedia;
  effectiveMintStats: MintStats | undefined;
  routeStripeOnly: boolean | undefined;
  connectedWallet: string | undefined;
  publicKey: PublicKey | null;
  walletBusy: boolean;
  discountChecking?: boolean;
  retryDiscount?: () => void;
  walletActionBusy?: boolean;
  actionsBlocked?: boolean;
  revealActionBusy?: boolean;
  showToast: (message: string) => void;
  handleOpenNotify: () => void;
  routeStripePaymentVisible: boolean;
  routeStripePaymentPriceLabel: string | undefined;
  routeStripePaymentUnitAmountCents: number | null;
};
export function ShopPurchaseSection({
  minting,
  discountMinting,
  stripePaymentLoading,
  successfulMintToken,
  discountAvailable,
  discountChecking,
  retryDiscount,
  discountMaxQuantity,
  handleMint,
  handleDiscountMint,
  handleStripePayment,
  mintStatsReady,
  packStatusDropId,
  packStatusBreakdown,
  packStatusDisplayLabels,
  routeDrop,
  upcomingDropRoute,
  upcomingMintPreviewMedia,
  mintPreviewMedia,
  effectiveMintStats,
  routeStripeOnly,
  connectedWallet,
  publicKey,
  walletBusy,
  walletActionBusy = false,
  actionsBlocked = false,
  revealActionBusy = false,
  showToast,
  handleOpenNotify,
  routeStripePaymentVisible,
  routeStripePaymentPriceLabel,
  routeStripePaymentUnitAmountCents,
}: ShopPurchaseSectionProps) {
  const showMiNotePackShowcase = upcomingDropRoute?.dropFamily === 'mi_note_cards' || isDropFamily(routeDrop || undefined, 'mi_note_cards');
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
          onClick: handleOpenNotify,
        }),
      }}
    />
  ) : !routeDrop ? (
    <DropsPanel />
  ) : (
    <MintPanel
      mode="purchase"
      stats={effectiveMintStats}
      statsReady={mintStatsReady}
      onMint={handleMint}
      walletActionBusy={walletActionBusy}
      actionsBlocked={actionsBlocked}
      revealActionBusy={revealActionBusy}
      solanaMintVisible={!routeStripeOnly}
      busy={minting}
      onError={showToast}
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
      discountAvailable={!routeStripeOnly && discountAvailable}
      discountChecking={discountChecking}
      retryDiscount={retryDiscount}
      discountMaxQuantity={!routeStripeOnly && connectedWallet && publicKey ? discountMaxQuantity : undefined}
      onDiscountMint={routeStripeOnly ? undefined : handleDiscountMint}
      discountBusy={discountMinting || minting || walletBusy}
      onStripePaymentClick={handleStripePayment}
      stripePaymentVisible={routeStripePaymentVisible}
      stripePaymentBusy={stripePaymentLoading}
      stripePaymentPriceLabel={routeStripePaymentPriceLabel}
      stripePaymentUnitAmountCents={routeStripePaymentUnitAmountCents ?? undefined}
      mintSelection={routeDrop.mintSelection}
      successfulMintToken={successfulMintToken}
      onNotifyNextDrops={handleOpenNotify}
      showPackStatusInfo={Boolean(packStatusDropId)}
      packStatusBreakdown={packStatusBreakdown ?? undefined}
      packStatusDisplayLabels={packStatusDisplayLabels ?? undefined}
    />
  ));
}
