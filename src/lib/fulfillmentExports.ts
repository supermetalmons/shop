import type { FrontendDeploymentConfig } from '../config/deployment';
import { dropPolicy, type DropFigureFulfillmentPreviewMode } from '../config/dropsExtraContent';
import type {
  FulfillmentOrder,
  FulfillmentOrderAddress,
  FulfillmentOrderBox,
  FulfillmentOrderCardClaim,
} from '../types';
import type { FigureMetadataRecord } from './figureMetadata';
import {
  fulfillmentBoxSecretCode,
  fulfillmentCardClaimSecretCode,
  fulfillmentOrderLooseFigureIds,
  isUsedReceiptClaimStatus,
} from './fulfillmentCodes';
import { normalizeBoxDisplayImage, resolveBoxMediaIdForDrop, resolveDropContent } from './dropContent';
import { isDirectDeliveryItemsPerBox } from '../../shared/shipping.ts';
import { formatAddressForDisplay } from '../../shared/addressFormatting.ts';
import { findCountryByCode } from './countries';
import { fulfillmentProductForDrop, type FulfillmentClaimCodes } from '../../shared/fulfillmentProducts';
import { ethereumReceiptTokenId } from '../../shared/ethereum/protocol';
import { fulfillmentOrderKey } from '../fulfillment/orders';
import { dropPath } from './dropConfig';
import {
  resolveFulfillmentDirectDeliveryBoxLabel,
  resolveFulfillmentFigureLabel,
  resolveFulfillmentFigurePreview,
} from './fulfillmentLabels';

type FulfillmentExportBox = {
  secretCode?: string;
  style?: string;
  variant?: string;
  figures?: number[];
};

export type FulfillmentOrderExport = {
  orderId: string;
  country?: string;
  boxes?: FulfillmentExportBox[];
  looseFigures?: number[];
  relics?: number[];
};

export type FulfillmentAddressExportEntry = {
  address: string[] | null;
  email?: string;
  phone?: string;
};

type FulfillmentSecretCodePreviewImage = {
  src: string;
};

export type FulfillmentSecretCodeExportEntry = {
  orderId: string;
  boxId?: number;
  boxIndex?: number;
  figureId?: number;
  cardClaimIndex?: number;
  secretCode: string;
  claimUrl: string;
  filename: string;
  previewImages?: FulfillmentSecretCodePreviewImage[];
};

type FulfillmentExportOptions = {
  dropById: ReadonlyMap<string, FrontendDeploymentConfig>;
  figureMetadataByKey?: Record<string, FigureMetadataRecord>;
};

export type FulfillmentOrdersExportOptions = FulfillmentExportOptions;
export type FulfillmentSecretCodeExportOptions = FulfillmentExportOptions & { ethereumClaimOrigin?: string };

export type FulfillmentExportFilenameKind = 'orders' | 'addresses-sensitive' | 'secret-codes';

function normalizeOptionalString(value: unknown): string | undefined {
  const normalized = String(value ?? '').trim();
  return normalized || undefined;
}

function normalizePositiveInteger(value: unknown): number | null {
  const normalized = Math.floor(Number(value));
  if (!Number.isFinite(normalized) || normalized <= 0) return null;
  return normalized;
}

function formatFulfillmentCountry(country?: string, countryCode?: string): string {
  const countryCodeName = findCountryByCode(countryCode)?.name;
  if (countryCodeName) return countryCodeName;

  const countryValue = typeof country === 'string' ? country.trim() : '';
  const countryValueName = findCountryByCode(countryValue)?.name;
  return countryValueName || countryValue || (typeof countryCode === 'string' ? countryCode.trim().toUpperCase() : '');
}

export function formatFulfillmentAddressText(address: FulfillmentOrderAddress): string {
  const formattedCountry = formatFulfillmentCountry(address.country, address.countryCode);
  if (address.full === '***') return formattedCountry || '***';
  if (typeof address.full !== 'string') return '';

  const full = formatAddressForDisplay(address.full);
  const countryCode = (address.countryCode || address.country || '').trim().toUpperCase();
  if (!countryCode || !formattedCountry) return full;

  const lines = full.split('\n');
  const finalLineIndex = lines.length - 1;
  if (lines[finalLineIndex]?.trim().toUpperCase() !== countryCode) return full;

  const nextLines = [...lines];
  nextLines[finalLineIndex] = formattedCountry;
  return nextLines.join('\n');
}

