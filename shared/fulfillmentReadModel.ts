import type {
  FulfillmentOrder,
  FulfillmentOrderAddress,
  FulfillmentOrderBox,
  FulfillmentOrderCardClaim,
  StripeCheckoutManualReviewAddress,
  StripeCheckoutManualReviewSummary,
} from './contracts.ts';
import { normalizeFulfillmentStatus } from './fulfillmentStatus.ts';
import { parseLegacyPositiveInteger as positiveInteger, parsePositiveDecimalInteger } from './positiveInteger.ts';
import {
  ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE,
  ADMIN_RECEIPT_ISSUANCE_DELIVERY_ORDER_SOURCE,
  DMX_REDEMPTION_DELIVERY_ORDER_SOURCE,
  isReceiptClaimDeliveryOrderSource,
  STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE,
} from './fulfillmentSources.ts';
import {
  fulfillmentTrackingForShipment, isShipStationPurchaseUnresolved, normalizeOptionalFulfillmentTrackingCode, shipStationLabelForTracking,
} from './fulfillmentTracking.ts';
import { storedFulfillmentShipStationLabel } from './shipstationLabels.ts';
import { parseShipStationPackage } from './shipstationPackage.ts';
import { normalizeStripeCheckoutIdentity } from './checkoutIdentity.ts';
import { createStripeReceiptOrderResolver, isStripeReceiptClaimCode } from './stripeReceiptClaims.ts';
import { IRL_CLAIM_CODE_DIGITS, normalizeIrlClaimCode } from './claimCodes.ts';
import { normalizeDropId } from './deploymentCore.ts';
import { formatAddressLocality } from './addressFormatting.ts';
import { isDmxStripeDropId, DMX_STRIPE_FULFILLMENT_MODE } from './ethereum/dmxStripe.ts';
import { parseDmxFulfillmentProof } from './ethereum/dmxFulfillment.ts';

