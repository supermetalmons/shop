import type {
  FulfillmentOrder,
  FulfillmentShipStationInvalidRate,
  FulfillmentShipStationRate,
  GetFulfillmentShipStationLabelResponse,
  GetFulfillmentShipStationRatesResponse,
  ShipStationEditableAddressField,
  ShipStationPackageInput,
} from '../types';
import type { FulfillmentShipStationAddressCorrectionSession } from '../lib/fulfillmentShipStationAddress';
import type {
  GetFulfillmentShipStationLabelRequest,
  PurchaseFulfillmentShipStationLabelResponse,
  ShipStationErrorIdentity,
  ShipStationPurchaseAction,
  VoidFulfillmentShipStationLabelResponse,
} from '../../shared/contracts.ts';
import { sameShipStationError, shipStationErrorIdentity } from '../../shared/fulfillmentTracking.ts';
import { defaultShipStationPackage } from '../../shared/shipstationPackage.js';
import { buildShipStationCustomsDeclaration } from '../../shared/shipstationCustoms.js';
import { parseShipStationShipTo } from '../../shared/shipstationAddress.js';
import { normalizeCountryCode } from '../../shared/countryNormalization.ts';

export type ShipStationPackageDraft = { length: string; width: string; height: string; weight: string };

export const SHIPSTATION_PACKAGE_FIELDS: { key: keyof ShipStationPackageDraft; label: string; ariaLabel: string }[] = [
  { key: 'length', label: 'L in', ariaLabel: 'Package length in inches' },
  { key: 'width', label: 'W in', ariaLabel: 'Package width in inches' },
  { key: 'height', label: 'H in', ariaLabel: 'Package height in inches' },
  { key: 'weight', label: 'oz', ariaLabel: 'Package weight in ounces' },
];

export function defaultShipStationPackageDraft(order: FulfillmentOrder): ShipStationPackageDraft {
  const parcel = defaultShipStationPackage(order.boxes.length + order.looseDudes.length);
  const countryCode = parseShipStationShipTo(order.address.full, order.address.countryCode, order.address.country).shipTo?.country_code
    || normalizeCountryCode(order.address.countryCode)
    || normalizeCountryCode(order.address.country);
  if (countryCode === 'US') return shipStationPackageDraft(parcel);
  const declaration = buildShipStationCustomsDeclaration(order.dropId, order.boxes.length, order.looseDudes.length);
  return shipStationPackageDraft(
    declaration && parcel.weight < declaration.minimumPackageWeightOunces
      ? { ...parcel, weight: declaration.minimumPackageWeightOunces }
      : parcel,
  );
}

export function shipStationPackageDraft(parcel: ShipStationPackageInput): ShipStationPackageDraft {
  return {
    length: String(parcel.length),
    width: String(parcel.width),
    height: String(parcel.height),
    weight: String(parcel.weight),
  };
}

export function parseShipStationPackageDraft(draft: ShipStationPackageDraft): ShipStationPackageInput {
  const measurement = (value: string) => Number(value.trim().replace(',', '.'));
  return {
    length: measurement(draft.length),
    width: measurement(draft.width),
    height: measurement(draft.height),
    weight: measurement(draft.weight),
  };
}

