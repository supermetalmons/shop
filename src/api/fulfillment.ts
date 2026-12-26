import type {
  AddFulfillmentOrderToShipStationRequest,
  AddFulfillmentOrderToShipStationResponse,
  FulfillmentOrder,
  FulfillmentShipStationAddressCorrectionDetails,
  FulfillmentStatus,
  GetFulfillmentShipStationLabelResponse,
  GetFulfillmentShipStationRatesResponse,
  PurchaseFulfillmentShipStationLabelRequest,
  PurchaseFulfillmentShipStationLabelResponse,
  ShipStationAddressPatch,
  ShipStationEditableAddressField,
  ShipStationPackageInput,
  UpdateFulfillmentAddressResponse,
  VoidFulfillmentShipStationLabelRequest,
  VoidFulfillmentShipStationLabelResponse,
} from '../types';
import { SHIPSTATION_EDITABLE_ADDRESS_FIELDS } from '../types';
import type {
  FulfillmentTrackingResponse, GetFulfillmentShipStationLabelRequest, ShipStationPurchaseAction,
} from '../../shared/contracts.ts';
import {
  fulfillmentRoutes,
  type DeliveryOrderFulfillmentResponse,
  type FulfillmentManualReviewRequest,
  type FulfillmentOrdersRequest,
} from '../../shared/api/fulfillment.ts';
import { endpoint } from './endpoint';
import {
  fulfillmentAddressUpdate,
  fulfillmentShipStationLabel,
  fulfillmentShipStationPackage,
  shipStationMoney,
  validTrackingCode,
} from '../../shared/fulfillmentOrders.ts';
import { isPositiveSafeInteger } from '../../shared/positiveInteger.ts';
import {
  FULFILLMENT_EXPECTED_STATUS_HEADER,
  FULFILLMENT_ORDER_TRACKING_HEADER,
  FULFILLMENT_ORDER_TRACKING_VERSIONED,
  FULFILLMENT_TRACKING_HEADER,
  isActiveShipStationLabel,
} from '../../shared/fulfillmentTracking.ts';
import {
  callProfileApi as defaultCallProfileApi,
  ProfileApiError,
  type AuthenticatedApiCall,
} from './transport';
import { hasExactKeys, hasExactRequiredAndOptionalKeys, isRecord } from './validation';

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

const ORDER_TRACKING_KEYS = ['fulfillmentTrackingCode', 'fulfillmentTrackingVersion'] as const;

function parseOrderTracking(
  value: Record<string, unknown>,
  legacyCode: 'string' | 'nullable' | 'absent' = 'nullable',
): FulfillmentTrackingResponse | null {
  const { fulfillmentTrackingCode, fulfillmentTrackingVersion } = value;
  if (fulfillmentTrackingCode != null && !validTrackingCode(fulfillmentTrackingCode)) return null;
  if (Object.hasOwn(value, 'fulfillmentTrackingVersion')) {
    if (!isPositiveSafeInteger(fulfillmentTrackingVersion) ||
      !Object.hasOwn(value, 'fulfillmentTrackingCode') || fulfillmentTrackingCode === undefined) return null;
    return { fulfillmentTrackingCode, fulfillmentTrackingVersion };
  }
  if (legacyCode === 'absent' && Object.hasOwn(value, 'fulfillmentTrackingCode')) return null;
  if (legacyCode === 'string' && fulfillmentTrackingCode === null) return null;
  return fulfillmentTrackingCode === undefined ? {} : { fulfillmentTrackingCode };
}

