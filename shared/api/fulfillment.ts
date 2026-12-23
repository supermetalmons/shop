import type {
  AddFulfillmentOrderToShipStationRequest,
  AddFulfillmentOrderToShipStationResponse,
  FulfillmentManualReviewCursor,
  FulfillmentManualReviewPage,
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
import type { FulfillmentStatus } from '../fulfillmentStatus.ts';
import { route } from './route.ts';

type PageRequest<Cursor> = { dropId: string; limit?: number; cursor?: Cursor | null };
export type FulfillmentOrdersRequest = PageRequest<FulfillmentOrdersCursor>;
export type FulfillmentManualReviewRequest = PageRequest<FulfillmentManualReviewCursor>;
type FulfillmentOrdersResponse = { orders: FulfillmentOrder[]; nextCursor?: FulfillmentOrdersCursor | null };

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
  orders: route<FulfillmentOrdersRequest, FulfillmentOrdersResponse>()('/fulfillment/orders'),
  manualReview: route<FulfillmentManualReviewRequest, FulfillmentManualReviewPage>()('/fulfillment/manual-review-checkouts'),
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