export function downloadShipStationLabel(url: string): void {
  if (typeof window === 'undefined' || !/^https:\/\//i.test(url)) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

type ShipStationOperation = 'idle' | 'adding' | 'rates' | 'label' | 'voiding';

export type ShipStationQuote = {
  rates: FulfillmentShipStationRate[];
  invalidRates: FulfillmentShipStationInvalidRate[];
  selected: FulfillmentShipStationRate;
  expanded: boolean;
};

type Purchase =
  | { phase: 'idle' }
  | { phase: 'refresh-rates'; invalidRates?: FulfillmentShipStationInvalidRate[] }
  | { phase: 'quoted'; quote: ShipStationQuote }
  | { phase: 'review'; quote: ShipStationQuote; requestId: string | null }
  | { phase: 'purchasing'; quote: ShipStationQuote | null; requestId: string }
  | { phase: 'unknown'; requestId: string | null; confirmation?: GetFulfillmentShipStationLabelRequest['confirmLabel'] }
  | { phase: 'label' | 'void-review'; shipmentId: string; labelId: string; downloadUrl: string | null };

type ShipStationWorkflowState = {
  operation: ShipStationOperation;
  purchase: Purchase;
  error: string | null;
  packageEdits: Record<string, ShipStationPackageDraft>;
  addressCorrection: FulfillmentShipStationAddressCorrectionSession | null;
  checkedError: { identity: ShipStationErrorIdentity; canRetry: boolean } | null;
};

export function createShipStationWorkflowState(): ShipStationWorkflowState {
  return {
    operation: 'idle',
    purchase: { phase: 'idle' },
    error: null,
    packageEdits: {},
    addressCorrection: null,
    checkedError: null,
  };
}

export type ShipStationOrderEvent =
  | { type: 'add-completed'; key: string; warning: string | null }
  | { type: 'rates-received'; key: string; response: GetFulfillmentShipStationRatesResponse }
  | { type: 'purchase-completed'; response: PurchaseFulfillmentShipStationLabelResponse }
  | { type: 'purchase-failed'; message: string; action: ShipStationPurchaseAction }
  | { type: 'void-completed'; response: VoidFulfillmentShipStationLabelResponse }
  | { type: 'label-received'; response: GetFulfillmentShipStationLabelResponse; download: boolean };

export type ShipStationWorkflowEvent =
  | ShipStationOrderEvent
  | { type: 'reset' }
  | { type: 'started'; operation: Exclude<ShipStationOperation, 'idle'> }
  | { type: 'finished' }
  | { type: 'failed'; message: string }
  | { type: 'package-changed' }
  | { type: 'package-edited'; key: string; draft: ShipStationPackageDraft; field: keyof ShipStationPackageDraft; value: string }
  | { type: 'address-edited'; field: ShipStationEditableAddressField; value: string }
  | { type: 'add-failed'; message: string; correction: FulfillmentShipStationAddressCorrectionSession | null }
  | { type: 'rates-toggled' }
  | { type: 'rate-selected'; rateId: string }
  | { type: 'purchase-reviewed'; requestId: string }
  | { type: 'purchase-cancelled' }
  | { type: 'purchase-started'; requestId: string }
  | { type: 'confirmation-edited'; labelId: string }
  | { type: 'void-reviewed'; shipmentId: string; labelId: string }
  | { type: 'void-cancelled' };

function withoutPackageEdit(edits: ShipStationWorkflowState['packageEdits'], key: string) {
  if (!Object.hasOwn(edits, key)) return edits;
  const next = { ...edits };
  delete next[key];
  return next;
}

function observedPurchase(response: GetFulfillmentShipStationLabelResponse, requestId: string | null = null): Purchase {
  const { shipmentId, label, labelDownloadUrl, purchaseUnknown, canConfirmLabel, fulfillmentTrackingVersion } = response;
  if (purchaseUnknown) {
    return {
      phase: 'unknown', requestId,
      confirmation: canConfirmLabel && fulfillmentTrackingVersion
        ? { labelId: '', shipmentId, orderVersion: fulfillmentTrackingVersion }
        : undefined,
    };
  }
  if (label?.status !== 'completed') return { phase: 'idle' };
  return { phase: 'label', shipmentId, labelId: label.labelId, downloadUrl: labelDownloadUrl || null };
}

function invalidateQuote(purchase: Purchase): Purchase {
  switch (purchase.phase) {
    case 'quoted':
    case 'review':
    case 'refresh-rates':
      return { phase: 'refresh-rates' };
    case 'purchasing':
      return { ...purchase, quote: null };
    default:
      return purchase;
  }
}

function recoverPurchase(purchase: Extract<Purchase, { phase: 'purchasing' }>, action: ShipStationPurchaseAction): Purchase {
  switch (action) {
    case 'review': return purchase.quote ? { phase: 'review', quote: purchase.quote, requestId: null } : { phase: 'refresh-rates' };
    case 'refresh-rates': return { phase: 'refresh-rates' };
    case 'check-status': return { phase: 'unknown', requestId: purchase.requestId };
  }
}

export function shipStationWorkflowReducer(
  state: ShipStationWorkflowState,
  event: ShipStationWorkflowEvent,
): ShipStationWorkflowState {
  const { purchase } = state;
  switch (event.type) {
    case 'reset':
      return { ...createShipStationWorkflowState(), packageEdits: state.packageEdits };
    case 'started':
      return {
        ...state, operation: event.operation, error: null,
        purchase: event.operation === 'rates' ? { phase: 'refresh-rates' } : purchase,
      };
    case 'finished':
      return { ...state, operation: 'idle' };
    case 'failed':
      return { ...state, error: event.message, checkedError: state.operation === 'rates' ? null : state.checkedError };
    case 'package-changed':
      return { ...state, purchase: invalidateQuote(purchase) };
    case 'package-edited':
      return {
        ...state,
        packageEdits: {
          ...state.packageEdits,
          [event.key]: { ...(state.packageEdits[event.key] ?? event.draft), [event.field]: event.value },
        },
        purchase: invalidateQuote(purchase),
        error: null,
      };
    case 'address-edited':
      return state.addressCorrection ? {
        ...state,
        addressCorrection: {
          ...state.addressCorrection,
          draft: {
            ...state.addressCorrection.draft,
            [event.field]: event.field === 'country_code' ? event.value.toUpperCase() : event.value,
          },
        },
      } : state;
    case 'add-completed':
      return {
        ...state, addressCorrection: null, error: event.warning,
        packageEdits: withoutPackageEdit(state.packageEdits, event.key),
      };
    case 'add-failed':
      return { ...state, error: event.message, addressCorrection: event.correction };
    case 'rates-received': {
      const response = event.response;
      const checkedError = response.canRetryLabel && state.checkedError?.canRetry &&
        state.checkedError.identity.shipmentId === response.shipmentId &&
        sameShipStationError(state.checkedError.identity, shipStationErrorIdentity(response.label))
        ? state.checkedError : null;
      const canUseRates = !response.purchaseUnknown && response.packageCount === 1 &&
        (!response.label || response.label.status === 'voided' || checkedError !== null);
      const { rates, invalidRates } = response;
      const selected = rates[0];
      return {
        ...state, checkedError,
        packageEdits: response.package ? withoutPackageEdit(state.packageEdits, event.key) : state.packageEdits,
        purchase: !canUseRates ? observedPurchase(response)
          : selected ? { phase: 'quoted', quote: { rates, invalidRates, selected, expanded: false } }
            : { phase: 'refresh-rates', invalidRates },
        error: canUseRates && !selected && !invalidRates.length
          ? 'ShipStation returned no valid rates for this shipment.' : null,
      };
    }
    case 'rates-toggled': {
      if (purchase.phase !== 'quoted') return state;
      const { quote } = purchase;
      return { ...state, purchase: { phase: 'quoted', quote: { ...quote, expanded: !quote.expanded } } };
    }
    case 'rate-selected': {
      if (purchase.phase !== 'quoted') return state;
      const selected = purchase.quote.rates.find(rate => rate.rateId === event.rateId);
      return selected ? { ...state, purchase: { phase: 'quoted', quote: { ...purchase.quote, selected } }, error: null } : state;
    }
    case 'purchase-reviewed':
      if (purchase.phase !== 'quoted') return state;
      return { ...state, purchase: { phase: 'review', quote: purchase.quote, requestId: event.requestId }, error: null };
    case 'purchase-cancelled':
      if (purchase.phase !== 'review') return state;
      return { ...state, purchase: { phase: 'quoted', quote: purchase.quote }, error: null };
    case 'purchase-started':
      if (purchase.phase !== 'review') return state;
      return { ...state, purchase: { phase: 'purchasing', quote: purchase.quote, requestId: event.requestId }, error: null };
    case 'purchase-completed':
      if (purchase.phase !== 'purchasing') return state;
      return { ...state, purchase: observedPurchase(event.response), checkedError: null };
    case 'purchase-failed': {
      if (purchase.phase !== 'purchasing') return state;
      const next = recoverPurchase(purchase, event.action);
      return {
        ...state, purchase: next, error: event.message,
        checkedError: next.phase === 'unknown' ? null : state.checkedError,
      };
    }
    case 'confirmation-edited':
      if (purchase.phase !== 'unknown' || !purchase.confirmation) return state;
      return { ...state, purchase: { ...purchase, confirmation: { ...purchase.confirmation, labelId: event.labelId } }, error: null };
    case 'void-reviewed': {
      const { shipmentId, labelId } = event;
      const downloadUrl = purchase.phase === 'label' && purchase.shipmentId === shipmentId && purchase.labelId === labelId
        ? purchase.downloadUrl : null;
      return { ...state, purchase: { phase: 'void-review', shipmentId, labelId, downloadUrl }, error: null };
    }
    case 'void-cancelled':
      if (purchase.phase !== 'void-review') return state;
      return { ...state, purchase: { ...purchase, phase: 'label' }, error: null };
    case 'void-completed':
      return { ...state, purchase: { phase: 'idle' }, checkedError: null };
    case 'label-received': {
      const identity = shipStationErrorIdentity(event.response.label);
      return {
        ...createShipStationWorkflowState(),
        operation: state.operation,
        error: event.download && !event.response.labelDownloadUrl ? 'The ShipStation label PDF is not ready yet.' : null,
        packageEdits: state.packageEdits,
        purchase: observedPurchase(event.response, purchase.phase === 'unknown' ? purchase.requestId : null),
        checkedError: identity ? { identity, canRetry: event.response.canRetryLabel === true } : null,
      };
    }
  }
}
