import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { normalizeCountryCode } from '../../shared/countryNormalization.ts';
import {
  canAddShipStationShipment, sameShipStationError, shipStationErrorIdentity,
} from '../../shared/fulfillmentTracking.ts';
import {
  addFulfillmentOrderToShipStation,
  fulfillmentShipStationAddressCorrectionDetails,
  getFulfillmentShipStationLabel,
  getFulfillmentShipStationRates,
  purchaseFulfillmentShipStationLabel,
  ShipStationPurchaseError,
  voidFulfillmentShipStationLabel,
} from '../api/fulfillment';
import { isInternalReceiptDeliveryOrderSource } from '../../shared/fulfillmentSources';
import type {
  FulfillmentOrder, FulfillmentShipStationInvalidRate, FulfillmentShipStationRate,
  GetFulfillmentShipStationLabelResponse, ShipStationEditableAddressField, ShipStationPackageInput,
} from '../types';
import {
  type FulfillmentShipStationAddressCorrectionSession,
  fulfillmentShipStationAddressCanRetry,
  fulfillmentShipStationAddressCorrectionFailure,
  fulfillmentShipStationAddressDraft,
  fulfillmentShipStationAddressOtherFailure,
  fulfillmentShipStationAddressPatch,
} from '../lib/fulfillmentShipStationAddress';
import { normalizeShipStationPackage, SHIPSTATION_PACKAGE_RANGE_MESSAGE } from '../../shared/shipstationPackage.js';
import { fulfillmentOrderKey } from './orders';
import { applyShipStationLabel, shipmentTrackingUpdate } from './orderTracking';
import {
  createShipStationWorkflowState,
  defaultShipStationPackageDraft,
  downloadShipStationLabel,
  parseShipStationPackageDraft,
  SHIPSTATION_PACKAGE_FIELDS,
  shipStationPackageDraft,
  shipStationWorkflowReducer,
  type ShipStationOrderEvent,
  type ShipStationPackageDraft,
  type ShipStationQuote,
  type ShipStationWorkflowEvent,
} from './shipStationWorkflow';

const defaultShipStationApi = {
  addFulfillmentOrderToShipStation,
  getFulfillmentShipStationLabel,
  getFulfillmentShipStationRates,
  purchaseFulfillmentShipStationLabel,
  voidFulfillmentShipStationLabel,
};

function requireMatchingShipment(order: FulfillmentOrder, response: { shipmentId: string }) {
  if (response.shipmentId !== order.shipstationShipmentId) {
    throw new Error('ShipStation returned a different shipment. Check its status again.');
  }
}

// A matching label alone cannot prove that the parent accepted this particular response.
const shipStationUpdate = Symbol('shipStationUpdate');
type UpdatedOrder = FulfillmentOrder & { [shipStationUpdate]?: symbol };
type LabelEvent = Extract<ShipStationOrderEvent, { response: GetFulfillmentShipStationLabelResponse }>;
type OrderResult = {
  token: symbol;
  expected: FulfillmentOrder;
  event: ShipStationOrderEvent;
};

function sameShipment(a: FulfillmentOrder | null, b: FulfillmentOrder | null) {
  return a?.shipstationShipmentId === b?.shipstationShipmentId &&
    a?.shipstationLabel?.labelId === b?.shipstationLabel?.labelId &&
    a?.shipstationLabel?.status === b?.shipstationLabel?.status &&
    sameShipStationError(shipStationErrorIdentity(a?.shipstationLabel), shipStationErrorIdentity(b?.shipstationLabel)) &&
    Boolean(a?.shipstationPurchaseUnknown) === Boolean(b?.shipstationPurchaseUnknown);
}

function samePackage(a: FulfillmentOrder | null, b: FulfillmentOrder | null) {
  return a?.shipstationPackageCount === b?.shipstationPackageCount &&
    SHIPSTATION_PACKAGE_FIELDS.every(({ key }) => a?.shipstationPackage?.[key] === b?.shipstationPackage?.[key]);
}