export function parseFulfillmentStatusUpdate(value: unknown): DeliveryOrderFulfillmentResponse | null {
  if (!isRecord(value)) return null;
  if (!hasExactRequiredAndOptionalKeys(
    value,
    ['deliveryId', 'fulfillmentStatus'],
    ['buyerOrderShippedEmailState', ...ORDER_TRACKING_KEYS],
  )) return null;
  const tracking = parseOrderTracking(value, 'string');
  if (!tracking) return null;
  if (!Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) <= 0) return null;
  if (value.fulfillmentStatus !== '' && value.fulfillmentStatus !== 'Preparing' && value.fulfillmentStatus !== 'Shipped') return null;
  if (
    value.buyerOrderShippedEmailState !== undefined &&
    value.buyerOrderShippedEmailState !== 'pending' &&
    value.buyerOrderShippedEmailState !== 'queued'
  ) return null;
  return {
    ...(value.buyerOrderShippedEmailState === 'pending' || value.buyerOrderShippedEmailState === 'queued'
      ? { buyerOrderShippedEmailState: value.buyerOrderShippedEmailState }
      : {}),
    deliveryId: Number(value.deliveryId),
    fulfillmentStatus: value.fulfillmentStatus,
    ...tracking,
  };
}

export function parseUpdateFulfillmentAddress(value: unknown): UpdateFulfillmentAddressResponse | null {
  return fulfillmentAddressUpdate.safeParse(value).data ?? null;
}

function parseShipStationMoney(value: unknown) {
  return shipStationMoney.safeParse(value).data ?? null;
}

function parseShipStationPackageResponse(value: unknown): ShipStationPackageInput | null {
  return fulfillmentShipStationPackage.safeParse(value).data ?? null;
}

function parseFulfillmentShipStationLabel(value: unknown) {
  return fulfillmentShipStationLabel.safeParse(value).data ?? null;
}

export function parseAddFulfillmentOrderToShipStation(
  value: unknown,
): AddFulfillmentOrderToShipStationResponse | null {
  if (!isRecord(value)) return null;
  const required = ['deliveryId', 'shipmentId', 'alreadyAdded'] as const;
  if (!hasExactRequiredAndOptionalKeys(value, required, ['shipstationAddedAt', ...ORDER_TRACKING_KEYS])) return null;
  const tracking = parseOrderTracking(value);
  if (
    !Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) <= 0 ||
    typeof value.shipmentId !== 'string' || !value.shipmentId ||
    typeof value.alreadyAdded !== 'boolean' ||
    !tracking ||
    (value.shipstationAddedAt !== undefined && (
      typeof value.shipstationAddedAt !== 'number' ||
      !Number.isFinite(value.shipstationAddedAt) ||
      value.shipstationAddedAt <= 0
    ))
  ) return null;
  return {
    deliveryId: Number(value.deliveryId),
    shipmentId: value.shipmentId,
    alreadyAdded: value.alreadyAdded,
    ...tracking,
    ...(typeof value.shipstationAddedAt === 'number'
      ? { shipstationAddedAt: value.shipstationAddedAt }
      : {}),
  };
}

function validShipStationLabelRetry(value: Record<string, unknown>, label: FulfillmentOrder['shipstationLabel'] | null): boolean {
  return value.canRetryLabel === undefined ||
    (value.canRetryLabel === true && label?.status === 'error' && !value.purchaseUnknown);
}

