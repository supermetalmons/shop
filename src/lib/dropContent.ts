import {
  type FrontendDropConfig,
  getFrontendDrop,
  resolveDropAssetUrl,
} from '../config/deployment.ts';
import {
  dropPolicy,
  mintPanelPreview,
  type DropBoxInventoryImagePathMode,
  type DropCertificateBoxInventoryImagePathMode,
  type DropFamilyPolicy,
  type DropFigureFulfillmentPreviewMode,
  type DropFigureRevealPresentation,
  type DropRevealFrameSourceSequence,
  type DropRevealFrameTiming,
  type DropRevealMode,
  type DropRevealRenderer,
  type DropRevealSoundProfile,
} from '../config/dropsExtraContent.ts';
import { cardNft2AssetUrl } from '../../shared/cardNft2Assets.ts';
import { MI_NOTE_CARDS_CLEAN_IMAGE_BASE_URL } from '../config/dropMediaDefaults.ts';
import { INTERACTIVE_CARD_PACK_REVEAL_TIMING } from './interactiveCardPackReveal.ts';
import { isMiNoteCardId } from './miNoteCards.ts';
import { PONCHO_DRIFELLA_REVEAL_FRAME_SEQUENCE } from './ponchoDrifellaReveal.ts';
import { getMediaIdForFigureId } from './figureMediaMap.ts';
import { isKnownCdnUrl, rewriteLegacyDisplayMediaUrl } from './legacyDisplayMediaPaths.ts';
import { getMediaIdForTokenId } from '../../shared/mediaMap.ts';

export type ResolvedDropContent = {
  box: {
    previewImageUrl?: string;
    inventoryImageBaseUrl?: string;
    inventoryImagePathMode?: DropBoxInventoryImagePathMode;
    aspectRatio: number;
  };
  mintPanel: {
    previewImageUrl?: string;
    aspectRatio: number;
  };
  reveal: {
    mode: DropRevealMode;
    renderer: DropRevealRenderer;
    frameTiming?: DropRevealFrameTiming;
    frameSequence?: DropRevealFrameSourceSequence;
    sound: DropRevealSoundProfile;
  };
  figures: {
    inventoryImageBaseUrl?: string;
    inventoryImageUrl?: string;
    revealPresentation: DropFigureRevealPresentation;
    fulfillmentPreviewMode: DropFigureFulfillmentPreviewMode;
    fulfillmentAspectRatio: number;
    revealVideoBaseUrl?: string;
    fulfillmentMediaBaseUrl?: string;
  };
  certificates: {
    inventoryImageBaseUrl?: string;
    inventoryImageUrl?: string;
    boxInventoryImageBaseUrl?: string;
    boxInventoryImagePathMode?: DropCertificateBoxInventoryImagePathMode;
    boxInventoryImageUrl?: string;
    boxInventoryMedia?: FrontendDropConfig['boxMedia'];
  };
};

const CARD_NFT_2_IMAGE_FILENAME_RE = /^(\d+)\.webp$/i;
const resolvedContent = new Map<DropFamilyPolicy, ResolvedDropContent>();