function countryExportFields(address: FulfillmentOrderAddress): Pick<FulfillmentOrderExport, 'country'> {
  const country = normalizeOptionalString(formatFulfillmentCountry(address.country, address.countryCode));
  return {
    ...(country ? { country } : {}),
  };
}

function figureExportLabel(args: {
  dropId: string;
  drop: FrontendDeploymentConfig | null;
  figureId: number;
  previewMode: DropFigureFulfillmentPreviewMode;
  figureMetadataByKey?: Record<string, FigureMetadataRecord>;
}): number | null {
  const figureId = normalizePositiveInteger(args.figureId);
  if (!figureId) return null;

  const label = resolveFulfillmentFigureLabel({
    dropId: args.dropId,
    drop: args.drop,
    figureId,
    previewMode: args.previewMode,
    figureMetadataByKey: args.figureMetadataByKey,
  }).label;
  return normalizePositiveInteger(label);
}

function buildFigureExports(args: {
  dropId: string;
  drop: FrontendDeploymentConfig | null;
  previewMode: DropFigureFulfillmentPreviewMode;
  figureIds: number[];
  figureMetadataByKey?: Record<string, FigureMetadataRecord>;
}): number[] {
  return args.figureIds
    .map((figureId) =>
      figureExportLabel({
        ...args,
        figureId,
      }),
    )
    .filter((entry): entry is number => Boolean(entry));
}

function cardNft2PackStyleName(styleId: number | null): string | undefined {
  switch (styleId) {
    case 1:
      return 'blue';
    case 2:
      return 'red';
    case 3:
      return 'yellow';
    case 4:
      return 'purple';
    default:
      return undefined;
  }
}

function boxExportItem(args: {
  dropId: string;
  drop: FrontendDeploymentConfig | null;
  previewMode: DropFigureFulfillmentPreviewMode;
  box: FulfillmentOrderBox;
  claimCodes: FulfillmentClaimCodes;
  figureMetadataByKey?: Record<string, FigureMetadataRecord>;
}): FulfillmentExportBox {
  const secretCode = exportableBoxSecretCode(args.box, args.claimCodes);
  const isDirectDelivery = isDirectDeliveryItemsPerBox(args.drop?.itemsPerBox);
  const boxId = normalizePositiveInteger(args.box.boxId);
  const style =
    boxId && dropPolicy(args.drop?.dropId || args.dropId).box?.fulfillmentPreview === 'style'
      ? cardNft2PackStyleName(resolveBoxMediaIdForDrop(args.dropId, boxId))
      : undefined;
  const variant = isDirectDelivery && boxId ? resolveFulfillmentDirectDeliveryBoxLabel(args.drop, boxId).sizeLabel : undefined;

  return {
    ...(secretCode ? { secretCode } : {}),
    ...(style ? { style } : {}),
    ...(variant ? { variant } : {}),
    ...(!isDirectDelivery
      ? {
          figures: buildFigureExports({
            dropId: args.dropId,
            drop: args.drop,
            previewMode: args.previewMode,
            figureIds: args.box.dudeIds,
            figureMetadataByKey: args.figureMetadataByKey,
          }),
        }
      : {}),
  };
}

