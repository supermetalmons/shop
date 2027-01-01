import * as z from 'zod/mini';
import type { FulfillmentManualReviewRequest, FulfillmentOrdersRequest } from './api/fulfillment.ts';
import { normalizeDropId } from './deploymentCore.ts';
import { parseDmxFulfillmentProof } from './ethereum/dmxFulfillment.ts';
import { DMX_STRIPE_FULFILLMENT_MODE, isDmxStripeDropId } from './ethereum/dmxStripe.ts';
import { DEFAULT_MANUAL_REVIEW_LIMIT, isFulfillmentManualReviewCursor } from './fulfillmentManualReviewPagination.ts';
import { matchesFulfillmentVisibility } from './fulfillmentOrderVisibility.ts';
import { isFulfillmentOrdersCursor } from './fulfillmentOrdersPagination.ts';
import { DMX_REDEMPTION_DELIVERY_ORDER_SOURCE } from './fulfillmentSources.ts';
import { FULFILLMENT_STATUS_OPTIONS } from './fulfillmentStatus.ts';
import { parseShipStationPackage, type ShipStationPackageInput } from './shipstationPackage.ts';

const id = z.int().check(z.positive());
const count = z.int().check(z.nonnegative());
const optionalString = z.optional(z.string());
const optionalTime = z.optional(z.number());
const nonempty = z.string().check(z.minLength(1));
const currency = z.string().check(z.regex(/^[a-z]{3}$/));

const addressFields = {
  label: optionalString,
  email: optionalString,
  phone: optionalString,
  country: optionalString,
  countryCode: optionalString,
};
const address = z.strictObject({
  ...addressFields,
  hint: optionalString,
  encrypted: optionalString,
  full: z.nullish(z.string()),
});
export const fulfillmentAddressUpdate = z.strictObject({
  deliveryId: id,
  address: z.strictObject({
    ...addressFields,
    full: nonempty.check(z.maxLength(2048)),
    encrypted: nonempty.check(z.maxLength(12 * 1024)),
    hint: z.string().check(z.maxLength(256)),
  }),
});

const claimFields = {
  assetId: optionalString,
  receiptClaimCode: optionalString,
  receiptClaimStatus: optionalString,
};
const box = z.strictObject({ boxId: id, dudeIds: z.array(id), claimCode: optionalString, ...claimFields });
const cardClaim = z.strictObject({ figureId: id, ...claimFields });

export const shipStationMoney = z.strictObject({ currency, amount: z.number().check(z.nonnegative()) });
export const fulfillmentShipStationPackage = z.custom<ShipStationPackageInput>(value => {
  if (Array.isArray(value)) return false;
  const parsed = parseShipStationPackage(value);
  if (!parsed) return false;
  const fields = Object.keys(parsed);
  return Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
});
export const fulfillmentShipStationLabel = z.strictObject({
  labelId: nonempty,
  shipmentId: nonempty,
  status: z.enum(['processing', 'completed', 'error', 'voided']),
  rateId: z.optional(nonempty),
  trackingNumber: z.optional(nonempty),
  trackable: z.optional(z.boolean()),
  carrierId: z.optional(nonempty),
  carrierCode: z.optional(nonempty),
  carrierName: z.optional(nonempty),
  serviceCode: z.optional(nonempty),
  serviceName: z.optional(nonempty),
  shipmentCost: z.optional(shipStationMoney),
  insuranceCost: z.optional(shipStationMoney),
  totalCost: z.optional(shipStationMoney),
  purchasedAt: optionalTime,
  purchasedBy: z.optional(nonempty),
});

