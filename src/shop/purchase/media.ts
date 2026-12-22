import type { StorefrontProduct } from '../products';
import type { UpcomingDropRouteConfig } from '../../lib/dropConfig';
import { dropAssetLabel } from '../../../shared/dropLabels';
import { isPackStatusSupportedDropId, normalizePackStatusAmount } from '../../../shared/packStatus';
import {
  classifyStripeCheckoutKind, stripeCheckoutModeForDrop,
  STRIPE_TEST_UNIT_AMOUNT_CENTS_DEFAULT,
  resolveStripeCheckoutUnitAmountCents,
} from '../../../shared/stripeCheckoutCore';
import type { MintPanelBoxMedia } from '../../components/MintPanel';
import type { FrontendDeploymentConfig } from '../../config/deployment';
import { dropPolicy, mintPanelPreview } from '../../config/dropsExtraContent';
import {
  CARD_NFT_2_PACK_COMPACT_VIDEO_SCALE,
  CARD_NFT_2_PACK_VIDEO_ASPECT_RATIO,
  CARD_NFT_2_PACK_VIDEO_POSTER_URL,
  CARD_NFT_2_PACK_VIDEO_SCALE,
  CARD_NFT_2_PACK_VIDEO_SOURCES,
  CARD_NFT_2_PACK_WEBM_FIRST_VIDEO_SOURCES,
} from '../../lib/cardNft2Packs';
import type { InventoryPreviewVideo, PreviewVideoSource } from '../../types';

export type CardNft2PackVideoSources = readonly PreviewVideoSource[];

export function cardNft2PackVideoSourcesForBrowser(): CardNft2PackVideoSources {
  if (typeof document === 'undefined') return CARD_NFT_2_PACK_VIDEO_SOURCES;
  const video = document.createElement('video');
  return video.canPlayType(CARD_NFT_2_PACK_VIDEO_SOURCES[0].type)
    ? CARD_NFT_2_PACK_VIDEO_SOURCES
    : CARD_NFT_2_PACK_WEBM_FIRST_VIDEO_SOURCES;
}

export function createCardNft2PackInventoryPreviewVideo(sources: CardNft2PackVideoSources): InventoryPreviewVideo {
  return {
    sources,
    posterSrc: CARD_NFT_2_PACK_VIDEO_POSTER_URL,
  };
}

function resolveMintPreviewMedia(
  media: MintPanelBoxMedia,
  usesCardNft2Video: boolean,
  cardNft2PackVideoSources: CardNft2PackVideoSources,
): MintPanelBoxMedia {
  if (!usesCardNft2Video) return media;

  return {
    ...media,
    imageSrc: CARD_NFT_2_PACK_VIDEO_POSTER_URL,
    videoSources: cardNft2PackVideoSources,
    videoPosterSrc: CARD_NFT_2_PACK_VIDEO_POSTER_URL,
    mediaScale: CARD_NFT_2_PACK_VIDEO_SCALE,
    compactMediaScale: CARD_NFT_2_PACK_COMPACT_VIDEO_SCALE,
    aspectRatio: CARD_NFT_2_PACK_VIDEO_ASPECT_RATIO,
  };
}

export function purchaseDisplay(
  routeDrop: FrontendDeploymentConfig | null,
  upcomingDropRoute: UpcomingDropRouteConfig | null,
  cardNft2PackVideoSources: CardNft2PackVideoSources,
) {
  const showPackStatus = routeDrop?.solanaCluster === 'mainnet-beta' &&
    isPackStatusSupportedDropId(routeDrop.dropId) && normalizePackStatusAmount(routeDrop.itemsPerBox) > 0;
  const packStatusDisplayLabels = showPackStatus ? {
    itemColumnLabel: dropAssetLabel(routeDrop, 'figure', 2, { capitalize: true }),
    ariaLabel: `${dropAssetLabel(routeDrop, 'figure', 1, { capitalize: true })} status`,
  } : null;
  const routeStripeOnly = routeDrop?.salesMode === 'stripe_receipt_only';
  const policy = dropPolicy(routeDrop);
  const { previewImageUrl, aspectRatio } = mintPanelPreview(policy);
  const mintPreviewMedia = routeDrop
    ? resolveMintPreviewMedia(
      { imageSrc: previewImageUrl, aspectRatio },
      policy.mintPanel?.preview === 'pack_video',
      cardNft2PackVideoSources,
    )
    : { aspectRatio: 1 };
  const mode = stripeCheckoutModeForDrop(routeDrop);
  const routeStripePaymentUnitAmountCents = routeDrop && mode ? resolveStripeCheckoutUnitAmountCents({
    mode,
    testConfiguredUnitAmountCents:
      import.meta.env?.STRIPE_TEST_UNIT_AMOUNT_CENTS ?? import.meta.env?.VITE_STRIPE_TEST_UNIT_AMOUNT_CENTS,
    testFallbackUnitAmountCents: STRIPE_TEST_UNIT_AMOUNT_CENTS_DEFAULT,
    liveConfiguredUnitAmountCents: routeDrop.stripeLiveUnitAmountCents,
  }) : null;
  const routeStripePaymentVisible = routeStripePaymentUnitAmountCents != null && Boolean(classifyStripeCheckoutKind(routeDrop));
  const upcomingMintPreviewMedia = resolveMintPreviewMedia(
    {
      imageSrc: upcomingDropRoute?.previewImageUrl,
      aspectRatio: upcomingDropRoute?.previewAspectRatio || 1,
    },
    dropPolicy(upcomingDropRoute).mintPanel?.preview === 'pack_video',
    cardNft2PackVideoSources,
  );
  return {
    routeDrop, upcomingDropRoute, routeStripeOnly, mintPreviewMedia, upcomingMintPreviewMedia,
    packStatusDropId: showPackStatus ? routeDrop.dropId : null, packStatusDisplayLabels,
    routeStripePaymentUnitAmountCents, routeStripePaymentVisible,
  };
}

export function publicMintPreview(product: StorefrontProduct) {
  if (product.testnet) return null;
  if (product.ethereum) {
    if (product.ethereum.page !== 'dmx') return null;
    return { kind: 'dmx' as const, image: product.ethereum.previewImageUrl };
  }
  const display = purchaseDisplay(product.drop, product.upcoming, []);
  const media = product.drop ? display.mintPreviewMedia : display.upcomingMintPreviewMedia;
  return { kind: 'shop' as const, image: media.imageSrc, display };
}