const ADMIN_IRL_REDEEM_LABEL = 'Redeemed for IRL';

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optionalMillis(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function fulfillmentOrderContents(documentId: string, order: Record<string, unknown>, dropId: string) {
  const deliveryId = positiveInteger(order.deliveryId ?? documentId);
  if (deliveryId === null) return null;
  const source = optionalString(order.source);
  const fulfillmentStatus = normalizeFulfillmentStatus(order.fulfillmentStatus);
  const dmxProof = parseDmxFulfillmentProof({ ...order, deliveryId }, dropId);
  if ((isDmxStripeDropId(dropId) || source === DMX_REDEMPTION_DELIVERY_ORDER_SOURCE) && !dmxProof) return null;
  const items = Array.isArray(order.items) ? order.items : [];
  const dmxCardIds = dmxProof?.proof.cardIds;
  if (dmxCardIds && (items.length !== dmxCardIds.length || items.some(value => {
    const item = record(value);
    return item?.kind !== 'dude' || typeof item.refId !== 'number' || !dmxCardIds.includes(item.refId);
  }) || new Set(items.map(value => record(value)?.refId)).size !== dmxCardIds.length)) return null;
  const boxItems = items.flatMap((value) => {
    const item = record(value);
    const boxId = item?.kind === 'box' ? positiveInteger(item.refId) : null;
    return boxId === null ? [] : [{ boxId, assetId: optionalString(item?.assetId) }];
  });
  const looseItems = items.flatMap((value) => {
    const item = record(value);
    const figureId = item?.kind === 'dude' ? positiveInteger(item.refId) : null;
    return figureId === null ? [] : [{ figureId, assetId: optionalString(item?.assetId) }];
  });
  const relics = items.flatMap((value) => {
    const item = record(value);
    const relicId = item?.kind === 'relic' ? positiveInteger(item.refId) : null;
    return relicId === null ? [] : [relicId];
  }).sort((left, right) => left - right);
  const claimsByBox = new Map<number, { code?: string; dudeIds: number[]; boxAssetId?: string; status?: string }>();
  if (Array.isArray(order.irlClaims)) {
    for (const value of order.irlClaims) {
      const claim = record(value);
      const boxId = positiveInteger(claim?.boxId);
      if (boxId === null) continue;
      claimsByBox.set(boxId, {
        code: optionalString(claim?.code),
        status: optionalString(claim?.status),
        dudeIds: (Array.isArray(claim?.dudeIds) ? claim.dudeIds : []).flatMap((id) => {
          const parsed = positiveInteger(id);
          return parsed === null ? [] : [parsed];
        }),
        boxAssetId: optionalString(claim?.boxAssetId),
      });
    }
  }
  return { deliveryId, source, fulfillmentStatus, dmxProof, boxItems, looseItems, relics, claimsByBox };
}

export function fulfillmentOrderFromRecord(
  documentId: string,
  value: unknown,
  options: {
    canViewSensitiveAddress: boolean;
    decryptAddress: (payload: string) => string | null;
    dropId: string;
    manualTracking?: boolean;
    stripeChargeback?: boolean;
  },
): FulfillmentOrder | null {
  const order = record(value);
  if (!order) return null;
  const contents = fulfillmentOrderContents(documentId, order, options.dropId);
  if (!contents) return null;
  const { deliveryId, source, fulfillmentStatus, dmxProof, boxItems, looseItems, relics, claimsByBox } = contents;
  const ethereumTransaction: FulfillmentOrder['ethereumTransaction'] = dmxProof?.kind === 'redemption'
    ? { chainId: dmxProof.proof.chainId, hash: dmxProof.proof.transactionHash }
    : source === 'ethereum' &&
    (order.chainId === 11155111 || order.chainId === 31337) &&
    typeof order.deliverySignature === 'string' && /^0x[0-9a-fA-F]{64}$/.test(order.deliverySignature)
    ? { chainId: order.chainId, hash: order.deliverySignature.toLowerCase() }
    : undefined;
  const isAdminIrlRedeem = source === ADMIN_IRL_REDEEM_DELIVERY_ORDER_SOURCE;
  const internalOrderLabel = isAdminIrlRedeem ? ADMIN_IRL_REDEEM_LABEL
    : source === ADMIN_RECEIPT_ISSUANCE_DELIVERY_ORDER_SOURCE ? 'Packing replacements' : undefined;
  const addressSnapshot = record(order.addressSnapshot) || {};
  const encrypted = optionalString(addressSnapshot.encrypted);
  const shipstation = record(order.shipstation) || {};
  const shipstationPackage = parseShipStationPackage(shipstation.package) || undefined;
  const rawPackageCount = Math.floor(Number(shipstation.packageCount));
  const shipstationPackageCount = Number.isFinite(rawPackageCount) && rawPackageCount >= 0
    ? rawPackageCount
    : shipstationPackage ? 1 : undefined;

  let full: string | null = null;
  let email = optionalString(addressSnapshot.email);
  let phone = optionalString(addressSnapshot.phone);
  let encryptedPayload = encrypted;
  if (internalOrderLabel) {
    full = internalOrderLabel;
    email = undefined;
    phone = undefined;
    encryptedPayload = undefined;
  } else if (options.canViewSensitiveAddress) {
    full = encrypted ? options.decryptAddress(encrypted) : null;
  } else {
    full = encrypted ? '***' : null;
    email = undefined;
    phone = undefined;
    encryptedPayload = undefined;
  }

  const address: FulfillmentOrderAddress = {
    label: internalOrderLabel || optionalString(addressSnapshot.label),
    email,
    phone,
    country: internalOrderLabel || optionalString(addressSnapshot.country),
    countryCode: optionalString(addressSnapshot.countryCode),
    hint: optionalString(addressSnapshot.hint),
    encrypted: encryptedPayload,
    full,
  };

  const keyedClaims = record(order.stripeReceiptClaimsByBoxId);
  const listedClaims = order.stripeReceiptClaims;
  const hasMirrors = order.stripeReceiptClaim !== undefined ||
    (order.stripeReceiptClaimsByBoxId !== undefined && (!keyedClaims || Object.keys(keyedClaims).length > 0)) ||
    (listedClaims !== undefined && (!Array.isArray(listedClaims) || listedClaims.length > 0));
  const receiptOrder = isReceiptClaimDeliveryOrderSource(order.source);
  const isDirectCardOrder = isAdminIrlRedeem && record(order.adminIrlRedeem)?.targetKind === 'card_receipt';
  const directClaim = isDirectCardOrder ? record(order.stripeReceiptClaim) : null;
  const figureId = directClaim?.receiptKind === 'figure' ? parsePositiveDecimalInteger(directClaim.figureId) : null;
  const receiptAssetId = optionalString(directClaim?.receiptAssetId);
  const directCard = figureId && receiptAssetId &&
    (directClaim?.boxId === undefined || parsePositiveDecimalInteger(directClaim.boxId) === figureId)
    ? { figureId, receiptAssetId } : undefined;
  const resolve = receiptOrder && deliveryId <= 0xffff_ffff && documentId === String(deliveryId) &&
    (order.deliveryId === undefined || parsePositiveDecimalInteger(order.deliveryId) === deliveryId) &&
    (order.dropId == null || (typeof order.dropId === 'string' && normalizeDropId(order.dropId) === options.dropId))
    ? createStripeReceiptOrderResolver(order, directCard) : undefined;
  const receipt = (id: number, legacy?: string) => {
    if (!receiptOrder) return !hasMirrors && legacy ? { claimCode: legacy } : undefined;
    const selection = resolve?.(id);
    if (!selection || typeof selection === 'string') return;
    if (!hasMirrors && legacy && normalizeIrlClaimCode(legacy).length === IRL_CLAIM_CODE_DIGITS) {
      return { claimCode: legacy };
    }
    if (!isStripeReceiptClaimCode(selection.code)) return;
    return { receiptClaimCode: selection.code, ...(selection.status ? { receiptClaimStatus: selection.status } : {}) };
  };
  const boxes: FulfillmentOrderBox[] = boxItems.map((item) => {
    const claim = claimsByBox.get(item.boxId);
    const summary = isDirectCardOrder ? undefined : receipt(item.boxId, claim?.code);
    return {
      boxId: item.boxId,
      assetId: item.assetId || claim?.boxAssetId,
      ...(claim?.status ? { receiptClaimStatus: claim.status } : {}),
      ...summary,
      dudeIds: claim?.dudeIds || [],
    };
  }).sort((left, right) => left.boxId - right.boxId);

  const cardClaims: FulfillmentOrderCardClaim[] = [];
  if (directCard && looseItems.some(item => item.figureId === directCard.figureId &&
    (!item.assetId || item.assetId === directCard.receiptAssetId))) {
    const summary = receipt(directCard.figureId);
    cardClaims.push({
      figureId: directCard.figureId,
      assetId: directCard.receiptAssetId,
      ...summary,
    });
  }

  const shipstationLabel = shipStationLabelForTracking(storedFulfillmentShipStationLabel(shipstation.label), shipstation.voidedLabelIds);
  const buyerOrderShippedEmailState = order.buyerOrderShippedEmailState === 'pending' ||
    order.buyerOrderShippedEmailState === 'queued'
    ? order.buyerOrderShippedEmailState
    : undefined;
  return {
    dropId: options.dropId,
    deliveryId,
    owner: optionalString(order.owner) || '',
    source,
    ...(dmxProof?.kind === 'stripe' ? { dmx: dmxProof.proof, fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE } : {}),
    ...(dmxProof?.kind === 'redemption' ? { dmxRedemption: dmxProof.proof, fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE } : {}),
    ...(ethereumTransaction ? { ethereumTransaction } : {}),
    ...(source === STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE && options.stripeChargeback === true
      ? { stripeChargeback: true }
      : {}),
    status: optionalString(order.status) || 'unknown',
    createdAt: optionalMillis(order.createdAt),
    processedAt: optionalMillis(order.processedAt),
    fulfillmentStatus,
    fulfillmentTrackingCode: fulfillmentTrackingForShipment(
      normalizeOptionalFulfillmentTrackingCode(order.fulfillmentTrackingCode),
      options.manualTracking ? undefined : shipstationLabel,
      fulfillmentStatus,
    ),
    fulfillmentUpdatedAt: optionalMillis(order.fulfillmentUpdatedAt),
    ...(buyerOrderShippedEmailState ? { buyerOrderShippedEmailState } : {}),
    fulfillmentInternalStatus: optionalString(order.fulfillmentInternalStatus),
    shipstationShipmentId: optionalString(shipstation.shipmentId),
    shipstationAddedAt: optionalMillis(shipstation.createdAt),
    ...(shipstationPackage ? { shipstationPackage } : {}),
    ...(shipstationPackageCount !== undefined ? { shipstationPackageCount } : {}),
    ...(shipstationLabel ? { shipstationLabel } : {}),
    ...(isShipStationPurchaseUnresolved(record(shipstation.labelPurchase)?.status)
      ? { shipstationPurchaseUnknown: true }
      : {}),
    address,
    boxes,
    looseDudes: looseItems.map((item) => item.figureId).sort((left, right) => left - right),
    relics,
    cardClaims,
  };
}

function stripeAddress(session: unknown): { formatted: string; country?: string; countryCode?: string; email?: string } | null {
  const raw = record(session);
  const collected = record(raw?.collected_information) || record(raw?.collectedInformation) || {};
  const shipping = record(collected.shipping_details) || record(collected.shippingDetails) ||
    record(raw?.shipping_details) || record(raw?.shippingDetails) || {};
  const customer = record(raw?.customer_details) || record(raw?.customerDetails) || {};
  const address = record(shipping.address);
  if (!address) return null;
  const name = optionalString(shipping.name) || optionalString(customer.name) ||
    optionalString(collected.individual_name) || optionalString(collected.business_name);
  const line1 = optionalString(address.line1);
  const line2 = optionalString(address.line2);
  const city = optionalString(address.city);
  const state = optionalString(address.state);
  const postalCode = optionalString(address.postal_code) || optionalString(address.postalCode);
  const countryCode = optionalString(address.country)?.toUpperCase();
  const cityLine = formatAddressLocality(city, state, postalCode);
  const formatted = [name, line1, line2, cityLine, countryCode].filter(Boolean).join('\n');
  if (!formatted) return null;
  const email = optionalString(customer.email) || optionalString(raw?.customer_email);
  return { formatted, country: countryCode, countryCode, email };
}

function manualReviewAddress(session: unknown, canViewSensitiveAddress: boolean): StripeCheckoutManualReviewAddress {
  const parsed = stripeAddress(session);
  if (!parsed) return { full: null };
  if (!canViewSensitiveAddress) {
    return {
      full: '***',
      ...(parsed.country ? { country: parsed.country } : {}),
      ...(parsed.countryCode ? { countryCode: parsed.countryCode } : {}),
    };
  }
  return {
    full: parsed.formatted,
    ...(parsed.email ? { email: parsed.email } : {}),
    ...(parsed.country ? { country: parsed.country } : {}),
    ...(parsed.countryCode ? { countryCode: parsed.countryCode } : {}),
  };
}

function firstErrorLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = value.split(/\r?\n/).map((part) => part.trim()).find(Boolean)?.replace(/\s+/g, ' ');
  if (!line) return undefined;
  return line.length <= 220 ? line : `${line.slice(0, 219).trimEnd()}…`;
}

