import type {
  AddFulfillmentOrderToShipStationRequest,
  FulfillmentShipStationAddressCorrectionDetails,
  FulfillmentStatus,
  PurchaseFulfillmentShipStationLabelRequest,
  ShipStationAddressPatch,
  ShipStationEditableAddressField,
  ShipStationPackageInput,
  VoidFulfillmentShipStationLabelRequest,
} from '../types';
import { SHIPSTATION_EDITABLE_ADDRESS_FIELDS } from '../types';
import type {
  GetFulfillmentShipStationLabelRequest, ShipStationPurchaseAction,
} from '../../shared/contracts.ts';
import {
  fulfillmentRoutes,
  type FulfillmentManualReviewRequest,
  type FulfillmentOrdersRequest,
} from '../../shared/api/fulfillment.ts';
import { endpoint } from './endpoint';
import {
  FULFILLMENT_EXPECTED_STATUS_HEADER,
  FULFILLMENT_ORDER_TRACKING_HEADER,
  FULFILLMENT_ORDER_TRACKING_VERSIONED,
  FULFILLMENT_TRACKING_HEADER,
} from '../../shared/fulfillmentTracking.ts';
import {
  callProfileApi as defaultCallProfileApi,
  ProfileApiError,
  type AuthenticatedApiCall,
} from './transport';
import { hasExactKeys, isRecord } from '../../shared/api/validation.ts';

export function parseFulfillmentShipStationAddressCorrectionDetails(
  value: unknown,
): FulfillmentShipStationAddressCorrectionDetails | null {
  if (!isRecord(value) || !hasExactKeys(value, ['kind', 'fields'])) return null;
  if (value.kind !== 'shipstation-address-correction' || !Array.isArray(value.fields) || !value.fields.length) {
    return null;
  }
  const supported = new Set<string>(SHIPSTATION_EDITABLE_ADDRESS_FIELDS);
  if (!value.fields.every((field) => typeof field === 'string' && supported.has(field))) return null;
  const fields = value.fields as ShipStationEditableAddressField[];
  if (new Set(fields).size !== fields.length) return null;
  const canonical = SHIPSTATION_EDITABLE_ADDRESS_FIELDS.filter((field) => fields.includes(field));
  if (canonical.some((field, index) => fields[index] !== field)) return null;
  return { kind: 'shipstation-address-correction', fields: [...fields] };
}

export function fulfillmentShipStationAddressCorrectionDetails(
  error: unknown,
): FulfillmentShipStationAddressCorrectionDetails | null {
  if (!(error instanceof ProfileApiError) || error.code !== 'failed-precondition') return null;
  return parseFulfillmentShipStationAddressCorrectionDetails(error.details);
}

export function addFulfillmentOrderToShipStationRequestPayload(
  deliveryId: number,
  dropId: string,
  packageInput?: ShipStationPackageInput,
  addressPatch?: ShipStationAddressPatch,
): AddFulfillmentOrderToShipStationRequest {
  return {
    deliveryId,
    dropId,
    ...(packageInput ? { package: packageInput } : {}),
    ...(addressPatch ? { addressPatch } : {}),
  };
}

const getOrders = endpoint(fulfillmentRoutes.orders, 'Invalid fulfillment orders response');
const getDuplicates = endpoint(fulfillmentRoutes.duplicateFigures, 'Invalid fulfillment duplicate figures response');
const getManualReviewCount = endpoint(fulfillmentRoutes.manualReviewCount, 'Invalid fulfillment manual-review count');
const getManualReview = endpoint(fulfillmentRoutes.manualReview, 'Invalid fulfillment manual-review response');
const updateStatus = endpoint(fulfillmentRoutes.orderStatus, 'Invalid fulfillment status response');
const updateAddress = endpoint(fulfillmentRoutes.orderAddress, 'Invalid fulfillment address response');
const addShipment = endpoint(fulfillmentRoutes.shipment, 'Invalid fulfillment ShipStation shipment response');
const getRates = endpoint(fulfillmentRoutes.rates, 'Invalid fulfillment ShipStation rates response');
const getLabel = endpoint(fulfillmentRoutes.label, 'Invalid fulfillment ShipStation label response');
const purchaseLabel = endpoint(fulfillmentRoutes.labelPurchase,
  'Invalid fulfillment ShipStation label purchase response. Check purchase status before retrying.');
const voidLabel = endpoint(fulfillmentRoutes.labelVoid, 'Invalid fulfillment ShipStation label void response');

const versionedTrackingHeaders = { [FULFILLMENT_ORDER_TRACKING_HEADER]: FULFILLMENT_ORDER_TRACKING_VERSIONED };
const orderTrackingOptions = { headers: {
  [FULFILLMENT_TRACKING_HEADER]: 'label',
  ...versionedTrackingHeaders,
} };

function purchaseAction(error: unknown): ShipStationPurchaseAction {
  if (!(error instanceof ProfileApiError)) return 'check-status';
  if (error.status === 503 && error.code === 'commerce-maintenance') return 'review';
  if ((error.status === 400 && error.code === 'invalid-argument') ||
    (error.status === 401 && error.code === 'unauthenticated') ||
    (error.status === 403 && error.code === 'permission-denied') ||
    (error.status === 404 && error.code === 'not-found')) return 'review';
  const rateLimited = error.status === 429 && error.code === 'resource-exhausted';
  const conflict = error.status === 409 && (error.code === 'aborted' || error.code === 'failed-precondition');
  if (!rateLimited && !conflict) return 'check-status';
  const { details } = error;
  if (!isRecord(details) || !hasExactKeys(details, ['kind', 'action']) ||
    details.kind !== 'shipstation-label-purchase') return 'check-status';
  const { action } = details;
  return action === 'review' || action === 'refresh-rates' ? action : 'check-status';
}