function requiresSamePackage(event: ShipStationOrderEvent) {
  return event.type === 'add-completed' || event.type === 'rates-received';
}

export type ShipStationWorkflowOptions = {
  order: UpdatedOrder | null;
  canManage: boolean;
  onClose: () => void;
  onOrderUpdated: (
    key: string,
    update: (current: FulfillmentOrder) => FulfillmentOrder,
  ) => void;
  isCurrentScope: () => boolean;
};

type Command = () => Promise<void>;
type Parcel = {
  draft: ShipStationPackageDraft | null;
  edit?: (field: keyof ShipStationPackageDraft, value: string) => void;
};
type ReviewQuote = Pick<ShipStationQuote, 'rates' | 'selected'> & { draft: ShipStationPackageDraft | null };

type ShipStationStep =
  | { phase: 'inactive' }
  | { phase: 'unlinked' }
  | { phase: 'multi-package'; count: number }
  | {
      phase: 'add'; parcel: Parcel; add?: Command;
      correction?: FulfillmentShipStationAddressCorrectionSession & { edit?: (field: ShipStationEditableAddressField, value: string) => void };
    }
  | { phase: 'rates'; parcel: Parcel; refresh: boolean; invalidRates: FulfillmentShipStationInvalidRate[]; getRates?: Command }
  | (ShipStationQuote & {
      phase: 'quoted'; parcel: Parcel;
      select: (rateId: string) => void; toggle: () => void; review: () => void;
    })
  | {
      phase: 'review'; quote: ReviewQuote; requestId: string | null; invalidRates: FulfillmentShipStationInvalidRate[];
      back: () => void; confirm: Command;
    }
  | { phase: 'purchasing'; quote: ReviewQuote | null; requestId: string }
  | {
      phase: 'unknown'; requestId: string | null; check?: Command;
      confirmation?: { shipmentId: string; labelId: string; valid: boolean; edit?: (labelId: string) => void; confirm?: Command };
    }
  | { phase: 'check'; check?: Command }
  | { phase: 'label'; download?: Command; reviewVoid?: () => void }
  | { phase: 'void-review'; back?: () => void; confirm?: Command };

