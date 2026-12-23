import type {
  AddFulfillmentOrderToShipStationRequest,
  AddFulfillmentOrderToShipStationResponse,
  FulfillmentManualReviewCheckout,
  FulfillmentManualReviewCursor,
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
import type { FulfillmentTrackingResponse, GetFulfillmentShipStationLabelRequest } from '../../shared/contracts.ts';
import {
  fulfillmentRoutes,
  type DeliveryOrderFulfillmentResponse,
  type FulfillmentManualReviewRequest,
  type FulfillmentOrdersRequest,
} from '../../shared/api/fulfillment.ts';
import { endpoint } from './endpoint';
import { normalizeDropId } from '../../shared/deploymentCore.ts';
import { isPositiveSafeInteger } from '../../shared/positiveInteger.ts';
import { parseShipStationPackage } from '../../shared/shipstationPackage.ts';
import {
  FULFILLMENT_EXPECTED_STATUS_HEADER,
  FULFILLMENT_ORDER_TRACKING_HEADER,
  FULFILLMENT_ORDER_TRACKING_VERSIONED,
  FULFILLMENT_TRACKING_HEADER,
  isActiveShipStationLabel,
} from '../../shared/fulfillmentTracking.ts';
import { isFulfillmentManualReviewCursor } from '../../shared/fulfillmentManualReviewPagination.ts';
import { isFulfillmentOrdersCursor } from '../../shared/fulfillmentOrdersPagination.ts';
import {
  callProfileApi as defaultCallProfileApi,
  ProfileApiError,
  type AuthenticatedApiCall,
} from './transport';
import { hasExactKeys, hasExactRequiredAndOptionalKeys, isRecord } from './validation';
import { isDmxStripeDropId, DMX_STRIPE_FULFILLMENT_MODE } from '../../shared/ethereum/dmxStripe';
import { parseDmxFulfillmentProof } from '../../shared/ethereum/dmxFulfillment';
import { DMX_REDEMPTION_DELIVERY_ORDER_SOURCE } from '../../shared/fulfillmentSources';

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

function validTrackingCode(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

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

const MAX_ENCRYPTED_FULFILLMENT_ADDRESS_LENGTH = 12 * 1024;

export function parseUpdateFulfillmentAddress(value: unknown): UpdateFulfillmentAddressResponse | null {
  if (!isRecord(value) || !hasExactKeys(value, ['deliveryId', 'address'])) return null;
  if (!Number.isSafeInteger(value.deliveryId) || Number(value.deliveryId) <= 0 || !isRecord(value.address)) return null;
  const address = value.address;
  const required = ['full', 'encrypted', 'hint'] as const;
  const optional = ['label', 'email', 'phone', 'country', 'countryCode'] as const;
  const allowed = new Set<string>([...required, ...optional]);
  if (!required.every((key) => Object.hasOwn(address, key))) return null;
  if (!Object.keys(address).every((key) => allowed.has(key))) return null;
  if (
    typeof address.full !== 'string' || !address.full || address.full.length > 2048 ||
    typeof address.encrypted !== 'string' || !address.encrypted ||
    address.encrypted.length > MAX_ENCRYPTED_FULFILLMENT_ADDRESS_LENGTH ||
    typeof address.hint !== 'string' || address.hint.length > 256 ||
    optional.some((key) => address[key] !== undefined && typeof address[key] !== 'string')
  ) return null;
  return {
    deliveryId: Number(value.deliveryId),
    address: {
      full: address.full,
      encrypted: address.encrypted,
      hint: address.hint,
      ...(typeof address.label === 'string' ? { label: address.label } : {}),
      ...(typeof address.email === 'string' ? { email: address.email } : {}),
      ...(typeof address.phone === 'string' ? { phone: address.phone } : {}),
      ...(typeof address.country === 'string' ? { country: address.country } : {}),
      ...(typeof address.countryCode === 'string' ? { countryCode: address.countryCode } : {}),
    },
  };
}

function parseShipStationMoney(value: unknown): { currency: string; amount: number } | null {
  if (!isRecord(value) || !hasExactKeys(value, ['currency', 'amount'])) return null;
  if (
    typeof value.currency !== 'string' || !/^[a-z]{3}$/.test(value.currency) ||
    typeof value.amount !== 'number' || !Number.isFinite(value.amount) || value.amount < 0
  ) return null;
  return { currency: value.currency, amount: value.amount };
}

function parseShipStationPackageResponse(value: unknown): ShipStationPackageInput | null {
  if (!isRecord(value) || !hasExactKeys(value, ['length', 'width', 'height', 'weight'])) return null;
  return parseShipStationPackage(value);
}

function parseFulfillmentShipStationLabel(value: unknown): NonNullable<GetFulfillmentShipStationLabelResponse['label']> | null {
  if (!isRecord(value)) return null;
  const required = ['labelId', 'shipmentId', 'status'] as const;
  const optionalStrings = [
    'rateId',
    'trackingNumber',
    'carrierId',
    'carrierCode',
    'carrierName',
    'serviceCode',
    'serviceName',
    'purchasedBy',
  ] as const;
  const optional = [...optionalStrings, 'trackable', 'shipmentCost', 'insuranceCost', 'totalCost', 'purchasedAt'] as const;
  const allowed = new Set<string>([...required, ...optional]);
  if (!required.every((key) => Object.hasOwn(value, key))) return null;
  if (!Object.keys(value).every((key) => allowed.has(key))) return null;
  if (
    typeof value.labelId !== 'string' || !value.labelId ||
    typeof value.shipmentId !== 'string' || !value.shipmentId ||
    (value.status !== 'processing' && value.status !== 'completed' && value.status !== 'error' && value.status !== 'voided') ||
    (value.trackable !== undefined && typeof value.trackable !== 'boolean') ||
    optionalStrings.some((key) => value[key] !== undefined && (typeof value[key] !== 'string' || !value[key])) ||
    (value.purchasedAt !== undefined && (typeof value.purchasedAt !== 'number' || !Number.isFinite(value.purchasedAt)))
  ) return null;
  const shipmentCost = value.shipmentCost === undefined ? undefined : parseShipStationMoney(value.shipmentCost);
  const insuranceCost = value.insuranceCost === undefined ? undefined : parseShipStationMoney(value.insuranceCost);
  const totalCost = value.totalCost === undefined ? undefined : parseShipStationMoney(value.totalCost);
  if (
    (value.shipmentCost !== undefined && !shipmentCost) ||
    (value.insuranceCost !== undefined && !insuranceCost) ||
    (value.totalCost !== undefined && !totalCost)
  ) return null;
  return {
    labelId: value.labelId,
    shipmentId: value.shipmentId,
    status: value.status,
    ...(typeof value.rateId === 'string' ? { rateId: value.rateId } : {}),
    ...(typeof value.trackingNumber === 'string' ? { trackingNumber: value.trackingNumber } : {}),
    ...(typeof value.trackable === 'boolean' ? { trackable: value.trackable } : {}),
    ...(typeof value.carrierId === 'string' ? { carrierId: value.carrierId } : {}),
    ...(typeof value.carrierCode === 'string' ? { carrierCode: value.carrierCode } : {}),
    ...(typeof value.carrierName === 'string' ? { carrierName: value.carrierName } : {}),
    ...(typeof value.serviceCode === 'string' ? { serviceCode: value.serviceCode } : {}),
    ...(typeof value.serviceName === 'string' ? { serviceName: value.serviceName } : {}),
    ...(shipmentCost ? { shipmentCost } : {}),
    ...(insuranceCost ? { insuranceCost } : {}),
    ...(totalCost ? { totalCost } : {}),
    ...(typeof value.purchasedAt === 'number' ? { purchasedAt: value.purchasedAt } : {}),
    ...(typeof value.purchasedBy === 'string' ? { purchasedBy: value.purchasedBy } : {}),
  };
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

function validDmxFulfillmentOrder(order: Record<string, unknown>): boolean {
  if (!isDmxStripeDropId(order.dropId)) return order.dmx === undefined && order.dmxRedemption === undefined &&
    order.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE && order.source !== DMX_REDEMPTION_DELIVERY_ORDER_SOURCE;
  const evidence = parseDmxFulfillmentProof(order, order.dropId);
  return evidence !== null &&
    Array.isArray(order.looseDudes) && Array.isArray(order.boxes) && order.boxes.length === 0 &&
    Array.isArray(order.cardClaims) && order.cardClaims.length === 0 &&
    (order.relics === undefined || Array.isArray(order.relics) && order.relics.length === 0) &&
    order.looseDudes.length === evidence.proof.cardIds.length && new Set(order.looseDudes).size === order.looseDudes.length &&
    order.looseDudes.every(id => typeof id === 'number' && evidence.proof.cardIds.includes(id)) &&
    (evidence.kind !== 'redemption' || isRecord(order.ethereumTransaction) &&
      order.ethereumTransaction.chainId === evidence.proof.chainId && order.ethereumTransaction.hash === evidence.proof.transactionHash);
}

function validListedShipment(order: Record<string, unknown>): boolean {
  const shipmentId = order.shipstationShipmentId;
  if (order.shipstationUnlinkedLabelError !== undefined) {
    return order.shipstationUnlinkedLabelError === true && shipmentId === undefined && order.shipstationLabel === undefined;
  }
  if (shipmentId !== undefined && (typeof shipmentId !== 'string' || !shipmentId.trim())) return false;
  if (order.shipstationLabel === undefined) return true;
  const label = parseFulfillmentShipStationLabel(order.shipstationLabel);
  return label !== null && label.shipmentId === shipmentId;
}

const getOrders = endpoint(fulfillmentRoutes.orders, (response, args) => {
  const dropId = normalizeDropId(args.dropId);
  if (!dropId || !isRecord(response) || !Array.isArray(response.orders)) return null;
  const orders = response.orders.filter((order): order is FulfillmentOrder =>
    isRecord(order) &&
    order.dropId === dropId &&
    Number.isSafeInteger(order.deliveryId) && Number(order.deliveryId) > 0 &&
    typeof order.owner === 'string' &&
    typeof order.status === 'string' &&
    validDmxFulfillmentOrder(order) &&
    validListedShipment(order) &&
    (order.fulfillmentTrackingVersion === undefined || isPositiveSafeInteger(order.fulfillmentTrackingVersion)) &&
    (order.fulfillmentTrackingCode === undefined || validTrackingCode(order.fulfillmentTrackingCode)) &&
    (order.ethereumTransaction === undefined ||
      (order.source === 'ethereum' || order.source === DMX_REDEMPTION_DELIVERY_ORDER_SOURCE) && isRecord(order.ethereumTransaction) &&
      hasExactKeys(order.ethereumTransaction, ['chainId', 'hash']) &&
      (order.ethereumTransaction.chainId === 11155111 || order.ethereumTransaction.chainId === 31337 ||
        order.source === DMX_REDEMPTION_DELIVERY_ORDER_SOURCE && order.ethereumTransaction.chainId === 1) &&
      typeof order.ethereumTransaction.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(order.ethereumTransaction.hash)) &&
    (order.buyerOrderShippedEmailState === undefined ||
      order.buyerOrderShippedEmailState === 'pending' ||
      order.buyerOrderShippedEmailState === 'queued') &&
    isRecord(order.address) &&
    Array.isArray(order.boxes) &&
    Array.isArray(order.looseDudes) &&
    (order.relics === undefined || Array.isArray(order.relics) &&
      order.relics.every((id) => Number.isSafeInteger(id) && Number(id) > 0)) &&
    Array.isArray(order.cardClaims) &&
    order.cardClaims.every((claim) =>
      isRecord(claim) &&
      hasExactRequiredAndOptionalKeys(claim, ['figureId'], ['assetId', 'receiptClaimCode', 'receiptClaimStatus']) &&
      Number.isSafeInteger(claim.figureId) && Number(claim.figureId) > 0 &&
      ['assetId', 'receiptClaimCode', 'receiptClaimStatus'].every((key) =>
        claim[key] === undefined || typeof claim[key] === 'string')));
  if (orders.length !== response.orders.length) return null;
  const cursor = response.nextCursor;
  if (cursor !== undefined && cursor !== null && !isFulfillmentOrdersCursor(cursor, args.cursor)) return null;
  return {
    orders: orders.map((order) => ({
      ...order,
      relics: order.relics ?? [],
    })),
    nextCursor: cursor,
  };
}, 'Invalid fulfillment orders response');

const getManualReview = endpoint(fulfillmentRoutes.manualReview, (response, args) => {
  const dropId = normalizeDropId(args.dropId);
  if (!dropId || !isRecord(response) || !Array.isArray(response.checkouts)) return null;
  const checkouts = response.checkouts.filter((checkout): checkout is FulfillmentManualReviewCheckout =>
    isRecord(checkout) &&
    checkout.dropId === dropId &&
    typeof checkout.sessionId === 'string' &&
    typeof checkout.owner === 'string' &&
    isRecord(checkout.address));
  if (checkouts.length !== response.checkouts.length) return null;
  let nextCursor: FulfillmentManualReviewCursor | null = null;
  if (response.nextCursor !== null) {
    if (!isFulfillmentManualReviewCursor(response.nextCursor, dropId)) return null;
    nextCursor = response.nextCursor;
  }
  if (nextCursor && args.cursor && nextCursor.sortAtMs === args.cursor.sortAtMs &&
    nextCursor.sessionId === args.cursor.sessionId && nextCursor.documentPath === args.cursor.documentPath) {
    return null;
  }
  return { nextCursor, checkouts };
}, 'Invalid fulfillment manual-review response');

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

export class ShipStationPurchaseUnknownError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Check purchase status before retrying.', { cause });
    this.name = 'ShipStationPurchaseUnknownError';
  }
}

export function createFulfillmentApiClient(
  callProfileApi: AuthenticatedApiCall = defaultCallProfileApi,
) {
  function listFulfillmentOrders(args: FulfillmentOrdersRequest) {
    return getOrders(callProfileApi, {
      limit: args.limit,
      cursor: args.cursor || undefined,
      dropId: args.dropId,
    }, undefined, { headers: versionedTrackingHeaders });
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
    let purchaseMayHaveSucceeded = false;
    try {
      return await purchaseLabel(callProfileApi, args, undefined, {
        ...orderTrackingOptions,
        onDispatch: () => { purchaseMayHaveSucceeded = true; },
        onResponseStatus: status => {
          purchaseMayHaveSucceeded = (status >= 200 && status < 300) || status === 408 ||
            status === 409 || status === 499 || status >= 500;
        },
      });
    } catch (error) {
      if (!purchaseMayHaveSucceeded) throw error;
      if (error instanceof ProfileApiError) {
        if (error.code === 'commerce-maintenance') throw error;
        if (error.status === 409 && error.code !== 'unavailable' && error.code !== 'http-409') throw error;
      }
      throw new ShipStationPurchaseUnknownError(error);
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