export function buildFulfillmentOrdersExport(
  orders: FulfillmentOrder[],
  options: FulfillmentOrdersExportOptions,
): FulfillmentOrderExport[] {
  return orders.map((order) => {
    const product = fulfillmentProductForDrop(order.dropId);
    const header = { orderId: fulfillmentOrderKey(order), ...countryExportFields(order.address) };
    if (product?.kind === 'dmx') return {
      ...header,
      looseFigures: [...(order.dmx?.cardIds ?? order.looseDudes)].sort((left, right) => left - right),
    };
    if (product?.kind === 'ethereum_111k') return {
      ...header,
      ...(order.boxes.length ? { boxes: order.boxes.map(box => {
        const secretCode = exportableBoxSecretCode(box, product.claimCodes);
        return { ...(secretCode ? { secretCode } : {}), figures: box.dudeIds };
      }) } : {}),
      ...(order.looseDudes.length ? { looseFigures: order.looseDudes } : {}),
      ...(order.relics.length ? { relics: order.relics } : {}),
    };
    const drop = options.dropById.get(order.dropId) || null;
    const previewMode = resolveDropContent(drop || order.dropId).figures.fulfillmentPreviewMode;
    const boxes = order.boxes.map((box) =>
      boxExportItem({
        dropId: order.dropId,
        claimCodes: product?.claimCodes ?? 'none',
        drop,
        previewMode,
        box,
        figureMetadataByKey: options.figureMetadataByKey,
      }),
    );
    const looseFigures = buildFigureExports({
      dropId: order.dropId,
      drop,
      previewMode,
      figureIds: fulfillmentOrderLooseFigureIds(order),
      figureMetadataByKey: options.figureMetadataByKey,
    });
    return {
      ...header,
      ...(boxes.length > 0 ? { boxes } : {}),
      ...(looseFigures.length > 0 ? { looseFigures } : {}),
    };
  });
}

export function buildFulfillmentAddressExport(orders: FulfillmentOrder[]): Record<string, FulfillmentAddressExportEntry> {
  return Object.fromEntries(
    orders.map((order) => {
      const fullAddress = typeof order.address.full === 'string' ? order.address.full.trim() : '';
      const addressText = fullAddress && fullAddress !== '***' ? formatFulfillmentAddressText(order.address) : null;
      const addressLines = addressText ? addressText.replace(/\r\n?/g, '\n').split('\n') : null;
      const showContact = order.address.full !== '***';
      const email = showContact ? normalizeOptionalString(order.address.email) : undefined;
      const phone = showContact ? normalizeOptionalString(order.address.phone) : undefined;
      return [
        fulfillmentOrderKey(order),
        {
          address: addressLines,
          ...(email ? { email } : {}),
          ...(phone ? { phone } : {}),
        },
      ];
    }),
  );
}

function exportableBoxSecretCode(box: FulfillmentOrderBox, format: FulfillmentClaimCodes): string {
  return isUsedReceiptClaimStatus(box.receiptClaimStatus) ? '' : fulfillmentBoxSecretCode(box, format);
}

type CodeTarget =
  | { kind: 'box'; index: number; box: FulfillmentOrderBox; secretCode: string; format: 'solana' | 'crate_receipt' }
  | { kind: 'card-claim'; index: number; claim: FulfillmentOrderCardClaim; secretCode: string; format: 'solana' };

export function fulfillmentCodeTargets(order: FulfillmentOrder): CodeTarget[] {
  const format = fulfillmentProductForDrop(order.dropId)?.claimCodes ?? 'none';
  if (format === 'none') return [];
  const targets: CodeTarget[] = [];
  order.boxes.forEach((box, index) => {
    const secretCode = exportableBoxSecretCode(box, format);
    if (secretCode) targets.push({ kind: 'box', index, box, secretCode, format });
  });
  if (format === 'solana') {
    order.cardClaims.forEach((claim, index) => {
      if (isUsedReceiptClaimStatus(claim.receiptClaimStatus)) return;
      const secretCode = fulfillmentCardClaimSecretCode(claim, format);
      if (secretCode) targets.push({ kind: 'card-claim', index, claim, secretCode, format });
    });
  }
  return targets;
}

export function countFulfillmentSecretCodeExportEntries(orders: FulfillmentOrder[]): number {
  return orders.reduce((total, order) => total + fulfillmentCodeTargets(order).length, 0);
}