export function parseGetFulfillmentShipStationLabel(value: unknown): GetFulfillmentShipStationLabelResponse | null {
  if (!isRecord(value)) return null;
  const required = ['deliveryId', 'shipmentId'] as const;
  const optional = ['label', 'labelDownloadUrl', 'purchaseUnknown', 'canConfirmLabel', 'canRetryLabel', ...ORDER_TRACKING_KEYS] as const;
  if (!hasExactRequiredAndOptionalKeys(value, required, optional)) return null;
  const tracking = parseOrderTracking(value);
  if (
    !tracking ||
    !Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) <= 0 ||
    typeof value.shipmentId !== 'string' || !value.shipmentId ||
    (value.labelDownloadUrl !== undefined &&
      (typeof value.labelDownloadUrl !== 'string' || !/^https:\/\//i.test(value.labelDownloadUrl))) ||
    (value.purchaseUnknown !== undefined && typeof value.purchaseUnknown !== 'boolean')
  ) return null;
  const label = value.label === undefined ? undefined : parseFulfillmentShipStationLabel(value.label);
  if (value.label !== undefined && (!label || label.shipmentId !== value.shipmentId)) return null;
  if (!validShipStationLabelRetry(value, label)) return null;
  if (value.canConfirmLabel !== undefined && (
    value.canConfirmLabel !== true || value.purchaseUnknown !== true || tracking.fulfillmentTrackingVersion === undefined ||
    value.labelDownloadUrl !== undefined || isActiveShipStationLabel(label)
  )) return null;
  return {
    deliveryId: Number(value.deliveryId),
    shipmentId: value.shipmentId,
    ...tracking,
    ...(label ? { label } : {}),
    ...(typeof value.labelDownloadUrl === 'string' ? { labelDownloadUrl: value.labelDownloadUrl } : {}),
    ...(typeof value.purchaseUnknown === 'boolean' ? { purchaseUnknown: value.purchaseUnknown } : {}),
    ...(value.canConfirmLabel === true ? { canConfirmLabel: true } : {}),
    ...(value.canRetryLabel === true ? { canRetryLabel: true } : {}),
  };
}

export function parsePurchaseFulfillmentShipStationLabel(
  value: unknown,
): PurchaseFulfillmentShipStationLabelResponse | null {
  if (!isRecord(value)) return null;
  const required = ['deliveryId', 'shipmentId', 'label', 'alreadyPurchased'] as const;
  if (!hasExactRequiredAndOptionalKeys(value, required, ['labelDownloadUrl', ...ORDER_TRACKING_KEYS])) return null;
  const tracking = parseOrderTracking(value);
  if (
    !tracking ||
    !Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) <= 0 ||
    typeof value.shipmentId !== 'string' || !value.shipmentId ||
    typeof value.alreadyPurchased !== 'boolean' ||
    (value.labelDownloadUrl !== undefined && (
      typeof value.labelDownloadUrl !== 'string' || !/^https:\/\//i.test(value.labelDownloadUrl)
    ))
  ) return null;
  const label = parseFulfillmentShipStationLabel(value.label);
  if (!label || label.shipmentId !== value.shipmentId) return null;
  return {
    deliveryId: Number(value.deliveryId),
    shipmentId: value.shipmentId,
    ...tracking,
    label,
    ...(typeof value.labelDownloadUrl === 'string' ? { labelDownloadUrl: value.labelDownloadUrl } : {}),
    alreadyPurchased: value.alreadyPurchased,
  };
}

export function parseVoidFulfillmentShipStationLabel(
  value: unknown,
): VoidFulfillmentShipStationLabelResponse | null {
  if (!isRecord(value)) return null;
  const required = ['deliveryId', 'shipmentId', 'label'] as const;
  if (!hasExactRequiredAndOptionalKeys(value, required, ORDER_TRACKING_KEYS)) return null;
  const tracking = parseOrderTracking(value, 'absent');
  if (
    !tracking ||
    !Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) <= 0 ||
    typeof value.shipmentId !== 'string' || !value.shipmentId
  ) return null;
  const label = parseFulfillmentShipStationLabel(value.label);
  if (!label || label.shipmentId !== value.shipmentId || label.status !== 'voided') return null;
  return {
    deliveryId: Number(value.deliveryId),
    shipmentId: value.shipmentId,
    ...tracking,
    label: { ...label, status: 'voided' },
  };
}

