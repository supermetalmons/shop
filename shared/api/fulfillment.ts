import type {
  AddFulfillmentOrderToShipStationRequest,
  FulfillmentManualReviewCursor,
  FulfillmentOrder,
  FulfillmentOrdersCursor,
  FulfillmentTrackingResponse,
  GetFulfillmentShipStationLabelRequest,
  GetFulfillmentShipStationRatesRequest,
  PurchaseFulfillmentShipStationLabelRequest,
  UpdateFulfillmentAddressRequest,
  VoidFulfillmentShipStationLabelRequest,
} from '../contracts.ts';
import { parseFulfillmentDuplicateFigures } from '../fulfillmentDuplicates.ts';
import type { ManualReviewSelection } from '../fulfillmentManualReviewPagination.ts';
import type { FulfillmentOrderVisibilityFilter } from '../fulfillmentOrderVisibility.ts';
import { parseFulfillmentManualReviewCount, parseFulfillmentManualReviewResponse, parseFulfillmentOrdersResponse } from '../fulfillmentOrders.ts';
import type { FulfillmentStatus } from '../fulfillmentStatus.ts';
import { isActiveShipStationLabel } from '../fulfillmentTracking.ts';
import {
  parseAddFulfillmentOrderToShipStation,
  parseFulfillmentStatusUpdate,
  parseGetFulfillmentShipStationLabel,
  parseGetFulfillmentShipStationRates,
  parsePurchaseFulfillmentShipStationLabel,
  parseUpdateFulfillmentAddress,
  parseVoidFulfillmentShipStationLabel,
} from '../fulfillmentWrites.ts';
import { validatedRoute } from './validatedRoute.ts';

export type FulfillmentOrdersRequest = { limit?: number; cursor?: FulfillmentOrdersCursor | null } & (
  | { dropId: string; dropIds?: never; includeUndated?: boolean; visibility?: FulfillmentOrderVisibilityFilter }
  | { dropIds: readonly string[]; dropId?: never; includeUndated: true; visibility: FulfillmentOrderVisibilityFilter }
);
export type FulfillmentManualReviewRequest = ManualReviewSelection & { limit?: number; cursor?: FulfillmentManualReviewCursor | null };

type UpdateFulfillmentStatusRequest = {
  deliveryId: number;
  dropId: string;
  status: FulfillmentStatus | '' | null;
  trackingCode?: string;
};

export type DeliveryOrderFulfillmentResponse = FulfillmentTrackingResponse & {
  deliveryId: number;
  fulfillmentStatus: FulfillmentStatus | '';
  buyerOrderShippedEmailState?: FulfillmentOrder['buyerOrderShippedEmailState'];
};

function forDelivery<T extends { deliveryId: number }>(request: { deliveryId: number }, result: T | null) {
  return result?.deliveryId === request.deliveryId ? result : null;
}

export const fulfillmentRoutes = {
  orders: validatedRoute('/fulfillment/orders', parseFulfillmentOrdersResponse),
  duplicateFigures: validatedRoute('/fulfillment/duplicate-figures', parseFulfillmentDuplicateFigures),
  manualReviewCount: validatedRoute('/fulfillment/manual-review-count', parseFulfillmentManualReviewCount),
  manualReview: validatedRoute('/fulfillment/manual-review-checkouts', parseFulfillmentManualReviewResponse),
  orderStatus: validatedRoute('/fulfillment/order-status', (value, request: UpdateFulfillmentStatusRequest) => {
    const result = forDelivery(request, parseFulfillmentStatusUpdate(value));
    return result?.fulfillmentStatus === (request.status ?? '') ? result : null;
  }),
  orderAddress: validatedRoute('/fulfillment/order-address', (value, request: UpdateFulfillmentAddressRequest) => {
    const result = forDelivery(request, parseUpdateFulfillmentAddress(value));
    return result?.address.full === request.full.trim() ? result : null;
  }),
  shipment: validatedRoute('/fulfillment/shipstation-shipment', (value, request: AddFulfillmentOrderToShipStationRequest) =>
    forDelivery(request, parseAddFulfillmentOrderToShipStation(value)), 65_000),
  rates: validatedRoute('/fulfillment/shipstation-rates', (value, request: GetFulfillmentShipStationRatesRequest) =>
    forDelivery(request, parseGetFulfillmentShipStationRates(value)), 65_000),
  label: validatedRoute('/fulfillment/shipstation-label', (value, request: GetFulfillmentShipStationLabelRequest) => {
    const result = forDelivery(request, parseGetFulfillmentShipStationLabel(value));
    const confirmed = request.confirmLabel;
    if (confirmed && (!result || result.purchaseUnknown || result.shipmentId !== confirmed.shipmentId.trim() ||
      result.label?.labelId !== confirmed.labelId.trim() || !isActiveShipStationLabel(result.label) ||
      (result.fulfillmentTrackingVersion ?? 0) <= confirmed.orderVersion)) return null;
    return result;
  }, 50_000),
  labelPurchase: validatedRoute('/fulfillment/shipstation-label-purchase', (value, request: PurchaseFulfillmentShipStationLabelRequest) =>
    forDelivery(request, parsePurchaseFulfillmentShipStationLabel(value)), 65_000),
  labelVoid: validatedRoute('/fulfillment/shipstation-label-void', (value, request: VoidFulfillmentShipStationLabelRequest) => {
    const result = forDelivery(request, parseVoidFulfillmentShipStationLabel(value));
    if (result && result.label.labelId !== request.labelId.trim()) {
      throw new Error('ShipStation returned a different label. Check its status again.');
    }
    return result;
  }, 65_000),
};