function uniqueFilename(filename: string, usedFilenames: Set<string>): string {
  if (!usedFilenames.has(filename)) {
    usedFilenames.add(filename);
    return filename;
  }

  const dotIndex = filename.lastIndexOf('.');
  const basename = dotIndex > 0 ? filename.slice(0, dotIndex) : filename;
  const extension = dotIndex > 0 ? filename.slice(dotIndex) : '';
  let index = 2;
  while (usedFilenames.has(`${basename}-${index}${extension}`)) {
    index += 1;
  }
  const nextFilename = `${basename}-${index}${extension}`;
  usedFilenames.add(nextFilename);
  return nextFilename;
}

function claimUrl(order: FulfillmentOrder, target: CodeTarget, origin?: string): string {
  if (target.format === 'crate_receipt') {
    const url = new URL(dropPath(order.dropId), origin || 'https://mons.shop');
    url.searchParams.set('receiptId', ethereumReceiptTokenId('crate', target.box.boxId));
    url.searchParams.set('claim', target.secretCode);
    return url.href;
  }
  return `https://mons.shop/claim/?code=${encodeURIComponent(target.secretCode)}`;
}

function buildSecretCodePreviewImages(args: {
  dropId: string;
  drop: FrontendDeploymentConfig | null;
  previewMode: DropFigureFulfillmentPreviewMode;
  box: FulfillmentOrderBox;
  figureMetadataByKey?: Record<string, FigureMetadataRecord>;
}): FulfillmentSecretCodePreviewImage[] {
  const isDirectDelivery = isDirectDeliveryItemsPerBox(args.drop?.itemsPerBox);
  const boxId = normalizePositiveInteger(args.box.boxId);
  if (isDirectDelivery) {
    if (!boxId) {
      throw new Error(`Missing direct-delivery box id for secret code preview: ${args.dropId}`);
    }
    const src = normalizeBoxDisplayImage({ dropId: args.dropId, boxId });
    if (!src) {
      throw new Error(`Missing direct-delivery preview image for secret code preview: ${args.dropId} box ${boxId}`);
    }
    return [{ src }];
  }

  if (!args.box.dudeIds.length) {
    throw new Error(`Missing assigned figures for secret code preview: ${args.dropId} box ${args.box.boxId}`);
  }

  const figureMediaBase = resolveDropContent(args.drop || args.dropId).figures.fulfillmentMediaBaseUrl;
  return args.box.dudeIds.map((figureIdRaw, index) => {
    const figureId = normalizePositiveInteger(figureIdRaw);
    if (!figureId) {
      throw new Error(`Missing figure id for secret code preview: ${args.dropId} box ${args.box.boxId}`);
    }

    const preview = resolveFulfillmentFigurePreview({
      dropId: args.dropId,
      drop: args.drop,
      figureId,
      index,
      previewMode: args.previewMode,
      figureMediaBase,
      figureMetadataByKey: args.figureMetadataByKey,
    });
    if (!preview.imageSrc) {
      throw new Error(`Missing figure preview image for secret code preview: ${args.dropId} figure ${figureId}`);
    }

    return { src: preview.imageSrc };
  });
}

function buildCardClaimSecretCodePreviewImages(args: {
  dropId: string;
  drop: FrontendDeploymentConfig | null;
  previewMode: DropFigureFulfillmentPreviewMode;
  claim: FulfillmentOrderCardClaim;
  figureMetadataByKey?: Record<string, FigureMetadataRecord>;
}): FulfillmentSecretCodePreviewImage[] {
  const figureId = normalizePositiveInteger(args.claim.figureId);
  if (!figureId) {
    throw new Error(`Missing figure id for card secret code preview: ${args.dropId}`);
  }

  const preview = resolveFulfillmentFigurePreview({
    dropId: args.dropId,
    drop: args.drop,
    figureId,
    index: 0,
    previewMode: args.previewMode,
    figureMediaBase: resolveDropContent(args.drop || args.dropId).figures.fulfillmentMediaBaseUrl,
    figureMetadataByKey: args.figureMetadataByKey,
  });
  if (!preview.imageSrc) {
    throw new Error(`Missing figure preview image for card secret code preview: ${args.dropId} figure ${figureId}`);
  }

  return [{ src: preview.imageSrc }];
}