function parseFulfillmentShipStationRate(
  value: unknown,
): GetFulfillmentShipStationRatesResponse['rates'][number] | null {
  if (!isRecord(value)) return null;
  const requiredStrings = [
    'rateId',
    'shipmentId',
    'carrierId',
    'carrierCode',
    'carrierName',
    'serviceCode',
    'serviceName',
  ] as const;
  const requiredMoney = [
    'shippingAmount',
    'insuranceAmount',
    'confirmationAmount',
    'otherAmount',
    'totalAmount',
  ] as const;
  const optionalStrings = [
    'carrierNickname',
    'packageType',
    'rateType',
    'carrierDeliveryDays',
    'shipDate',
    'estimatedDeliveryDate',
  ] as const;
  const optional = [
    ...optionalStrings,
    'zone',
    'negotiatedRate',
    'trackable',
    'taxAmount',
    'deliveryDays',
  ] as const;
  const allowed = new Set<string>([
    ...requiredStrings,
    ...requiredMoney,
    ...optional,
    'guaranteedService',
    'warningMessages',
  ]);
  if (!requiredStrings.every((key) => Object.hasOwn(value, key))) return null;
  if (!requiredMoney.every((key) => Object.hasOwn(value, key))) return null;
  if (!Object.hasOwn(value, 'guaranteedService') || !Object.hasOwn(value, 'warningMessages')) return null;
  if (!Object.keys(value).every((key) => allowed.has(key))) return null;
  if (
    requiredStrings.some((key) => typeof value[key] !== 'string') ||
    typeof value.rateId !== 'string' || !value.rateId ||
    typeof value.shipmentId !== 'string' || !value.shipmentId ||
    optionalStrings.some((key) => value[key] !== undefined && (typeof value[key] !== 'string' || !value[key])) ||
    typeof value.guaranteedService !== 'boolean' ||
    !Array.isArray(value.warningMessages) ||
    !value.warningMessages.every((message) => typeof message === 'string') ||
    (value.zone !== undefined && (!Number.isSafeInteger(value.zone) || Number(value.zone) < 0)) ||
    (value.deliveryDays !== undefined && (!Number.isSafeInteger(value.deliveryDays) || Number(value.deliveryDays) < 0)) ||
    (value.negotiatedRate !== undefined && typeof value.negotiatedRate !== 'boolean') ||
    (value.trackable !== undefined && typeof value.trackable !== 'boolean')
  ) return null;
  const shippingAmount = parseShipStationMoney(value.shippingAmount);
  const insuranceAmount = parseShipStationMoney(value.insuranceAmount);
  const confirmationAmount = parseShipStationMoney(value.confirmationAmount);
  const otherAmount = parseShipStationMoney(value.otherAmount);
  const totalAmount = parseShipStationMoney(value.totalAmount);
  const taxAmount = value.taxAmount === undefined ? undefined : parseShipStationMoney(value.taxAmount);
  if (!shippingAmount || !insuranceAmount || !confirmationAmount || !otherAmount || !totalAmount) return null;
  if (value.taxAmount !== undefined && !taxAmount) return null;
  const currencies = [shippingAmount, insuranceAmount, confirmationAmount, otherAmount, totalAmount, taxAmount]
    .filter((amount): amount is NonNullable<typeof amount> => Boolean(amount))
    .map((amount) => amount.currency);
  if (currencies.some((currency) => currency !== currencies[0])) return null;
  return {
    rateId: value.rateId,
    shipmentId: value.shipmentId,
    carrierId: value.carrierId as string,
    carrierCode: value.carrierCode as string,
    carrierName: value.carrierName as string,
    ...(typeof value.carrierNickname === 'string' ? { carrierNickname: value.carrierNickname } : {}),
    serviceCode: value.serviceCode as string,
    serviceName: value.serviceName as string,
    ...(typeof value.packageType === 'string' ? { packageType: value.packageType } : {}),
    ...(typeof value.rateType === 'string' ? { rateType: value.rateType } : {}),
    ...(typeof value.zone === 'number' ? { zone: value.zone } : {}),
    ...(typeof value.carrierDeliveryDays === 'string' ? { carrierDeliveryDays: value.carrierDeliveryDays } : {}),
    ...(typeof value.shipDate === 'string' ? { shipDate: value.shipDate } : {}),
    ...(typeof value.negotiatedRate === 'boolean' ? { negotiatedRate: value.negotiatedRate } : {}),
    ...(typeof value.trackable === 'boolean' ? { trackable: value.trackable } : {}),
    shippingAmount,
    insuranceAmount,
    confirmationAmount,
    otherAmount,
    ...(taxAmount ? { taxAmount } : {}),
    totalAmount,
    ...(typeof value.deliveryDays === 'number' ? { deliveryDays: value.deliveryDays } : {}),
    ...(typeof value.estimatedDeliveryDate === 'string'
      ? { estimatedDeliveryDate: value.estimatedDeliveryDate }
      : {}),
    guaranteedService: value.guaranteedService,
    warningMessages: value.warningMessages,
  };
}