function asPositiveInteger(value: unknown): number | undefined {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

function asOptionalString(value: unknown): string | undefined {
  const normalized = String(value ?? '').trim();
  return normalized || undefined;
}

function trimLeadingSlashes(value: string): string {
  return value.replace(/^\/+/, '');
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

function pathFromRawDisplayMediaUrl(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url.replace(/[?#].*$/, '');
  }
}

function cardNft2ImageUrlFromRawDisplayMediaUrl(url: string | undefined): string | undefined {
  const normalizedUrl = asOptionalString(url);
  if (!normalizedUrl) return undefined;
  const path = trimTrailingSlashes(pathFromRawDisplayMediaUrl(normalizedUrl));
  const filename = path.split('/').pop() || '';
  const match = filename.match(CARD_NFT_2_IMAGE_FILENAME_RE);
  if (!match?.[1]) return undefined;
  return cardNft2AssetUrl('img', Number(match[1]));
}

export function resolveDisplayMediaUrl(url: string | undefined): string | undefined {
  const normalizedUrl = asOptionalString(url);
  if (!normalizedUrl) return undefined;
  if (isKnownCdnUrl(normalizedUrl)) return normalizedUrl;
  const rewrittenUrl = rewriteLegacyDisplayMediaUrl(normalizedUrl);
  if (rewrittenUrl) return rewrittenUrl;
  return resolveDropAssetUrl(normalizedUrl);
}

export function joinDropAssetUrl(baseUrl: string | undefined, path: string): string | undefined {
  const normalizedBaseUrl = asOptionalString(baseUrl);
  const normalizedPath = String(path || '').trim();
  if (!normalizedBaseUrl) return undefined;
  const joined = !normalizedPath
    ? trimTrailingSlashes(normalizedBaseUrl)
    : `${trimTrailingSlashes(normalizedBaseUrl)}/${trimLeadingSlashes(normalizedPath)}`;
  return resolveDisplayMediaUrl(joined);
}

function resolveFigureMediaImageUrl(
  baseUrl: string | undefined,
  figureId: number | undefined,
  figureMedia: FrontendDropConfig['figureMedia'] | undefined,
): string | undefined {
  const normalizedFigureId = asPositiveInteger(figureId);
  if (!normalizedFigureId) return undefined;
  const mediaId = getMediaIdForFigureId(normalizedFigureId, figureMedia) || normalizedFigureId;
  return resolveFigureMediaImageUrlForMediaId(baseUrl, mediaId);
}

export function resolveFigureMediaImageUrlForMediaId(
  baseUrl: string | undefined,
  mediaId: number | null | undefined,
): string | undefined {
  const normalizedMediaId = asPositiveInteger(mediaId);
  if (!normalizedMediaId) return undefined;
  return joinDropAssetUrl(baseUrl, `${normalizedMediaId}.webp`);
}

function certificateBoxImagePath(mediaId: number, mode: DropCertificateBoxInventoryImagePathMode | undefined): string {
  if (mode === 'receipt_file') return `receipt_${mediaId}.webp`;
  if (mode === 'receipt_pack_file') return `receipt_pack_${mediaId}.webp`;
  return `${mediaId}.webp`;
}

function resolveCertificateBoxMediaImageUrl(args: {
  baseUrl: string | undefined;
  boxId?: string | number;
  boxMedia?: FrontendDropConfig['boxMedia'];
  pathMode?: DropCertificateBoxInventoryImagePathMode;
}): string | undefined {
  const mediaId = getMediaIdForTokenId(args.boxId, args.boxMedia);
  if (!mediaId) return undefined;
  return joinDropAssetUrl(args.baseUrl, certificateBoxImagePath(mediaId, args.pathMode));
}

function resolveCertificateMediaImageUrl(args: {
  baseUrl: string | undefined;
  boxImageBaseUrl?: string;
  boxImagePathMode?: DropCertificateBoxInventoryImagePathMode;
  boxImageUrl?: string;
  boxMedia?: FrontendDropConfig['boxMedia'];
  figureId?: number;
  boxId?: string | number;
  figureMedia?: FrontendDropConfig['figureMedia'];
}): string | undefined {
  const figureImage = resolveFigureMediaImageUrl(args.baseUrl, args.figureId, args.figureMedia);
  if (figureImage) return figureImage;

  const mappedBoxImage = resolveCertificateBoxMediaImageUrl({
    baseUrl: args.boxImageBaseUrl,
    boxId: args.boxId,
    boxMedia: args.boxMedia,
    pathMode: args.boxImagePathMode,
  });
  if (mappedBoxImage) return mappedBoxImage;

  const boxImage = resolveDisplayMediaUrl(args.boxImageUrl);
  if (!boxImage) return undefined;
  const hasFigureCertificateId = Boolean(asPositiveInteger(args.figureId));
  const hasBoxCertificateId = Boolean(asPositiveInteger(args.boxId));
  return !hasFigureCertificateId || hasBoxCertificateId ? boxImage : undefined;
}

function frameTiming({ frameCount, clickMax, autoplayStart, mediaStart }: DropRevealFrameTiming): DropRevealFrameTiming {
  return { frameCount, clickMax, autoplayStart, mediaStart };
}

export function resolveDropContent(dropOrId?: FrontendDropConfig | string): ResolvedDropContent {
  const policy = dropPolicy(dropOrId);
  const cached = resolvedContent.get(policy);
  if (cached) return cached;

  const { box, reveal, figures, certificates } = policy;
  const sequence = reveal?.packFrames === 'shared'
    ? PONCHO_DRIFELLA_REVEAL_FRAME_SEQUENCE
    : reveal?.frameSequence;
  const timing = sequence ? frameTiming(sequence) : reveal?.packFrames ? INTERACTIVE_CARD_PACK_REVEAL_TIMING : undefined;
  const content: ResolvedDropContent = {
    box: {
      previewImageUrl: box?.previewImageUrl,
      inventoryImageBaseUrl: box?.inventoryImageBaseUrl,
      inventoryImagePathMode: box?.inventoryImagePathMode ?? 'file',
      aspectRatio: box?.aspectRatio ?? 1,
    },
    mintPanel: mintPanelPreview(policy),
    reveal: {
      mode: reveal ? 'animated' : 'static',
      renderer: reveal?.renderer ?? 'default',
      sound: { clickVolume: 0.42, revealVolume: 0.42, ...reveal?.sound },
      ...(timing && { frameTiming: timing }),
      ...(sequence && { frameSequence: sequence }),
    },
    figures: {
      inventoryImageBaseUrl: figures?.inventoryImageBaseUrl,
      inventoryImageUrl: figures?.inventoryImageUrl,
      revealPresentation: figures?.revealPresentation ?? 'metadata_stills',
      fulfillmentPreviewMode: figures?.fulfillmentPreviewMode ?? 'metadata_stills',
      fulfillmentAspectRatio: figures?.fulfillmentAspectRatio ?? 1,
      revealVideoBaseUrl: figures?.revealVideoBaseUrl,
      fulfillmentMediaBaseUrl: figures?.fulfillmentMediaBaseUrl,
    },
    certificates: {
      inventoryImageBaseUrl: certificates?.inventoryImageBaseUrl,
      inventoryImageUrl: certificates?.inventoryImageUrl,
      boxInventoryImageBaseUrl: certificates?.boxInventoryImageBaseUrl,
      boxInventoryImagePathMode: certificates?.boxInventoryImagePathMode,
      boxInventoryImageUrl: certificates?.boxInventoryImageUrl,
      boxInventoryMedia: certificates?.boxInventoryMedia,
    },
  };
  resolvedContent.set(policy, content);
  return content;
}

export type BoxDisplayImageInput = {
  dropId: string;
  imageRaw?: string;
  boxId?: string | number;
};

export type CertificateDisplayImageInput = {
  dropId: string;
  imageRaw?: string;
  figureId?: number;
  boxId?: string | number;
};

function resolveBoxMediaId(drop: FrontendDropConfig | undefined, boxId?: string | number): number | null {
  return getMediaIdForTokenId(boxId, drop?.boxMedia);
}

export function resolveBoxMediaIdForDrop(
  dropOrId: FrontendDropConfig | string | undefined,
  boxId?: string | number,
): number | null {
  const drop =
    typeof dropOrId === 'string'
      ? getFrontendDrop(dropOrId)
      : dropOrId && typeof dropOrId === 'object'
        ? dropOrId
        : undefined;
  return resolveBoxMediaId(drop, boxId);
}

export function normalizeBoxDisplayImage({ dropId, imageRaw, boxId }: BoxDisplayImageInput): string | undefined {
  const drop = getFrontendDrop(dropId);
  const content = resolveDropContent(drop || dropId);
  const boxMediaId = content.box.inventoryImageBaseUrl ? resolveBoxMediaId(drop, boxId) : null;
  if (boxMediaId) {
    const boxImagePath =
      content.box.inventoryImagePathMode === 'folder_initial'
        ? `${boxMediaId}/initial.webp`
        : `${boxMediaId}.webp`;
    const resolvedBoxImage = joinDropAssetUrl(content.box.inventoryImageBaseUrl, boxImagePath);
    if (resolvedBoxImage) return resolvedBoxImage;
  }
  return content.box.previewImageUrl || resolveDisplayMediaUrl(imageRaw) || undefined;
}

export function normalizeFigureDisplayImage(dropId: string, imageRaw?: string, figureId?: number): string | undefined {
  const source = dropPolicy(dropId).figures?.directImage;
  if (source === 'card_nft_2') {
    return cardNft2AssetUrl('img', figureId) || cardNft2ImageUrlFromRawDisplayMediaUrl(imageRaw);
  }
  if (source === 'mi_note' && isMiNoteCardId(figureId)) {
    return joinDropAssetUrl(MI_NOTE_CARDS_CLEAN_IMAGE_BASE_URL, `${figureId}.webp`);
  }

  const drop = getFrontendDrop(dropId);
  const content = resolveDropContent(drop || dropId);
  if (content.figures.inventoryImageUrl) return content.figures.inventoryImageUrl;

  const mappedFigureImage = resolveFigureMediaImageUrl(
    content.figures.inventoryImageBaseUrl,
    figureId,
    drop?.figureMedia,
  );
  if (mappedFigureImage) return mappedFigureImage;

  return resolveDisplayMediaUrl(imageRaw);
}

export function normalizeCertificateDisplayImage({
  dropId,
  imageRaw,
  figureId,
  boxId,
}: CertificateDisplayImageInput): string | undefined {
  const cardNft2Receipt = dropPolicy(dropId).figures?.directImage === 'card_nft_2'
    ? cardNft2AssetUrl('receipt', figureId)
    : undefined;
  if (cardNft2Receipt) return cardNft2Receipt;

  const drop = getFrontendDrop(dropId);
  const content = resolveDropContent(drop || dropId);
  if (content.certificates.inventoryImageUrl) return content.certificates.inventoryImageUrl;

  const certificateImage = resolveCertificateMediaImageUrl({
    baseUrl: content.certificates.inventoryImageBaseUrl,
    boxImageBaseUrl: content.certificates.boxInventoryImageBaseUrl,
    boxImagePathMode: content.certificates.boxInventoryImagePathMode,
    boxImageUrl: content.certificates.boxInventoryImageUrl,
    boxMedia: content.certificates.boxInventoryMedia || drop?.boxMedia,
    figureId,
    boxId,
    figureMedia: drop?.figureMedia,
  });
  if (certificateImage) return certificateImage;

  return resolveDisplayMediaUrl(imageRaw);
}