function codePreviewImages(order: FulfillmentOrder, target: CodeTarget, options?: FulfillmentSecretCodeExportOptions) {
  if (!options || target.format === 'crate_receipt') return [];
  const drop = options.dropById.get(order.dropId) ?? null;
  const context = {
    dropId: order.dropId, drop, figureMetadataByKey: options.figureMetadataByKey,
    previewMode: resolveDropContent(drop || order.dropId).figures.fulfillmentPreviewMode,
  };
  return target.kind === 'box'
    ? buildSecretCodePreviewImages({ ...context, box: target.box })
    : buildCardClaimSecretCodePreviewImages({ ...context, claim: target.claim });
}

type CodeExportOptions = {
  order: FulfillmentOrder;
  options?: FulfillmentSecretCodeExportOptions;
  usedFilenames?: Set<string>;
};

function codeExportEntry(
  { order, options, usedFilenames }: CodeExportOptions,
  target: CodeTarget,
  ordinal: number,
): FulfillmentSecretCodeExportEntry {
  const previewImages = codePreviewImages(order, target, options);
  const filename = `${sanitizeFilenameSegment(String(order.deliveryId), 'order')}-${ordinal}.png`;
  return {
    orderId: fulfillmentOrderKey(order),
    ...(target.kind === 'box'
      ? { boxId: target.box.boxId, boxIndex: target.index }
      : { figureId: target.claim.figureId, cardClaimIndex: target.index }),
    secretCode: target.secretCode,
    claimUrl: claimUrl(order, target, options?.ethereumClaimOrigin),
    filename: usedFilenames ? uniqueFilename(filename, usedFilenames) : filename,
    ...(previewImages.length ? { previewImages } : {}),
  };
}

function singleCodeExport(args: CodeExportOptions, kind: CodeTarget['kind'], index: number) {
  const targets = fulfillmentCodeTargets(args.order);
  const position = targets.findIndex(target => target.kind === kind && target.index === index);
  return position < 0 ? null : codeExportEntry(args, targets[position], position + 1);
}

export function buildFulfillmentSecretCodeExportEntry(args: CodeExportOptions & { boxIndex: number }) {
  return singleCodeExport(args, 'box', args.boxIndex);
}

export function buildFulfillmentCardClaimSecretCodeExportEntry(args: CodeExportOptions & { cardClaimIndex: number }) {
  return singleCodeExport(args, 'card-claim', args.cardClaimIndex);
}

export function buildFulfillmentSecretCodeExportEntries(
  orders: FulfillmentOrder[],
  options?: FulfillmentSecretCodeExportOptions,
): FulfillmentSecretCodeExportEntry[] {
  const usedFilenames = new Set<string>();
  return orders.flatMap(order => fulfillmentCodeTargets(order).map((target, index) =>
    codeExportEntry({ order, options, usedFilenames }, target, index + 1)));
}

function sanitizeFilenameSegment(value: string, fallback: string): string {
  const normalized = String(value || '')
    .trim()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]+/gi, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
  return normalized || fallback;
}

function formatDateStamp(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function buildFulfillmentExportFilename(args: {
  kind: FulfillmentExportFilenameKind;
  selectedDropId: string;
  orderVisibilityFilter: string;
  scope?: 'all' | 'loaded';
  now?: Date;
}): string {
  const exportKind = {
    orders: { prefix: 'orders', extension: 'json' },
    'addresses-sensitive': { prefix: 'addresses-SENSITIVE', extension: 'json' },
    'secret-codes': { prefix: 'secret-codes', extension: 'zip' },
  }[args.kind];
  const dropSegment = sanitizeFilenameSegment(args.selectedDropId, 'all-drops');
  const statusSegment = sanitizeFilenameSegment(args.orderVisibilityFilter, 'all');
  const dateSegment = formatDateStamp(args.now || new Date());
  const scope = args.scope === 'loaded' ? '-loaded' : '';
  return `${exportKind.prefix}-${dropSegment}-${statusSegment}${scope}-${dateSegment}.${exportKind.extension}`;
}