function parseFulfillmentShipStationInvalidRate(
  value: unknown,
): GetFulfillmentShipStationRatesResponse['invalidRates'][number] | null {
  if (!isRecord(value)) return null;
  const required = ['carrierId', 'carrierCode', 'carrierName', 'serviceCode', 'serviceName', 'errorMessages'] as const;
  const allowed = new Set<string>([...required, 'responseIssue']);
  if (!required.every((key) => Object.hasOwn(value, key))) return null;
  if (!Object.keys(value).every((key) => allowed.has(key))) return null;
  if (
    typeof value.carrierId !== 'string' ||
    typeof value.carrierCode !== 'string' ||
    typeof value.carrierName !== 'string' || !value.carrierName ||
    typeof value.serviceCode !== 'string' ||
    typeof value.serviceName !== 'string' || !value.serviceName ||
    !Array.isArray(value.errorMessages) ||
    !value.errorMessages.length ||
    !value.errorMessages.every((message) => typeof message === 'string' && Boolean(message)) ||
    (value.responseIssue !== undefined && value.responseIssue !== true)
  ) return null;
  return {
    carrierId: value.carrierId,
    carrierCode: value.carrierCode,
    carrierName: value.carrierName,
    serviceCode: value.serviceCode,
    serviceName: value.serviceName,
    errorMessages: value.errorMessages,
    ...(value.responseIssue === true ? { responseIssue: true } : {}),
  };
}