export function isManualReviewCheckout(value: unknown): boolean {
  const checkout = record(value);
  return checkout?.manualRefundReviewRequired === true && (checkout.status === 'fulfillment_failed' ||
    checkout.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE && checkout.dmxAllocationAttention === true &&
    (checkout.status === 'fulfillment_pending' || checkout.status === 'processing'));
}

export function manualReviewCheckoutFromRecord(args: {
  canViewSensitiveAddress: boolean;
  checkout: unknown;
  dropId: string;
  session: unknown;
  sessionId: string;
}): StripeCheckoutManualReviewSummary | null {
  const checkout = record(args.checkout);
  if (!checkout || !isManualReviewCheckout(checkout)) return null;
  const session = record(args.session) || {};
  const stored = record(checkout.stripeSessionSummary) || {};
  const metadata = record(stored.metadata) || record(session.metadata) || {};
  const quantity = positiveInteger(checkout.quantity ?? metadata.quantity);
  const amountRaw = Number(session.amount_total ?? stored.amount_total);
  const amountTotal = Number.isSafeInteger(amountRaw) && amountRaw >= 0 ? amountRaw : undefined;
  const currency = optionalString(session.currency ?? stored.currency)?.toLowerCase();
  const lastError = record(checkout.lastFulfillmentError);
  const details = record(lastError?.details);
  const errorMessage = [lastError?.message, details?.lastError, lastError?.lastError, checkout.manualRefundReviewReason]
    .map(firstErrorLine)
    .find(Boolean);
  let authSubject: string | undefined;
  try {
    const identity = normalizeStripeCheckoutIdentity(checkout);
    authSubject = identity.ownerKind === 'anonymous' ? identity.authSubject : undefined;
  } catch {}
  return {
    dropId: args.dropId,
    sessionId: args.sessionId,
    owner: optionalString(checkout.owner) || '',
    ...(authSubject ? { authSubject } : {}),
    ...(quantity !== null ? { quantity } : {}),
    ...(amountTotal !== undefined ? { amountTotal } : {}),
    ...(currency && /^[a-z]{3}$/.test(currency) ? { currency } : {}),
    ...(optionalMillis(checkout.createdAt) !== undefined ? { createdAt: optionalMillis(checkout.createdAt) } : {}),
    ...(optionalMillis(checkout.failedAt) !== undefined ? { failedAt: optionalMillis(checkout.failedAt) } : {}),
    ...(optionalString(checkout.manualRefundReviewReason)
      ? { manualRefundReviewReason: optionalString(checkout.manualRefundReviewReason) }
      : {}),
    ...(errorMessage ? { errorMessage } : {}),
    address: manualReviewAddress(args.session, args.canViewSensitiveAddress),
  };
}
