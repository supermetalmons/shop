import type { DeliveryOrderFulfillmentResponse } from './api/fulfillment.ts';
import { hasExactRequiredAndOptionalKeys, isRecord } from './api/validation.ts';
import type {
  AddFulfillmentOrderToShipStationResponse,
  FulfillmentOrder,
  FulfillmentTrackingResponse,
  GetFulfillmentShipStationLabelResponse,
  GetFulfillmentShipStationRatesResponse,
  PurchaseFulfillmentShipStationLabelResponse,
  UpdateFulfillmentAddressResponse,
  VoidFulfillmentShipStationLabelResponse,
} from './contracts.ts';
import {
  fulfillmentAddressUpdate,
  fulfillmentShipStationLabel,
  fulfillmentShipStationPackage,
  shipStationMoney,
  validTrackingCode,
} from './fulfillmentOrders.ts';
import { isFulfillmentStatus } from './fulfillmentStatus.ts';
import { isActiveShipStationLabel } from './fulfillmentTracking.ts';
import { isPositiveSafeInteger } from './positiveInteger.ts';
import type { ShipStationPackageInput } from './shipstationPackage.ts';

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
  if (!isPositiveSafeInteger(value.deliveryId)) return null;
  if (value.fulfillmentStatus !== '' && !isFulfillmentStatus(value.fulfillmentStatus)) return null;
  if (
    value.buyerOrderShippedEmailState !== undefined &&
    value.buyerOrderShippedEmailState !== 'pending' &&
    value.buyerOrderShippedEmailState !== 'queued'
  ) return null;
  return {
    ...(value.buyerOrderShippedEmailState === 'pending' || value.buyerOrderShippedEmailState === 'queued'
      ? { buyerOrderShippedEmailState: value.buyerOrderShippedEmailState }
      : {}),
    deliveryId: value.deliveryId,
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
    !isPositiveSafeInteger(value.deliveryId) ||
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
    deliveryId: value.deliveryId,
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
    !isPositiveSafeInteger(value.deliveryId) ||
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
    deliveryId: value.deliveryId,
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
    !isPositiveSafeInteger(value.deliveryId) ||
    typeof value.shipmentId !== 'string' || !value.shipmentId ||
    typeof value.alreadyPurchased !== 'boolean' ||
    (value.labelDownloadUrl !== undefined && (
      typeof value.labelDownloadUrl !== 'string' || !/^https:\/\//i.test(value.labelDownloadUrl)
    ))
  ) return null;
  const label = parseFulfillmentShipStationLabel(value.label);
  if (!label || label.shipmentId !== value.shipmentId) return null;
  return {
    deliveryId: value.deliveryId,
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
    !isPositiveSafeInteger(value.deliveryId) ||
    typeof value.shipmentId !== 'string' || !value.shipmentId
  ) return null;
  const label = parseFulfillmentShipStationLabel(value.label);
  if (!label || label.shipmentId !== value.shipmentId || label.status !== 'voided') return null;
  return {
    deliveryId: value.deliveryId,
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
  const required = [...requiredStrings, ...requiredMoney, 'guaranteedService', 'warningMessages'];
  if (!hasExactRequiredAndOptionalKeys(value, required, optional)) return null;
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
  if (!hasExactRequiredAndOptionalKeys(value, required, ['responseIssue'])) return null;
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
    !isPositiveSafeInteger(value.deliveryId) ||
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
    deliveryId: value.deliveryId,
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
