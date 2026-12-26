import { parseDeliveryOrderShipStation, type DeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { fulfillmentRoutes } from '../../../../../shared/api/fulfillment.js';
import { isActiveShipStationLabel } from '../../../../../shared/fulfillmentTracking.js';
import {
  type ShipStationExpectation,
  captureShipStationTracking,
  hasUnidentifiedPurchase,
  isLiveShipStationPurchase,
  requireShipStationShipmentId,
  shipStationExpectation,
  shipStationLabelIdentity,
} from './state.js';
import {
  persistUnsupportedShipStationPackageCount,
  discardPendingShipStationRateRequest,
  persistPendingShipStationRateRequest,
  releaseShipStationRatesClaim,
  claimShipStationRateRefresh,
  persistShipStationRatePackage,
  completeShipStationRateRefresh,
} from './rateStore.js';
import { z } from 'zod';
import {
  buildShipStationPackages,
  getShipStationShipmentById,
  getShipStationShipmentRates,
  parseShipStationShipFrom,
  requestShipStationShipmentRates,
  shipStationPackageContentDescription,
  shipStationPackageDetails,
  shipStationPackageProducts,
  shipStationProductsTotalWeightOunces,
  ShipStationRatesProviderError,
  updateShipStationShipment,
  type ShipStationCustoms,
  type ShipStationPackageProduct,
  type ShipStationRateResponse,
} from '../../../../../shared/shipstationRates.js';
import {
  normalizeShipStationPackage,
  SHIPSTATION_PACKAGE_RANGE_MESSAGE,
  type ShipStationPackageInput,
} from '../../../../../shared/shipstationPackage.js';
import type { GetFulfillmentShipStationRatesResponse } from '../../../../../shared/contracts.js';
import { createTimedAbortScope } from '../boundedRequest.js';
import {
  isRecord,
  ProfileReadError,
} from '../dataAccess.js';
import { loadDeliveryOrderDocument } from '../deliveryOrderStore.js';
import type { CommerceWriteCommon } from '../profileWriteCommerce.js';
import {
  shipStationRatesSchema,
  supportedDropId,
  requireFulfillmentAccess,
  requireShipStationEnabled,
  ShipStationProfileError,
  requireShipStationCustomsDeclaration,
  requireShipStationPackageWeight,
  isCurrentShipDate,
  requireCurrentShipDate,
  shipStationOriginDay,
  profileErrorForShipStation,
} from './common.js';
import {
  type ProfileWriteEnv,
  defineProfileWriteOperation,
} from '../profileWriteOperation.js';
import { reconcileFulfillmentShipStationLabel } from './labelReconciliation.js';
import { loadOrderForLabelAction } from './labelStore.js';

const SHIPSTATION_RATES_OPERATION_TIMEOUT_MS = 55_000;
const MAX_SHIPSTATION_RATES_REQUEST_BYTES = 2048;
const SHIPSTATION_RATE_REQUEST_TTL_MS = 10 * 60_000;

type PendingShipStationRateRequest = {
  requestId: string;
  createdAt?: string;
};

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return JSON.stringify(Number.isFinite(value) ? value : null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isRecord(value)) return 'null';
  return `{${Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`;
}

export async function shipStationRateInputHash(value: unknown): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalJson(value)),
  ));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function storedPendingShipStationRateRequest(
  value: DeliveryOrderShipStation['rateRequest'],
  shipmentId: string,
  parcel: ShipStationPackageInput,
  inputHash: string,
  nowMs: number,
): PendingShipStationRateRequest | undefined {
  const requestId = value.requestId;
  const storedShipmentId = value.shipmentId;
  const storedPackage = value.package;
  const requestedAt = value.requestedAt ?? 0;
  if (
    !requestId ||
    storedShipmentId !== shipmentId ||
    !storedPackage ||
    !requestedAt ||
    value.inputHash !== inputHash ||
    nowMs - requestedAt >= SHIPSTATION_RATE_REQUEST_TTL_MS ||
    storedPackage.length !== parcel.length ||
    storedPackage.width !== parcel.width ||
    storedPackage.height !== parcel.height ||
    storedPackage.weight !== parcel.weight
  ) return undefined;
  const createdAt = value.createdAt;
  return { requestId, ...(createdAt ? { createdAt } : {}) };
}

