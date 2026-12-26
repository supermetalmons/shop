import type { GetFulfillmentShipStationRatesResponse, UpdateFulfillmentAddressResponse } from '../../../../../shared/contracts.js';
import { isActiveShipStationLabel, isShipStationPurchaseUnresolved } from '../../../../../shared/fulfillmentTracking.js';
import type { ShipStationPackageInput } from '../../../../../shared/shipstationPackage.js';
import { commerceFieldValue, type CommerceDocumentData } from '../commerceRepositoryTypes.js';
import { ProfileReadError } from '../dataAccess.js';
import { parseDeliveryAddressSnapshot, parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import type { FulfillmentDeliveryOrderUpdates } from '../fulfillmentDeliveryOrderUpdates.js';
import { commercePackage, commerceRateQuotes } from '../profileWriteRates.js';
import {
  rejectIrlShipStationOrder, requireAvailableShipment, requireShipStationState,
  SHIPSTATION_CLAIM_TTL_MS, type ShipStationExpectation,
} from './state.js';
import type { OrderTransition, TransitionContext } from './transitionTypes.js';

type RateUpdates = Pick<FulfillmentDeliveryOrderUpdates, Extract<keyof FulfillmentDeliveryOrderUpdates,
  `shipstation.rate${string}` | `shipstation.package${string}` | `addressSnapshot.${string}` | `fulfillmentAddress${string}`>>;
type RateTransition<T = void> = Pick<OrderTransition<T>, 'value'> & { updates?: RateUpdates };
type Expected = { expected: ShipStationExpectation };
type PackageChange = Expected & { package: ShipStationPackageInput };

const remove = commerceFieldValue.delete();
const timestamp = commerceFieldValue.serverTimestamp();

export const clearRateClaim = Object.freeze({
  'shipstation.ratesClaimId': remove,
  'shipstation.ratesClaimedAt': remove,
  'shipstation.ratesClaimedBy': remove,
} satisfies RateUpdates);

export function requireRateClaim(order: CommerceDocumentData, expected: ShipStationExpectation, wallet?: string) {
  const station = requireShipStationState(order, expected);
  if (!station.ratesClaimId || !station.ratesClaimedBy || (wallet !== undefined && station.ratesClaimedBy !== wallet)) {
    throw new ProfileReadError('aborted', 409, 'The ShipStation rate refresh claim changed. Try again.');
  }
  return station;
}

export const rateTransitions = {
  'rates-claimed'({ record, nowMs }: TransitionContext, input: Expected & {
    claimId: string; wallet: string; onWriteAttempt: () => void;
  }): RateTransition<CommerceDocumentData> {
    const station = requireShipStationState(record.data, input.expected);
    requireAvailableShipment(station);
    if (station.ratesClaimedAt && nowMs - station.ratesClaimedAt < SHIPSTATION_CLAIM_TTL_MS) {
      throw new ProfileReadError('aborted', 409, 'Rates are already being refreshed for this shipment. Try again in a moment.');
    }
    input.onWriteAttempt();
    return {
      value: record.data,
      updates: {
        'shipstation.rateQuotes': remove,
        'shipstation.ratesClaimId': input.claimId,
        'shipstation.ratesClaimedBy': input.wallet,
        'shipstation.ratesClaimFenceId': remove,
        'shipstation.ratesClaimedAt': timestamp,
      },
    };
  },

  'rates-released'({ record }: TransitionContext, input: {
    shipmentId: string; claimId: string; wallet: string; discardPendingRequest: boolean;
  }): RateTransition {
    const station = parseDeliveryOrderShipStation(record.data);
    if (station.shipmentId !== input.shipmentId) return { value: undefined };
    if (!station.ratesClaimId) {
      if (station.ratesClaimFenceId === input.claimId) return { value: undefined };
      return { value: undefined, updates: { 'shipstation.ratesClaimFenceId': input.claimId } };
    }
    if (station.ratesClaimId !== input.claimId || station.ratesClaimedBy !== input.wallet) return { value: undefined };
    return {
      value: undefined,
      updates: {
        ...clearRateClaim,
        'shipstation.ratesClaimFenceId': remove,
        ...(input.discardPendingRequest ? { 'shipstation.rateRequest': remove } : {}),
      },
    };
  },

  'package-count-unsupported'({ record }: TransitionContext, input: Expected & { packageCount: number }): RateTransition {
    requireRateClaim(record.data, input.expected);
    return {
      value: undefined,
      updates: {
        'shipstation.packageCount': input.packageCount,
        'shipstation.package': remove,
        'shipstation.rateQuotes': remove,
        'shipstation.rateRequest': remove,
        ...clearRateClaim,
      },
    };
  },

  'package-changed'({ record }: TransitionContext, input: PackageChange): RateTransition {
    requireRateClaim(record.data, input.expected);
    return { value: undefined, updates: { 'shipstation.package': commercePackage(input.package), 'shipstation.packageCount': 1 } };
  },

  'rate-request-discarded'({ record }: TransitionContext, input: Expected & { requestId: string }): RateTransition {
    const station = requireRateClaim(record.data, input.expected);
    if (station.rateRequest.requestId !== input.requestId) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation rate request changed. Refresh rates again.');
    }
    return { value: undefined, updates: { 'shipstation.rateRequest': remove } };
  },

  'rate-request-pending'({ record }: TransitionContext, input: PackageChange & {
    inputHash: string; request: { requestId: string; createdAt?: string }; shipmentId: string;
  }): RateTransition {
    const station = requireRateClaim(record.data, input.expected);
    if (isActiveShipStationLabel(station.label)) {
      throw new ProfileReadError('failed-precondition', 409, 'This shipment already has a label.');
    }
    if (station.shipmentId !== input.shipmentId) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
    }
    return {
      value: undefined,
      updates: {
        'shipstation.rateRequest.requestId': input.request.requestId,
        'shipstation.rateRequest.createdAt': input.request.createdAt || remove,
        'shipstation.rateRequest.shipmentId': input.shipmentId,
        'shipstation.rateRequest.inputHash': input.inputHash,
        'shipstation.rateRequest.package': commercePackage(input.package),
        'shipstation.rateRequest.requestedAt': timestamp,
      },
    };
  },

  'rates-refreshed'({ record }: TransitionContext, input: PackageChange & {
    rates: GetFulfillmentShipStationRatesResponse['rates']; wallet: string;
  }): RateTransition {
    const station = requireRateClaim(record.data, input.expected, input.wallet);
    if (isActiveShipStationLabel(station.label)) {
      throw new ProfileReadError('failed-precondition', 409, 'This shipment already has a label.');
    }
    if (input.rates.some(rate => rate.shipmentId !== station.shipmentId)) {
      throw new ProfileReadError('aborted', 409, 'The ShipStation shipment changed. Refresh the order and try again.');
    }
    return {
      value: undefined,
      updates: {
        'shipstation.package': commercePackage(input.package),
        'shipstation.packageCount': 1,
        'shipstation.rateQuotes': commerceRateQuotes(input.rates),
        'shipstation.rateRequest': remove,
        'shipstation.ratesUpdatedBy': input.wallet,
        ...clearRateClaim,
        'shipstation.ratesUpdatedAt': timestamp,
      },
    };
  },

  'address-changed'({ record, nowMs, deliveryId }: TransitionContext, input: {
    full: string; encrypted: string; hint: string; wallet: string;
  }): RateTransition<UpdateFulfillmentAddressResponse> {
    const { full, encrypted, hint, wallet } = input;
    rejectIrlShipStationOrder(record.data);
    const station = parseDeliveryOrderShipStation(record.data);
    if (station.shipmentId) {
      throw new ProfileReadError('failed-precondition', 409,
        'This order is already in ShipStation. Update its delivery address in ShipStation.');
    }
    if (isActiveShipStationLabel(station.label)) {
      throw new ProfileReadError('failed-precondition', 409,
        'This order already has a ShipStation label. Void it before changing the delivery address.');
    }
    if (isShipStationPurchaseUnresolved(station.labelPurchase.exactStatus)) {
      throw new ProfileReadError('aborted', 409, 'Check the ShipStation label purchase status before editing this address.');
    }
    if (station.claimedAt && nowMs - station.claimedAt < SHIPSTATION_CLAIM_TTL_MS) {
      throw new ProfileReadError('aborted', 409, 'This order is being added to ShipStation. Try editing the address again in a moment.');
    }
    if (station.ratesClaimedAt && nowMs - station.ratesClaimedAt < SHIPSTATION_CLAIM_TTL_MS) {
      throw new ProfileReadError('aborted', 409, 'ShipStation rates are being refreshed. Try editing the address again in a moment.');
    }
    return {
      value: { deliveryId, address: { ...parseDeliveryAddressSnapshot(record.data), full, encrypted, hint } },
      updates: {
        'addressSnapshot.encrypted': encrypted,
        'addressSnapshot.hint': hint,
        fulfillmentAddressUpdatedBy: wallet,
        fulfillmentAddressUpdatedAt: timestamp,
        'shipstation.rateQuotes': remove,
        ...clearRateClaim,
      },
    };
  },
} as const;