export function useShipStationWorkflow(
  { order, canManage, onClose, onOrderUpdated, isCurrentScope }: ShipStationWorkflowOptions,
  api = defaultShipStationApi,
) {
  const [state, dispatch] = useReducer(shipStationWorkflowReducer, undefined, createShipStationWorkflowState);
  const contextRef = useRef<{ state: typeof state; order: FulfillmentOrder | null; key: string; canManage: boolean } | null>(null);
  const operationPendingRef = useRef<symbol | null>(null);
  const [result, setResult] = useState<OrderResult | null>(null);
  const orderKey = order ? fulfillmentOrderKey(order) : '';
  const { purchase } = state;
  const manageable = canManage && order && !isInternalReceiptDeliveryOrderSource(order.source);
  const busy = state.operation !== 'idle' || purchase.phase === 'purchasing';

  useLayoutEffect(() => {
    const previous = contextRef.current;
    contextRef.current = { state, order, key: orderKey, canManage };
    if (result) setResult(null);
    const expected = result?.expected ?? previous?.order ?? null;
    const packageChanged = !samePackage(expected, order);
    const packageRequired = result ? requiresSamePackage(result.event) : state.operation === 'rates' || state.operation === 'adding';
    if (previous?.key !== orderKey || !sameShipment(expected, order) ||
      (packageChanged && packageRequired) || (result && order?.[shipStationUpdate] !== result.token)) {
      operationPendingRef.current = null;
      dispatch({ type: 'reset' });
    } else if (result) {
      const { event } = result;
      dispatch(event);
      if (event.type === 'label-received' && event.download && event.response.labelDownloadUrl && canManage && isCurrentScope()) {
        downloadShipStationLabel(event.response.labelDownloadUrl);
      }
    } else if (packageChanged) {
      dispatch({ type: 'package-changed' });
    }
  }, [order, orderKey, canManage, isCurrentScope, result, state]);

  useLayoutEffect(() => () => {
    contextRef.current = null;
    operationPendingRef.current = null;
  }, []);

  const canOperate = useCallback(() => {
    const current = contextRef.current;
    return !busy && !operationPendingRef.current && isCurrentScope() && current?.state === state &&
      current.order === order && current.canManage;
  }, [busy, order, isCurrentScope, state]);

  const beginOperation = useCallback(() => {
    if (!canOperate()) return null;
    const operation = Symbol();
    operationPendingRef.current = operation;
    return () => operationPendingRef.current === operation && isCurrentScope();
  }, [canOperate, isCurrentScope]);

  const finishOperation = useCallback((isCurrent: () => boolean) => {
    if (!isCurrent()) return;
    operationPendingRef.current = null;
    dispatch({ type: 'finished' });
  }, []);

  const updateCurrentOrder = useCallback((
    requested: FulfillmentOrder, update: (order: FulfillmentOrder) => FulfillmentOrder, event: ShipStationOrderEvent,
  ) => {
    const token = Symbol();
    const expected = update(requested);
    onOrderUpdated(fulfillmentOrderKey(requested), current => {
      if (!sameShipment(current, requested) || (requiresSamePackage(event) && !samePackage(current, requested))) return current;
      return { ...(current === requested ? expected : update(current)), [shipStationUpdate]: token };
    });
    setResult({ token, expected, event });
  }, [onOrderUpdated]);

  const applyLabelResponse = useCallback((
    requested: FulfillmentOrder, event: LabelEvent,
    changes: Pick<FulfillmentOrder, 'shipstationPackage' | 'shipstationPackageCount'> = {},
  ) => {
    const { response } = event;
    requireMatchingShipment(requested, response);
    updateCurrentOrder(requested, current => ({ ...applyShipStationLabel(current, requested, response), ...changes }), event);
  }, [updateCurrentOrder]);

  const addressBaseline = useMemo(
    () => order ? fulfillmentShipStationAddressDraft(order.address) : null,
    [order],
  );
  const correctionCountryCode = state.addressCorrection?.draft.country_code;
  const targetBaseline = useMemo(
    () => order && correctionCountryCode !== undefined
      ? fulfillmentShipStationAddressDraft({ ...order.address, countryCode: correctionCountryCode })
      : addressBaseline,
    [order, addressBaseline, correctionCountryCode],
  );
  const label = order?.shipstationLabel;
  const checkedError = state.checkedError &&
    state.checkedError.identity.shipmentId === order?.shipstationShipmentId &&
    sameShipStationError(state.checkedError.identity, shipStationErrorIdentity(label))
    ? state.checkedError : null;
  const labelConfirmation = canManage && order?.shipstationPurchaseUnknown &&
    purchase.phase === 'unknown' && purchase.confirmation &&
    purchase.confirmation.shipmentId === order.shipstationShipmentId &&
    purchase.confirmation.orderVersion === order.fulfillmentTrackingVersion
    ? purchase.confirmation : undefined;
  const canConfirmLabel = Boolean(labelConfirmation && /^[A-Za-z0-9_-]{1,64}$/.test(labelConfirmation.labelId.trim()));

  const close = () => {
    if (busy || operationPendingRef.current) return;
    dispatch({ type: 'reset' });
    onClose();
  };

  const addShipment = async (order: FulfillmentOrder, draft: ShipStationPackageDraft) => {
    if (!canOperate()) return;
    const patch = state.addressCorrection && fulfillmentShipStationAddressPatch(state.addressCorrection, targetBaseline);
    const addressPatch = patch && Object.keys(patch).length > 0 ? patch : undefined;
    const parcel = normalizeShipStationPackage(parseShipStationPackageDraft(draft));
    if (!parcel) {
      dispatch({ type: 'failed', message: SHIPSTATION_PACKAGE_RANGE_MESSAGE });
      return;
    }
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    dispatch({ type: 'started', operation: 'adding' });
    try {
      const response = await api.addFulfillmentOrderToShipStation(
        order.deliveryId, order.dropId, parcel, addressPatch,
      );
      if (!isCurrent()) return;
      const now = Date.now();
      updateCurrentOrder(order, current => ({
        ...current,
        shipstationShipmentId: response.shipmentId,
        shipstationAddedAt: response.shipstationAddedAt ?? current.shipstationAddedAt ?? now,
        ...shipmentTrackingUpdate(current, order, response),
        ...(!response.alreadyAdded ? { shipstationPackage: parcel, shipstationPackageCount: 1 } : {}),
      }), {
        type: 'add-completed', key: orderKey,
        warning: response.alreadyAdded
          ? `This order was already in ShipStation, so these measurements${addressPatch ? ' and address corrections' : ''} were not applied.`
          : null,
      });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      const correction = fulfillmentShipStationAddressCorrectionDetails(err);
      const correctionBaseline = addressPatch?.country_code
        ? fulfillmentShipStationAddressDraft({ ...order.address, countryCode: addressPatch.country_code })
        : addressBaseline;
      dispatch({
        type: 'add-failed',
        message: err instanceof Error ? err.message : 'Failed to add the order to ShipStation',
        correction: correction
          ? fulfillmentShipStationAddressCorrectionFailure(
              state.addressCorrection, correctionBaseline, correction.fields, addressPatch ?? {},
              normalizeCountryCode(order.address.countryCode) || order.address.country,
            )
          : fulfillmentShipStationAddressOtherFailure(state.addressCorrection, addressPatch ?? {}),
      });
    } finally {
      finishOperation(isCurrent);
    }
  };

  const getRates = async (order: FulfillmentOrder) => {
    if (!canOperate()) return;
    const packageDraft = state.packageEdits[orderKey];
    const draftPackage = packageDraft ? parseShipStationPackageDraft(packageDraft) : undefined;
    const canonicalPackage = order.shipstationPackage;
    const draftMatchesCanonical = Boolean(
      draftPackage && canonicalPackage &&
      SHIPSTATION_PACKAGE_FIELDS.every(({ key: field }) => draftPackage[field] === canonicalPackage[field]),
    );
    let parcel: ShipStationPackageInput | undefined;
    if (draftPackage && !draftMatchesCanonical) {
      parcel = normalizeShipStationPackage(draftPackage) ?? undefined;
      if (!parcel) {
        dispatch({ type: 'failed', message: SHIPSTATION_PACKAGE_RANGE_MESSAGE });
        return;
      }
    }
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    dispatch({ type: 'started', operation: 'rates' });
    try {
      const response = await api.getFulfillmentShipStationRates(
        order.deliveryId, order.dropId, parcel,
      );
      if (!isCurrent()) return;
      const packageCountUnknown = response.packageCount === 0 &&
        (response.purchaseUnknown || (response.label && response.label.status !== 'voided' && !response.canRetryLabel));
      applyLabelResponse(order, { type: 'rates-received', key: orderKey, response }, {
        ...(response.package ? { shipstationPackage: response.package } : {}),
        ...(!packageCountUnknown ? { shipstationPackageCount: response.packageCount } : {}),
      });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      dispatch({ type: 'failed', message: err instanceof Error ? err.message : 'Failed to get ShipStation rates' });
    } finally {
      finishOperation(isCurrent);
    }
  };

  const confirmPurchase = async (order: FulfillmentOrder, selected: FulfillmentShipStationRate) => {
    if (purchase.phase !== 'review') return;
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    const requestId = purchase.requestId ?? globalThis.crypto.randomUUID();
    dispatch({ type: 'purchase-started', requestId });
    try {
      const response = await api.purchaseFulfillmentShipStationLabel({
        dropId: order.dropId,
        deliveryId: order.deliveryId,
        rateId: selected.rateId,
        expectedTotal: selected.totalAmount,
        requestId,
        ...(checkedError?.canRetry ? { reviewedError: checkedError.identity } : {}),
      });
      if (!isCurrent()) return;
      applyLabelResponse(order, { type: 'purchase-completed', response });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      const message = err instanceof Error ? err.message : 'Failed to purchase the ShipStation label';
      const action = err instanceof ShipStationPurchaseError ? err.action : 'check-status';
      const event = { type: 'purchase-failed', message, action } as const;
      if (action === 'check-status') {
        updateCurrentOrder(order, current => ({ ...current, shipstationPurchaseUnknown: true }), event);
      } else dispatch(event);
    } finally {
      finishOperation(isCurrent);
    }
  };

  const confirmVoid = async (order: FulfillmentOrder, labelId: string) => {
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    dispatch({ type: 'started', operation: 'voiding' });
    try {
      const response = await api.voidFulfillmentShipStationLabel({
        dropId: order.dropId, deliveryId: order.deliveryId, labelId,
      });
      if (!isCurrent()) return;
      if (response.label.labelId !== labelId) {
        throw new Error('ShipStation returned a different label. Check its status again.');
      }
      applyLabelResponse(order, { type: 'void-completed', response });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      dispatch({ type: 'failed', message: err instanceof Error ? err.message : 'Failed to void the ShipStation label' });
    } finally {
      finishOperation(isCurrent);
    }
  };

  const requestLabel = useCallback(async (action: 'check' | 'confirm' | 'download') => {
    if (!order?.shipstationShipmentId || !canManage) return;
    if (action === 'confirm' && (!labelConfirmation || !canConfirmLabel)) return;
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    dispatch({ type: 'started', operation: 'label' });
    try {
      const { deliveryId, dropId } = order;
      const response = action === 'confirm' && labelConfirmation
        ? await api.getFulfillmentShipStationLabel(deliveryId, dropId, {
          ...labelConfirmation, labelId: labelConfirmation.labelId.trim(),
        })
        : await api.getFulfillmentShipStationLabel(deliveryId, dropId);
      if (!isCurrent()) return;
      const download = action === 'download' && !response.purchaseUnknown && response.label?.status === 'completed';
      applyLabelResponse(order, { type: 'label-received', response, download });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      dispatch({ type: 'failed', message: err instanceof Error ? err.message : 'Failed to check the ShipStation label' });
    } finally {
      finishOperation(isCurrent);
    }
  }, [order, api, beginOperation, canManage, finishOperation, applyLabelResponse, labelConfirmation, canConfirmLabel]);

  useEffect(() => {
    if (!manageable || !order?.shipstationShipmentId || label?.status !== 'processing' || busy) return;
    const interval = window.setInterval(() => { void requestLabel('check'); }, 2500);
    return () => window.clearInterval(interval);
  }, [busy, manageable, label?.status, order?.shipstationShipmentId, requestLabel]);

  const send = (event: ShipStationWorkflowEvent) => {
    if (canOperate()) dispatch(event);
  };

  function currentStep(): ShipStationStep {
    if (!order || !manageable) return { phase: 'inactive' };
    const { shipstationShipmentId: shipmentId, shipstationPackageCount: count } = order;
    const unknown = purchase.phase === 'unknown' || order.shipstationPurchaseUnknown;
    if (!shipmentId && (unknown || order.shipstationUnlinkedLabelError)) return { phase: 'unlinked' };
    const check = busy ? undefined : () => requestLabel('check');
    if (unknown) {
      return {
        phase: 'unknown', requestId: purchase.phase === 'unknown' ? purchase.requestId : null, check,
        confirmation: labelConfirmation && {
          shipmentId: labelConfirmation.shipmentId, labelId: labelConfirmation.labelId, valid: canConfirmLabel,
          edit: busy ? undefined : labelId => send({ type: 'confirmation-edited', labelId }),
          confirm: !busy && canConfirmLabel ? () => requestLabel('confirm') : undefined,
        },
      };
    }
    if (shipmentId && (label?.status === 'processing' || (label?.status === 'error' && !checkedError?.canRetry))) {
      return { phase: 'check', check };
    }
    if (shipmentId && label?.status === 'completed') {
      const { labelId } = label;
      const current = (purchase.phase === 'label' || purchase.phase === 'void-review') &&
        purchase.shipmentId === shipmentId && purchase.labelId === labelId ? purchase : null;
      if (current?.phase === 'void-review') {
        return {
          phase: 'void-review',
          back: busy ? undefined : () => send({ type: 'void-cancelled' }),
          confirm: busy ? undefined : () => confirmVoid(order, labelId),
        };
      }
      return {
        phase: 'label',
        download: busy ? undefined : async () => {
          if (!canOperate()) return;
          if (current?.downloadUrl) downloadShipStationLabel(current.downloadUrl);
          else await requestLabel('download');
        },
        reviewVoid: busy ? undefined : () => send({ type: 'void-reviewed', shipmentId, labelId }),
      };
    }
    const draft = state.packageEdits[orderKey] ?? (order.shipstationPackage
      ? shipStationPackageDraft(order.shipstationPackage) : shipmentId ? null : defaultShipStationPackageDraft(order));
    const parcel: Parcel = {
      draft,
      edit: draft && !busy ? (field, value) => send({ type: 'package-edited', key: orderKey, draft, field, value }) : undefined,
    };
    if (!shipmentId) {
      if (!canAddShipStationShipment(order)) return { phase: 'inactive' };
      const correction = state.addressCorrection;
      const valid = !correction?.visibleFields.length || fulfillmentShipStationAddressCanRetry(correction, targetBaseline);
      return {
        phase: 'add', parcel, add: !busy && valid && draft ? () => addShipment(order, draft) : undefined,
        correction: correction?.visibleFields.length ? {
          ...correction,
          edit: busy ? undefined : (field, value) => send({ type: 'address-edited', field, value }),
        } : undefined,
      };
    }
    const quote = 'quote' in purchase && purchase.quote?.selected.shipmentId === shipmentId ? purchase.quote : null;
    const review = quote && { draft, rates: quote.rates, selected: quote.selected };
    if (purchase.phase === 'purchasing') return { phase: 'purchasing', quote: review, requestId: purchase.requestId };
    if (count != null && count !== 1) return { phase: 'multi-package', count };
    if (quote && review) {
      const invalidRates = quote.invalidRates.filter(rate => rate.responseIssue);
      if (purchase.phase === 'review') {
        return {
          phase: 'review', quote: review, requestId: purchase.requestId, invalidRates,
          back: () => send({ type: 'purchase-cancelled' }),
          confirm: () => confirmPurchase(order, quote.selected),
        };
      }
      return {
        phase: 'quoted', parcel, ...quote, invalidRates,
        toggle: () => send({ type: 'rates-toggled' }),
        select: rateId => send({ type: 'rate-selected', rateId }),
        review: () => send({ type: 'purchase-reviewed', requestId: globalThis.crypto.randomUUID() }),
      };
    }
    return {
      phase: 'rates', parcel, refresh: purchase.phase === 'refresh-rates',
      invalidRates: purchase.phase === 'refresh-rates' ? purchase.invalidRates ?? [] : [],
      getRates: busy ? undefined : () => getRates(order),
    };
  }

  return { step: currentStep(), checkedError, busy, error: state.error, close };
}