function checkShipmentStatus(status: string | undefined): void {
  if (status && status !== 'pending') {
    throw new ProfileReadError('failed-precondition', 409, 'The shipment is no longer pending. Check the label in ShipStation before requesting rates.');
  }
}

export async function pauseForRatePoll(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) throw signal.reason;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const timeout = setTimeout(finish, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function getCompletedShipStationRates(args: {
  apiKey: string;
  common: CommerceWriteCommon;
  deliveryId: number;
  dropId: string;
  expected: ShipStationExpectation;
  inputHash: string;
  package: ShipStationPackageInput;
  pendingRequest?: PendingShipStationRateRequest;
  requireCurrentDay: () => void;
  shipmentId: string;
}): Promise<Pick<GetFulfillmentShipStationRatesResponse, 'invalidRates' | 'rates'>> {
  const options = { fetch: args.common.providerFetch, signal: args.common.signal };
  let response: ShipStationRateResponse = args.pendingRequest
    ? await getShipStationShipmentRates(args.apiKey, args.shipmentId, args.pendingRequest, options)
    : await requestShipStationShipmentRates(args.apiKey, args.shipmentId, {
        ...options, beforeRateRequest: args.requireCurrentDay,
      });
  let expectedRequest = args.pendingRequest;
  if (!expectedRequest && response.status === 'working') {
    args.requireCurrentDay();
    if (!response.rateRequestId) {
      throw new ShipStationRatesProviderError('internal', 'ShipStation did not identify the pending rate request.');
    }
    expectedRequest = {
      requestId: response.rateRequestId,
      ...(response.createdAt ? { createdAt: response.createdAt } : {}),
    };
    await persistPendingShipStationRateRequest({
      common: args.common,
      deliveryId: args.deliveryId,
      dropId: args.dropId,
      expected: args.expected,
      inputHash: args.inputHash,
      package: args.package,
      request: expectedRequest,
      shipmentId: args.shipmentId,
    });
  }
  for (const delayMs of [400, 800, 1200]) {
    if (response.status !== 'working') break;
    if (!expectedRequest) {
      throw new ShipStationRatesProviderError('internal', 'ShipStation did not identify the pending rate request.');
    }
    await args.common.pauseForRatePoll(args.common.signal, delayMs);
    args.requireCurrentDay();
    response = await getShipStationShipmentRates(args.apiKey, args.shipmentId, expectedRequest, options);
  }
  if (response.status === 'working') {
    args.requireCurrentDay();
    throw new ShipStationRatesProviderError('unavailable', 'ShipStation is still calculating rates. Try again in a moment.');
  }
  return {
    rates: response.rates.filter((rate) => rate.shipmentId === args.shipmentId),
    invalidRates: response.invalidRates,
  };
}

async function safelyReleaseShipStationRatesClaim(args: {
  claimId: string;
  common: CommerceWriteCommon;
  deliveryId: number;
  discardPendingRequest: boolean;
  dropId: string;
  shipmentId: string;
  wallet: string;
}): Promise<void> {
  const scope = createTimedAbortScope(undefined, {
    timeoutMs: 3_000,
    timeoutMessage: 'Claim cleanup timed out',
  });
  try {
    await releaseShipStationRatesClaim({
      ...args,
      common: { ...args.common, signal: scope.signal },
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: 'fulfillment_shipstation_rates_claim_release_failed',
      dropId: args.dropId,
      deliveryId: args.deliveryId,
      error: error instanceof Error ? error.message : String(error),
    }));
  } finally {
    scope.dispose();
  }
}