export function parseGetFulfillmentShipStationRates(value: unknown): GetFulfillmentShipStationRatesResponse | null {
  if (!isRecord(value)) return null;
  const required = ['deliveryId', 'shipmentId', 'packageCount', 'rates', 'invalidRates'] as const;
  const optional = ['package', 'label', 'labelDownloadUrl', 'purchaseUnknown', 'canRetryLabel', ...ORDER_TRACKING_KEYS] as const;
  if (!hasExactRequiredAndOptionalKeys(value, required, optional)) return null;
  const tracking = parseOrderTracking(value);
  if (
    !tracking ||
    !Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) <= 0 ||
    typeof value.shipmentId !== 'string' || !value.shipmentId ||
    !Number.isSafeInteger(value.packageCount) || Number(value.packageCount) < 0 ||
    !Array.isArray(value.rates) ||
    !Array.isArray(value.invalidRates) ||
    (value.labelDownloadUrl !== undefined &&
      (typeof value.labelDownloadUrl !== 'string' || !/^https:\/\//i.test(value.labelDownloadUrl))) ||
    (value.purchaseUnknown !== undefined && typeof value.purchaseUnknown !== 'boolean')
  ) return null;
  const packageInput = value.package === undefined ? undefined : parseShipStationPackageResponse(value.package);
  if (value.package !== undefined && !packageInput) return null;
  const rates = value.rates.map(parseFulfillmentShipStationRate);
  const invalidRates = value.invalidRates.map(parseFulfillmentShipStationInvalidRate);
  if (!rates.every((rate): rate is NonNullable<typeof rate> => rate !== null)) return null;
  if (!invalidRates.every((rate): rate is NonNullable<typeof rate> => rate !== null)) return null;
  if (rates.some((rate) => rate.shipmentId !== value.shipmentId)) return null;
  const label = value.label === undefined ? undefined : parseFulfillmentShipStationLabel(value.label);
  if (value.label !== undefined && (!label || label.shipmentId !== value.shipmentId)) return null;
  if (value.labelDownloadUrl !== undefined && !label) return null;
  if (!validShipStationLabelRetry(value, label)) return null;
  return {
    deliveryId: Number(value.deliveryId),
    shipmentId: value.shipmentId,
    ...tracking,
    ...(packageInput ? { package: packageInput } : {}),
    packageCount: Number(value.packageCount),
    rates,
    invalidRates,
    ...(label ? { label } : {}),
    ...(typeof value.labelDownloadUrl === 'string' ? { labelDownloadUrl: value.labelDownloadUrl } : {}),
    ...(typeof value.purchaseUnknown === 'boolean' ? { purchaseUnknown: value.purchaseUnknown } : {}),
    ...(value.canRetryLabel === true ? { canRetryLabel: true } : {}),
  };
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

const getOrders = endpoint(fulfillmentRoutes.orders, fulfillmentRoutes.orders.decode, 'Invalid fulfillment orders response');
const getManualReview = endpoint(fulfillmentRoutes.manualReview, fulfillmentRoutes.manualReview.decode,
  'Invalid fulfillment manual-review response');

function forDelivery<T extends { deliveryId: number }>(parse: (value: unknown) => T | null) {
  return (value: unknown, request: { deliveryId: number }) => {
    const result = parse(value);
    return result?.deliveryId === request.deliveryId ? result : null;
  };
}

const statusForDelivery = forDelivery(parseFulfillmentStatusUpdate);
const updateStatus = endpoint(fulfillmentRoutes.orderStatus, (value, request) => {
  const result = statusForDelivery(value, request);
  return result?.fulfillmentStatus === (request.status ?? '') ? result : null;
}, 'Invalid fulfillment status response');

const addressForDelivery = forDelivery(parseUpdateFulfillmentAddress);
const updateAddress = endpoint(fulfillmentRoutes.orderAddress, (value, request) => {
  const result = addressForDelivery(value, request);
  return result?.address.full === request.full.trim() ? result : null;
}, 'Invalid fulfillment address response');

const addShipment = endpoint(fulfillmentRoutes.shipment, forDelivery(parseAddFulfillmentOrderToShipStation),
  'Invalid fulfillment ShipStation shipment response');
const getRates = endpoint(fulfillmentRoutes.rates, forDelivery(parseGetFulfillmentShipStationRates),
  'Invalid fulfillment ShipStation rates response');
const labelForDelivery = forDelivery(parseGetFulfillmentShipStationLabel);
const getLabel = endpoint(fulfillmentRoutes.label, (value, request) => {
  const result = labelForDelivery(value, request);
  const confirmed = request.confirmLabel;
  if (confirmed && (!result || result.purchaseUnknown || result.shipmentId !== confirmed.shipmentId.trim() ||
    result.label?.labelId !== confirmed.labelId.trim() || !isActiveShipStationLabel(result.label) ||
    (result.fulfillmentTrackingVersion ?? 0) <= confirmed.orderVersion)) return null;
  return result;
}, 'Invalid fulfillment ShipStation label response');
const purchaseLabel = endpoint(fulfillmentRoutes.labelPurchase, forDelivery(parsePurchaseFulfillmentShipStationLabel),
  'Invalid fulfillment ShipStation label purchase response. Check purchase status before retrying.');
const voidedLabelForDelivery = forDelivery(parseVoidFulfillmentShipStationLabel);
const voidLabel = endpoint(fulfillmentRoutes.labelVoid, (value, request) => {
  const result = voidedLabelForDelivery(value, request);
  if (result && result.label.labelId !== request.labelId.trim()) {
    throw new Error('ShipStation returned a different label. Check its status again.');
  }
  return result;
}, 'Invalid fulfillment ShipStation label void response');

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
    return getOrders(callProfileApi, {
      limit: args.limit,
      cursor: args.cursor || undefined,
      dropId: args.dropId,
      ...(args.includeUndated && { includeUndated: true }),
    }, undefined, { headers: versionedTrackingHeaders, ...(signal && { signal }) });
  }

  function listFulfillmentManualReviewCheckouts(args: FulfillmentManualReviewRequest) {
    return getManualReview(callProfileApi, {
      dropId: args.dropId,
      ...(args.limit === undefined ? {} : { limit: args.limit }),
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
    });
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
    getFulfillmentShipStationLabel,
    getFulfillmentShipStationRates,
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
  getFulfillmentShipStationLabel,
  getFulfillmentShipStationRates,
  listFulfillmentManualReviewCheckouts,
  listFulfillmentOrders,
  purchaseFulfillmentShipStationLabel,
  updateFulfillmentAddress,
  updateFulfillmentStatus,
  voidFulfillmentShipStationLabel,
} = fulfillmentApiClient;