export function validTrackingCode(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

const order = z.object({
  dropId: z.string(),
  deliveryId: id,
  owner: z.string(),
  source: optionalString,
  fulfillmentMode: optionalString,
  dmx: z.optional(z.unknown()),
  dmxRedemption: z.optional(z.unknown()),
  ethereumTransaction: z.optional(z.strictObject({
    chainId: z.literal([1, 11155111, 31337]),
    hash: z.string().check(z.regex(/^0x[0-9a-fA-F]{64}$/)),
  })),
  stripeChargeback: z.optional(z.boolean()),
  status: z.string(),
  createdAt: optionalTime,
  processedAt: optionalTime,
  fulfillmentStatus: z.optional(z.enum(FULFILLMENT_STATUS_OPTIONS)),
  fulfillmentTrackingCode: z.optional(z.string().check(z.refine(validTrackingCode))),
  fulfillmentTrackingVersion: z.optional(id),
  fulfillmentUpdatedAt: optionalTime,
  buyerOrderShippedEmailState: z.optional(z.enum(['pending', 'queued'])),
  fulfillmentInternalStatus: optionalString,
  shipstationShipmentId: z.optional(z.string().check(z.refine(value => Boolean(value.trim())))),
  shipstationAddedAt: optionalTime,
  shipstationPackage: z.optional(fulfillmentShipStationPackage),
  shipstationPackageCount: z.optional(count),
  shipstationLabel: z.optional(fulfillmentShipStationLabel),
  shipstationUnlinkedLabelError: z.optional(z.literal(true)),
  shipstationPurchaseUnknown: z.optional(z.boolean()),
  address,
  boxes: z.array(box),
  looseDudes: z.array(id),
  relics: z._default(z.array(id), () => []),
  cardClaims: z.array(cardClaim),
});

function checkedOrder(value: z.infer<typeof order>) {
  const { dropId } = value;
  const { shipstationLabel, shipstationShipmentId, shipstationUnlinkedLabelError, ethereumTransaction } = value;
  if (shipstationUnlinkedLabelError && (shipstationShipmentId || shipstationLabel)) return null;
  if (shipstationLabel && shipstationLabel.shipmentId !== shipstationShipmentId) return null;
  if (ethereumTransaction && value.source !== DMX_REDEMPTION_DELIVERY_ORDER_SOURCE &&
    (value.source !== 'ethereum' || ethereumTransaction.chainId === 1)) return null;

  const { dmx, dmxRedemption, ...fields } = value;
  const evidence = parseDmxFulfillmentProof(value, dropId);
  if (isDmxStripeDropId(dropId)) {
    if (!evidence || fields.boxes.length || fields.cardClaims.length || fields.relics.length ||
      fields.looseDudes.length !== evidence.proof.cardIds.length || new Set(fields.looseDudes).size !== fields.looseDudes.length ||
      !fields.looseDudes.every(id => evidence.proof.cardIds.includes(id))) return null;
    if (evidence.kind === 'redemption' && (ethereumTransaction?.chainId !== evidence.proof.chainId ||
      ethereumTransaction.hash !== evidence.proof.transactionHash)) return null;
  } else if (dmx !== undefined || dmxRedemption !== undefined ||
    fields.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE || fields.source === DMX_REDEMPTION_DELIVERY_ORDER_SOURCE) return null;
  return {
    ...fields,
    ...(evidence?.kind === 'stripe' ? { dmx: evidence.proof } : {}),
    ...(evidence?.kind === 'redemption' ? { dmxRedemption: evidence.proof } : {}),
  };
}

export type FulfillmentOrderAddress = z.infer<typeof address>;
export type UpdateFulfillmentAddressResponse = z.infer<typeof fulfillmentAddressUpdate>;
export type FulfillmentOrderBox = z.infer<typeof box>;
export type FulfillmentOrderCardClaim = z.infer<typeof cardClaim>;
export type ShipStationMoney = z.infer<typeof shipStationMoney>;
export type FulfillmentShipStationLabel = z.infer<typeof fulfillmentShipStationLabel>;
export type FulfillmentOrder = NonNullable<ReturnType<typeof checkedOrder>>;

const ordersPage = z.object({ orders: z.array(order), nextCursor: z.optional(z.unknown()) });

export function parseFulfillmentOrdersResponse(value: unknown, request: FulfillmentOrdersRequest) {
  const dropIds = request.dropIds?.map(id => normalizeDropId(id));
  const selected = new Set(dropIds ?? [normalizeDropId(request.dropId ?? '')]);
  const page = ordersPage.safeParse(value).data;
  if (!selected.size || selected.has('') || !page) return null;
  const { nextCursor } = page;
  if (request.includeUndated && nextCursor === undefined) return null;
  if (nextCursor != null && !isFulfillmentOrdersCursor(nextCursor, request.cursor, request.includeUndated, dropIds)) return null;
  const orders: FulfillmentOrder[] = [];
  for (const entry of page.orders) {
    if (!selected.has(entry.dropId)) return null;
    const parsed = checkedOrder(entry);
    if (!parsed || (request.visibility && !matchesFulfillmentVisibility(parsed, request.visibility))) return null;
    orders.push(parsed);
  }
  return { orders, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

const manualReviewCount = z.strictObject({ dropIds: z.array(nonempty), count });

export function parseFulfillmentManualReviewCount(value: unknown, request: { dropIds: readonly string[] }) {
  const result = manualReviewCount.safeParse(value).data;
  if (!result || !result.dropIds.length || result.dropIds.length !== request.dropIds.length ||
    result.dropIds.some((id, index) => id !== normalizeDropId(request.dropIds[index]))) return null;
  return result;
}

const manualReviewCheckout = z.object({
  dropId: z.string(),
  sessionId: z.string(),
  owner: z.string(),
  authSubject: optionalString,
  quantity: z.optional(id),
  amountTotal: z.optional(count),
  currency: z.optional(currency),
  createdAt: optionalTime,
  failedAt: optionalTime,
  manualRefundReviewReason: optionalString,
  errorMessage: optionalString,
  address,
});
const manualReviewPage = z.object({ checkouts: z.array(manualReviewCheckout), nextCursor: z.unknown() });

export type FulfillmentManualReviewCheckout = z.infer<typeof manualReviewCheckout>;
export type FulfillmentManualReviewPage = NonNullable<ReturnType<typeof parseFulfillmentManualReviewResponse>>;

export function parseFulfillmentManualReviewResponse(value: unknown, request: FulfillmentManualReviewRequest) {
  const dropIds = (request.dropIds ?? [request.dropId]).map(id => normalizeDropId(id));
  const page = manualReviewPage.safeParse(value).data;
  if (!dropIds.length || dropIds.includes('') || !page || page.checkouts.length > (request.limit ?? DEFAULT_MANUAL_REVIEW_LIMIT) ||
    page.checkouts.some(checkout => !dropIds.includes(checkout.dropId))) return null;
  const { nextCursor, checkouts } = page;
  if (nextCursor !== null && !isFulfillmentManualReviewCursor(nextCursor, dropIds, request.cursor)) return null;
  return { checkouts, nextCursor };
}