async function getFulfillmentShipStationRates(
  body: z.infer<typeof shipStationRatesSchema>,
  wallet: string,
  common: CommerceWriteCommon,
  env: ProfileWriteEnv,
  nowMs: () => number,
): Promise<GetFulfillmentShipStationRatesResponse> {
  const dropId = supportedDropId(body.dropId);
  requireFulfillmentAccess(wallet, dropId);
  requireShipStationEnabled(dropId);
  const packageOverride = body.package ? normalizeShipStationPackage(body.package) : null;
  if (body.package && !packageOverride) {
    throw new ProfileReadError('invalid-argument', 400, SHIPSTATION_PACKAGE_RANGE_MESSAGE);
  }
  const apiKey = typeof env.SHIPSTATION_API_KEY === 'string' ? env.SHIPSTATION_API_KEY.trim() : '';
  if (!apiKey) throw new ShipStationProfileError('failed-precondition', 409, 'ShipStation API key is not configured');
  const shipFromSecret = typeof env.SHIPSTATION_SHIP_FROM === 'string' ? env.SHIPSTATION_SHIP_FROM.trim() : '';
  const claimId = crypto.randomUUID();
  const originDay = shipStationOriginDay(common.nowMs);
  const requireCurrentDay = () => requireCurrentShipDate(shipStationOriginDay(nowMs()), originDay);
  let shipmentId = '';
  let needsClaimCleanup = false;
  let rateRequestCompleted = false;
  try {
    const shipFrom = parseShipStationShipFrom(shipFromSecret);
    const initial = await loadOrderForLabelAction(common, dropId, body.deliveryId);
    let order = initial.data;
    shipmentId = requireShipStationShipmentId(order);
    const before = parseDeliveryOrderShipStation(order);
    if (isLiveShipStationPurchase(before.labelPurchase, common.nowMs) || hasUnidentifiedPurchase(before)) {
      captureShipStationTracking(common, initial);
      const label = before.trackingLabel;
      return {
        deliveryId: body.deliveryId, shipmentId, purchaseUnknown: true,
        label: label?.shipmentId === shipmentId ? label : undefined,
        packageCount: before.packageCount, rates: [], invalidRates: [],
      };
    }
    const reconciled = await reconcileFulfillmentShipStationLabel({
      apiKey,
      common,
      deliveryId: body.deliveryId,
      dropId,
      order,
      purpose: 'quote',
      shipmentId,
      wallet,
    });
    if (!reconciled.blocking) {
      const refreshed = await loadDeliveryOrderDocument(common, dropId, body.deliveryId);
      order = refreshed.data;
      if (requireShipStationShipmentId(order) !== shipmentId) {
        throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
      }
      captureShipStationTracking(common, refreshed);
    }
    const station = parseDeliveryOrderShipStation(order);
    const label = reconciled.blocking ?? station.label;
    const purchaseUnknown = !isActiveShipStationLabel(label) &&
      (station.labelPurchase.status === 'purchasing' || station.labelPurchase.status === 'unknown');
    const newError = label?.status === 'error' && shipStationLabelIdentity(label) !== shipStationLabelIdentity(reconciled.inactive);
    if (reconciled.blocking || purchaseUnknown || newError) {
      return {
        deliveryId: body.deliveryId,
        shipmentId,
        package: label?.status === 'error' ? undefined : station.package,
        packageCount: station.packageCount,
        rates: [],
        invalidRates: [],
        label,
        labelDownloadUrl: reconciled.downloadUrl,
        ...(purchaseUnknown ? { purchaseUnknown: true } : {}),
      };
    }
    const labelState = { label, ...(label?.status === 'error' ? { canRetryLabel: true as const } : {}) };
    const initialExpectation = shipStationExpectation(order, shipmentId);
    const claimedOrder = await claimShipStationRateRefresh({
      common,
      deliveryId: body.deliveryId,
      dropId,
      expected: initialExpectation,
      claimId,
      wallet,
      onWriteAttempt: () => { needsClaimCleanup = true; },
    });
    const claimedExpectation = shipStationExpectation(claimedOrder, shipmentId, { claimId, wallet });
    const shipment = await getShipStationShipmentById(apiKey, shipmentId, {
      fetch: common.providerFetch,
      signal: common.signal,
      allowPendingDateRepair: true,
    });
    checkShipmentStatus(shipment.shipment_status);
    const currentPackageDetails = shipStationPackageDetails(shipment);
    if (currentPackageDetails.packageCount !== 1) {
      await persistUnsupportedShipStationPackageCount({
        common,
        deliveryId: body.deliveryId,
        dropId,
        expected: claimedExpectation,
        packageCount: currentPackageDetails.packageCount,
      });
      return {
        deliveryId: body.deliveryId,
        shipmentId,
        packageCount: currentPackageDetails.packageCount,
        rates: [],
        invalidRates: [],
        ...labelState,
      };
    }
    const claimedStation = parseDeliveryOrderShipStation(claimedOrder);
    const storedOrderPackage = claimedStation.package;
    const resolvedPackage = packageOverride ?? currentPackageDetails.package ?? storedOrderPackage;
    if (!resolvedPackage) {
      throw new ProfileReadError(
        'failed-precondition',
        409,
        'ShipStation package measurements are unavailable for this shipment.',
      );
    }
    const sourcePackage = shipment.packages[0];
    const international = shipFrom.country_code !== shipment.ship_to.country_code;
    let customs: ShipStationCustoms | undefined;
    let products: ShipStationPackageProduct[] | undefined;
    let contentDescription: string | undefined;
    const needsDateRepair = reconciled.needsDateRepair || shipment.needsDateRepair;
    let repairedShipment = Boolean(needsDateRepair || (!packageOverride && !currentPackageDetails.package && storedOrderPackage));
    if (international) {
      const currentProducts = shipStationPackageProducts(sourcePackage);
      const currentContentDescription = shipStationPackageContentDescription(sourcePackage);
      const declaration = !shipment.customs || !currentProducts || !currentContentDescription
        ? requireShipStationCustomsDeclaration(dropId, claimedOrder)
        : undefined;
      customs = shipment.customs ?? {
        contents: 'merchandise',
        non_delivery: 'return_to_sender',
        terms_of_trade_code: 'dap',
      };
      products = currentProducts ?? [declaration!.product];
      contentDescription = currentContentDescription ?? declaration!.contentDescription;
      repairedShipment ||= !shipment.customs || !currentProducts || !currentContentDescription;
      requireShipStationPackageWeight(resolvedPackage, shipStationProductsTotalWeightOunces(products));
    }
    const rateInput = {
      ship_date: `${originDay}T00:00:00Z`,
      ship_to: shipment.ship_to,
      ship_from: shipFrom,
      packages: buildShipStationPackages(1, resolvedPackage, {
        sourcePackage,
        ...(products ? { products } : {}),
        ...(contentDescription ? { contentDescription } : {}),
      }),
      ...(customs ? { customs } : {}),
    };
    const inputHash = await shipStationRateInputHash(rateInput);
    const supersededRequestId = needsDateRepair && claimedStation.rateRequest.requestId;
    if (supersededRequestId) {
      await discardPendingShipStationRateRequest({
        common, deliveryId: body.deliveryId, dropId, expected: claimedExpectation, requestId: supersededRequestId,
      });
    }
    requireCurrentDay();
    let updatedShipment = await updateShipStationShipment(
      apiKey,
      shipmentId,
      rateInput,
      { fetch: common.providerFetch, signal: common.signal },
    );
    checkShipmentStatus(updatedShipment.shipment_status);
    if (needsDateRepair && !updatedShipment.ship_date && updatedShipment.packages?.length === 1) {
      requireCurrentDay();
      updatedShipment = await getShipStationShipmentById(apiKey, shipmentId, { fetch: common.providerFetch, signal: common.signal });
      checkShipmentStatus(updatedShipment.shipment_status);
      if (!updatedShipment.ship_date) {
        throw new ProfileReadError('failed-precondition', 409, 'ShipStation did not confirm the corrected ship date.');
      }
    }
    requireCurrentShipDate(originDay, updatedShipment.ship_date);
    const updatedPackageDetails = shipStationPackageDetails(updatedShipment);
    if (updatedPackageDetails.packageCount !== 1) {
      await persistUnsupportedShipStationPackageCount({
        common,
        deliveryId: body.deliveryId,
        dropId,
        expected: claimedExpectation,
        packageCount: updatedPackageDetails.packageCount,
      });
      return {
        deliveryId: body.deliveryId,
        shipmentId,
        packageCount: updatedPackageDetails.packageCount,
        rates: [],
        invalidRates: [],
        ...labelState,
      };
    }
    const storedPackage = packageOverride ?? updatedPackageDetails.package ?? resolvedPackage;
    await persistShipStationRatePackage({
      common,
      deliveryId: body.deliveryId,
      dropId,
      expected: claimedExpectation,
      package: storedPackage,
    });
    const adoptedAfterUpdate = await reconcileFulfillmentShipStationLabel({
      apiKey,
      common,
      deliveryId: body.deliveryId,
      dropId,
      expected: claimedExpectation,
      inactiveDate: reconciled.inactive?.labelId === label?.labelId ? reconciled.inactiveDate : undefined,
      order: claimedOrder,
      purpose: 'after-update',
      shipmentId,
      wallet,
    });
    if (adoptedAfterUpdate.blocking) {
      return {
        deliveryId: body.deliveryId,
        shipmentId,
        package: storedPackage,
        packageCount: 1,
        rates: [],
        invalidRates: [],
        label: adoptedAfterUpdate.blocking,
        ...(adoptedAfterUpdate.downloadUrl ? { labelDownloadUrl: adoptedAfterUpdate.downloadUrl } : {}),
      };
    }
    requireCurrentDay();
    const pendingRateRequest = repairedShipment
      ? undefined
      : storedPendingShipStationRateRequest(
          claimedStation.rateRequest,
          shipmentId,
          storedPackage,
          inputHash,
          common.nowMs,
        );
    const rateResponse = await getCompletedShipStationRates({
      apiKey,
      common,
      deliveryId: body.deliveryId,
      dropId,
      expected: claimedExpectation,
      inputHash,
      package: storedPackage,
      ...(pendingRateRequest ? { pendingRequest: pendingRateRequest } : {}),
      requireCurrentDay,
      shipmentId,
    });
    rateRequestCompleted = true;
    requireCurrentDay();
    const rates = rateResponse.rates.filter(rate => isCurrentShipDate(originDay, rate.shipDate));
    if (!rates.length && rateResponse.rates.length) {
      throw new ProfileReadError('failed-precondition', 409, 'All ShipStation rates have expired. Refresh rates before purchasing.');
    }
    await completeShipStationRateRefresh({
      common,
      deliveryId: body.deliveryId,
      dropId,
      expected: claimedExpectation,
      package: storedPackage,
      rates,
      wallet,
    });
    needsClaimCleanup = false;
    requireCurrentDay();
    return {
      deliveryId: body.deliveryId,
      shipmentId,
      package: storedPackage,
      packageCount: 1,
      rates,
      invalidRates: rateResponse.invalidRates,
      ...labelState,
    };
  } catch (error) {
    if (needsClaimCleanup && shipmentId) {
      await safelyReleaseShipStationRatesClaim({
        claimId,
        common,
        deliveryId: body.deliveryId,
        discardPendingRequest: rateRequestCompleted || shipStationOriginDay(nowMs()) !== originDay,
        dropId,
        shipmentId,
        wallet,
      });
    }
    if (error instanceof ShipStationRatesProviderError) throw profileErrorForShipStation(error);
    throw error;
  }
}

export const shipStationRateOperations = [
  defineProfileWriteOperation({
    path: fulfillmentRoutes.rates.path,
    schema: shipStationRatesSchema,
    maxBytes: MAX_SHIPSTATION_RATES_REQUEST_BYTES,
    timeoutMs: SHIPSTATION_RATES_OPERATION_TIMEOUT_MS,
    handler: (body, { wallet, common, env, dependencies }) =>
      getFulfillmentShipStationRates(body, wallet, common, env, dependencies.nowMs),
  }),
];