export class ShipStationPurchaseError extends Error {
  constructor(readonly action: ShipStationPurchaseAction, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Failed to purchase the ShipStation label', { cause });
    this.name = 'ShipStationPurchaseError';
  }
}

export function createFulfillmentApiClient(
  callProfileApi: AuthenticatedApiCall = defaultCallProfileApi,
) {
  function listFulfillmentOrders(args: FulfillmentOrdersRequest, signal?: AbortSignal) {
    const page = { limit: args.limit, cursor: args.cursor || undefined };
    const request: FulfillmentOrdersRequest = args.dropIds
      ? { ...page, dropIds: args.dropIds, visibility: args.visibility, includeUndated: true }
      : {
          ...page, dropId: args.dropId,
          ...(args.includeUndated && { includeUndated: true }),
          ...(args.visibility !== undefined && { visibility: args.visibility }),
        };
    return getOrders(callProfileApi, request, undefined, { headers: versionedTrackingHeaders, ...(signal && { signal }) });
  }

  function listFulfillmentDuplicateFigures(request: { dropId: string }, signal?: AbortSignal) {
    return getDuplicates(callProfileApi, { dropId: request.dropId }, undefined, { signal });
  }

  function getFulfillmentManualReviewCount(dropIds: readonly string[], signal?: AbortSignal) {
    return getManualReviewCount(callProfileApi, { dropIds }, undefined, { signal });
  }

  function listFulfillmentManualReviewCheckouts(args: FulfillmentManualReviewRequest, signal?: AbortSignal) {
    return getManualReview(callProfileApi, {
      ...(args.dropIds ? { dropIds: args.dropIds } : { dropId: args.dropId }),
      ...(args.limit === undefined ? {} : { limit: args.limit }),
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
    }, undefined, { signal });
  }

  function updateFulfillmentStatus(
    deliveryId: number,
    status: FulfillmentStatus | '' | null,
    dropId: string,
    expectedStatus: FulfillmentStatus | '',
    tracking?: string | { mode: 'preserve' | 'carrier'; value: string },
  ) {
    // Older Workers use the displayed value and interpret an omitted field as a clear.
    const trackingCode = typeof tracking === 'object' ? tracking.value : tracking;
    return updateStatus(callProfileApi, {
      deliveryId,
      status,
      dropId,
      ...(trackingCode != null ? { trackingCode } : {}),
    }, undefined, { headers: {
      [FULFILLMENT_EXPECTED_STATUS_HEADER]: expectedStatus || 'unset',
      ...versionedTrackingHeaders,
      ...(typeof tracking === 'object' ? { [FULFILLMENT_TRACKING_HEADER]: tracking.mode } : {}),
    } });
  }

  function updateFulfillmentAddress(deliveryId: number, full: string, dropId: string) {
    return updateAddress(callProfileApi, { deliveryId, full, dropId });
  }

  function addFulfillmentOrderToShipStation(
    deliveryId: number,
    dropId: string,
    packageInput?: ShipStationPackageInput,
    addressPatch?: ShipStationAddressPatch,
  ) {
    return addShipment(callProfileApi,
      addFulfillmentOrderToShipStationRequestPayload(deliveryId, dropId, packageInput, addressPatch), undefined, orderTrackingOptions);
  }

  function getFulfillmentShipStationRates(deliveryId: number, dropId: string, packageInput?: ShipStationPackageInput) {
    return getRates(callProfileApi, { deliveryId, dropId, ...(packageInput ? { package: packageInput } : {}) },
      undefined, orderTrackingOptions);
  }

  async function purchaseFulfillmentShipStationLabel(args: PurchaseFulfillmentShipStationLabelRequest) {
    let failedBeforeDispatch = false;
    try {
      return await purchaseLabel(callProfileApi, args, undefined, {
        ...orderTrackingOptions,
        onPreDispatchFailure: () => { failedBeforeDispatch = true; },
      });
    } catch (error) {
      throw new ShipStationPurchaseError(failedBeforeDispatch ? 'review' : purchaseAction(error), error);
    }
  }

  function getFulfillmentShipStationLabel(
    deliveryId: number, dropId: string, confirmLabel?: GetFulfillmentShipStationLabelRequest['confirmLabel'],
  ) {
    return getLabel(callProfileApi, { deliveryId, dropId, ...(confirmLabel ? { confirmLabel } : {}) }, undefined, orderTrackingOptions);
  }

  function voidFulfillmentShipStationLabel(args: VoidFulfillmentShipStationLabelRequest) {
    return voidLabel(callProfileApi, args, undefined, orderTrackingOptions);
  }

  return {
    addFulfillmentOrderToShipStation,
    getFulfillmentManualReviewCount,
    getFulfillmentShipStationLabel,
    getFulfillmentShipStationRates,
    listFulfillmentDuplicateFigures,
    listFulfillmentManualReviewCheckouts,
    listFulfillmentOrders,
    purchaseFulfillmentShipStationLabel,
    updateFulfillmentAddress,
    updateFulfillmentStatus,
    voidFulfillmentShipStationLabel,
  };
}

const fulfillmentApiClient = createFulfillmentApiClient();

export const {
  addFulfillmentOrderToShipStation,
  getFulfillmentManualReviewCount,
  getFulfillmentShipStationLabel,
  getFulfillmentShipStationRates,
  listFulfillmentDuplicateFigures,
  listFulfillmentManualReviewCheckouts,
  listFulfillmentOrders,
  purchaseFulfillmentShipStationLabel,
  updateFulfillmentAddress,
  updateFulfillmentStatus,
  voidFulfillmentShipStationLabel,
} = fulfillmentApiClient;
