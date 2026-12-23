import type {
  AddFulfillmentOrderToShipStationRequest,
  AddFulfillmentOrderToShipStationResponse,
  FulfillmentManualReviewCursor,
  FulfillmentOrder,
  FulfillmentOrdersCursor,
  FulfillmentTrackingResponse,
  GetFulfillmentShipStationLabelRequest,
  GetFulfillmentShipStationLabelResponse,
  GetFulfillmentShipStationRatesRequest,
  GetFulfillmentShipStationRatesResponse,
  PurchaseFulfillmentShipStationLabelRequest,
  PurchaseFulfillmentShipStationLabelResponse,
  UpdateFulfillmentAddressRequest,
  UpdateFulfillmentAddressResponse,
  VoidFulfillmentShipStationLabelRequest,
  VoidFulfillmentShipStationLabelResponse,
} from '../contracts.ts';
import { parseFulfillmentManualReviewResponse, parseFulfillmentOrdersResponse } from '../fulfillmentOrders.ts';
import type { FulfillmentStatus } from '../fulfillmentStatus.ts';
import { route } from './route.ts';
import { validatedRoute } from './validatedRoute.ts';

type PageRequest<Cursor> = { dropId: string; limit?: number; cursor?: Cursor | null };
export type FulfillmentOrdersRequest = PageRequest<FulfillmentOrdersCursor> & { includeUndated?: boolean };
export type FulfillmentManualReviewRequest = PageRequest<FulfillmentManualReviewCursor>;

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

export const fulfillmentRoutes = {
  orders: validatedRoute('/fulfillment/orders', parseFulfillmentOrdersResponse),
  manualReview: validatedRoute('/fulfillment/manual-review-checkouts', parseFulfillmentManualReviewResponse),
  orderStatus: route<UpdateFulfillmentStatusRequest, DeliveryOrderFulfillmentResponse>()('/fulfillment/order-status'),
  orderAddress: route<UpdateFulfillmentAddressRequest, UpdateFulfillmentAddressResponse>()('/fulfillment/order-address'),
  shipment: route<AddFulfillmentOrderToShipStationRequest, AddFulfillmentOrderToShipStationResponse>()(
    '/fulfillment/shipstation-shipment', 65_000,
  ),
  rates: route<GetFulfillmentShipStationRatesRequest, GetFulfillmentShipStationRatesResponse>()(
    '/fulfillment/shipstation-rates', 65_000,
  ),
  label: route<GetFulfillmentShipStationLabelRequest, GetFulfillmentShipStationLabelResponse>()(
    '/fulfillment/shipstation-label', 50_000,
  ),
  labelPurchase: route<PurchaseFulfillmentShipStationLabelRequest, PurchaseFulfillmentShipStationLabelResponse>()(
    '/fulfillment/shipstation-label-purchase', 65_000,
  ),
  labelVoid: route<VoidFulfillmentShipStationLabelRequest, VoidFulfillmentShipStationLabelResponse>()(
    '/fulfillment/shipstation-label-void', 65_000,
  ),
};
