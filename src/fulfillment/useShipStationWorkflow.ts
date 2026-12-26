import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { normalizeCountryCode } from '../../shared/countryNormalization.ts';
import {
  canAddShipStationShipment, isActiveShipStationLabel, sameShipStationError, shipStationErrorIdentity,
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
import type { FulfillmentOrder, GetFulfillmentShipStationLabelResponse, ShipStationEditableAddressField, ShipStationPackageInput } from '../types';
import {
  fulfillmentShipStationAddressCanRetry,
  fulfillmentShipStationAddressCorrectionFailure,
  fulfillmentShipStationAddressDraft,
  fulfillmentShipStationAddressOtherFailure,
  fulfillmentShipStationAddressPatch,
} from '../lib/fulfillmentShipStationAddress';
import { groupFulfillmentShipStationRates, prepareFulfillmentShipStationRates } from '../lib/fulfillmentShipStationRates';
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

export function useShipStationWorkflow(
  { order: activeShipstationOrder, canManage, onClose, onOrderUpdated, isCurrentScope }: ShipStationWorkflowOptions,
  api = defaultShipStationApi,
) {
  const [state, dispatch] = useReducer(shipStationWorkflowReducer, undefined, createShipStationWorkflowState);
  const contextRef = useRef<{ state: typeof state; order: FulfillmentOrder | null; key: string; canManage: boolean } | null>(null);
  const operationPendingRef = useRef<symbol | null>(null);
  const [result, setResult] = useState<OrderResult | null>(null);
  const activeShipstationOrderKeyResolved = activeShipstationOrder ? fulfillmentOrderKey(activeShipstationOrder) : '';

  useLayoutEffect(() => {
    const previous = contextRef.current;
    contextRef.current = { state, order: activeShipstationOrder, key: activeShipstationOrderKeyResolved, canManage };
    if (result) setResult(null);
    const expected = result?.expected ?? previous?.order ?? null;
    const packageChanged = !samePackage(expected, activeShipstationOrder);
    const packageRequired = result ? requiresSamePackage(result.event) : state.operation === 'rates' || state.operation === 'adding';
    if (previous?.key !== activeShipstationOrderKeyResolved || !sameShipment(expected, activeShipstationOrder) ||
      (packageChanged && packageRequired) || (result && activeShipstationOrder?.[shipStationUpdate] !== result.token)) {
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
  }, [activeShipstationOrder, activeShipstationOrderKeyResolved, canManage, isCurrentScope, result, state]);

  useLayoutEffect(() => () => {
    contextRef.current = null;
    operationPendingRef.current = null;
  }, []);

  const canOperate = useCallback(() => {
    const current = contextRef.current;
    return !operationPendingRef.current && isCurrentScope() && current?.state === state &&
      current.order === activeShipstationOrder && current.canManage;
  }, [activeShipstationOrder, isCurrentScope, state]);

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

  const activeShipstationAddressBaseline = useMemo(
    () => activeShipstationOrder ? fulfillmentShipStationAddressDraft(activeShipstationOrder.address) : null,
    [activeShipstationOrder],
  );
  const correctionCountryCode = state.addressCorrection?.draft.country_code;
  const activeShipstationAddressTargetBaseline = useMemo(
    () => activeShipstationOrder && correctionCountryCode !== undefined
      ? fulfillmentShipStationAddressDraft({ ...activeShipstationOrder.address, countryCode: correctionCountryCode })
      : activeShipstationAddressBaseline,
    [activeShipstationOrder, activeShipstationAddressBaseline, correctionCountryCode],
  );
  const activeShipstationPackageDraft = activeShipstationOrder
    ? state.packageEdits[activeShipstationOrderKeyResolved] ??
      (activeShipstationOrder.shipstationPackage
        ? shipStationPackageDraft(activeShipstationOrder.shipstationPackage)
        : defaultShipStationPackageDraft(activeShipstationOrder))
    : { length: '', width: '', height: '', weight: '' };
  const activeShipstationLabel = activeShipstationOrder?.shipstationLabel;
  const activeShipstationHasLabel = isActiveShipStationLabel(activeShipstationLabel);
  const hasLabelError = activeShipstationLabel?.status === 'error';
  const activeShipstationErrorCheck = state.checkedError &&
    state.checkedError.identity.shipmentId === activeShipstationOrder?.shipstationShipmentId &&
    sameShipStationError(state.checkedError.identity, shipStationErrorIdentity(activeShipstationLabel))
    ? state.checkedError : null;
  const activeShipstationPackageKnown = Boolean(
    activeShipstationOrder &&
      (!activeShipstationOrder.shipstationShipmentId ||
        activeShipstationOrder.shipstationPackage ||
        state.packageEdits[activeShipstationOrderKeyResolved]),
  );
  const activeShipstationMultiPackage = Boolean(
    activeShipstationOrder?.shipstationShipmentId &&
      activeShipstationOrder.shipstationPackageCount != null &&
      activeShipstationOrder.shipstationPackageCount !== 1,
  );
  const { purchase } = state;
  const activeShipstationPurchaseUnknown = purchase.phase === 'unknown' || Boolean(activeShipstationOrder?.shipstationPurchaseUnknown);
  const labelConfirmation = canManage && activeShipstationOrder?.shipstationPurchaseUnknown &&
    purchase.phase === 'unknown' && purchase.confirmation &&
    purchase.confirmation.shipmentId === activeShipstationOrder.shipstationShipmentId &&
    purchase.confirmation.orderVersion === activeShipstationOrder.fulfillmentTrackingVersion
    ? purchase.confirmation : undefined;
  const canConfirmLabel = Boolean(labelConfirmation && /^[A-Za-z0-9_-]{1,64}$/.test(labelConfirmation.labelId.trim()));
  const completedLabel = activeShipstationLabel?.status === 'completed' && !activeShipstationPurchaseUnknown
    ? activeShipstationLabel : null;
  const currentLabel = (purchase.phase === 'label' || purchase.phase === 'void-review') &&
    purchase.shipmentId === activeShipstationOrder?.shipstationShipmentId && purchase.labelId === completedLabel?.labelId
    ? purchase : null;
  const activeShipstationBusy = state.operation !== 'idle' || purchase.phase === 'purchasing';
  const quote = 'quote' in purchase && purchase.quote?.selected.shipmentId === activeShipstationOrder?.shipstationShipmentId
    ? purchase.quote : null;
  const activeShipstationSelectedRate = quote?.selected ?? null;
  const selectedRateId = activeShipstationSelectedRate?.rateId ?? null;
  const activeShipstationPreparedRates = useMemo(() => prepareFulfillmentShipStationRates(quote?.rates ?? []), [quote?.rates]);
  const activeShipstationRateGroups = useMemo(
    () => groupFulfillmentShipStationRates(activeShipstationPreparedRates.rates, selectedRateId),
    [activeShipstationPreparedRates.rates, selectedRateId],
  );
  const activeShipstationSelectedRateDetail = activeShipstationSelectedRate
    ? activeShipstationPreparedRates.detailByRateId.get(activeShipstationSelectedRate.rateId)
    : undefined;
  const visibleShipstationInvalidRates = quote
    ? quote.invalidRates.filter((rate) => rate.responseIssue)
    : purchase.phase === 'refresh-rates' ? purchase.invalidRates ?? [] : [];
  const activeShipstationCanAdd = Boolean(activeShipstationOrder && !activeShipstationPurchaseUnknown &&
    canAddShipStationShipment(activeShipstationOrder));
  const activeShipstationAddressPatch = state.addressCorrection
    ? fulfillmentShipStationAddressPatch(state.addressCorrection, activeShipstationAddressTargetBaseline)
    : {};
  const activeShipstationAddressCorrectionValid = Boolean(
    state.addressCorrection && fulfillmentShipStationAddressCanRetry(state.addressCorrection, activeShipstationAddressTargetBaseline),
  );
  const activeShipstationCanGetRates = Boolean(
    activeShipstationOrder?.shipstationShipmentId && !activeShipstationHasLabel &&
      (!hasLabelError || activeShipstationErrorCheck?.canRetry) &&
      !activeShipstationMultiPackage && !activeShipstationPurchaseUnknown && purchase.phase !== 'purchasing',
  );

  const handleCloseShipstationModal = () => {
    if (operationPendingRef.current) return;
    dispatch({ type: 'reset' });
    onClose();
  };

  const handleAddToShipStation = async () => {
    if (
      !activeShipstationOrder || !activeShipstationCanAdd || !canManage || operationPendingRef.current ||
      (Boolean(state.addressCorrection?.visibleFields.length) && !activeShipstationAddressCorrectionValid)
    ) return;
    const key = fulfillmentOrderKey(activeShipstationOrder);
    const addressPatch = state.addressCorrection && Object.keys(activeShipstationAddressPatch).length > 0
      ? activeShipstationAddressPatch
      : undefined;
    const draft = state.packageEdits[key] ?? defaultShipStationPackageDraft(activeShipstationOrder);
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
        activeShipstationOrder.deliveryId, activeShipstationOrder.dropId, parcel, addressPatch,
      );
      if (!isCurrent()) return;
      const now = Date.now();
      updateCurrentOrder(activeShipstationOrder, order => ({
        ...order,
        shipstationShipmentId: response.shipmentId,
        shipstationAddedAt: response.shipstationAddedAt ?? order.shipstationAddedAt ?? now,
        ...shipmentTrackingUpdate(order, activeShipstationOrder, response),
        ...(!response.alreadyAdded ? { shipstationPackage: parcel, shipstationPackageCount: 1 } : {}),
      }), {
        type: 'add-completed', key,
        warning: response.alreadyAdded
          ? `This order was already in ShipStation, so these measurements${addressPatch ? ' and address corrections' : ''} were not applied.`
          : null,
      });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      const correction = fulfillmentShipStationAddressCorrectionDetails(err);
      const correctionBaseline = addressPatch?.country_code
        ? fulfillmentShipStationAddressDraft({ ...activeShipstationOrder.address, countryCode: addressPatch.country_code })
        : activeShipstationAddressBaseline;
      dispatch({
        type: 'add-failed',
        message: err instanceof Error ? err.message : 'Failed to add the order to ShipStation',
        correction: correction
          ? fulfillmentShipStationAddressCorrectionFailure(
              state.addressCorrection, correctionBaseline, correction.fields, addressPatch ?? {},
              normalizeCountryCode(activeShipstationOrder.address.countryCode) || activeShipstationOrder.address.country,
            )
          : fulfillmentShipStationAddressOtherFailure(state.addressCorrection, addressPatch ?? {}),
      });
    } finally {
      finishOperation(isCurrent);
    }
  };

  const handleGetShipstationRates = async () => {
    if (!activeShipstationOrder || !canManage || !activeShipstationCanGetRates || operationPendingRef.current) return;
    const key = fulfillmentOrderKey(activeShipstationOrder);
    const packageDraft = state.packageEdits[key];
    const draftPackage = packageDraft ? parseShipStationPackageDraft(packageDraft) : undefined;
    const canonicalPackage = activeShipstationOrder.shipstationPackage;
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
        activeShipstationOrder.deliveryId, activeShipstationOrder.dropId, parcel,
      );
      if (!isCurrent()) return;
      const packageCountUnknown = response.packageCount === 0 &&
        (response.purchaseUnknown || (response.label && response.label.status !== 'voided' && !response.canRetryLabel));
      applyLabelResponse(activeShipstationOrder, { type: 'rates-received', key, response }, {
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

  const handleReviewShipstationPurchase = () => {
    if (purchase.phase !== 'quoted' || !activeShipstationCanGetRates || !activeShipstationSelectedRate || !canOperate()) return;
    dispatch({ type: 'purchase-reviewed', requestId: globalThis.crypto.randomUUID() });
  };

  const handleConfirmShipstationPurchase = async () => {
    if (purchase.phase !== 'review' || !activeShipstationOrder || !activeShipstationCanGetRates || !activeShipstationSelectedRate) return;
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    const requestId = purchase.requestId ?? globalThis.crypto.randomUUID();
    dispatch({ type: 'purchase-started', requestId });
    try {
      const response = await api.purchaseFulfillmentShipStationLabel({
        dropId: activeShipstationOrder.dropId,
        deliveryId: activeShipstationOrder.deliveryId,
        rateId: activeShipstationSelectedRate.rateId,
        expectedTotal: activeShipstationSelectedRate.totalAmount,
        requestId,
        ...(activeShipstationErrorCheck?.canRetry ? { reviewedError: activeShipstationErrorCheck.identity } : {}),
      });
      if (!isCurrent()) return;
      applyLabelResponse(activeShipstationOrder, { type: 'purchase-completed', response });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      const message = err instanceof Error ? err.message : 'Failed to purchase the ShipStation label';
      const action = err instanceof ShipStationPurchaseError ? err.action : 'check-status';
      const event = { type: 'purchase-failed', message, action } as const;
      if (action === 'check-status') {
        updateCurrentOrder(activeShipstationOrder, order => ({ ...order, shipstationPurchaseUnknown: true }), event);
      } else dispatch(event);
    } finally {
      finishOperation(isCurrent);
    }
  };

  const handleConfirmShipstationVoid = async () => {
    if (!activeShipstationOrder || !completedLabel || currentLabel?.phase !== 'void-review') return;
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    const labelId = completedLabel.labelId;
    dispatch({ type: 'started', operation: 'voiding' });
    try {
      const response = await api.voidFulfillmentShipStationLabel({
        dropId: activeShipstationOrder.dropId, deliveryId: activeShipstationOrder.deliveryId, labelId,
      });
      if (!isCurrent()) return;
      if (response.label.labelId !== labelId) {
        throw new Error('ShipStation returned a different label. Check its status again.');
      }
      applyLabelResponse(activeShipstationOrder, { type: 'void-completed', response });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      dispatch({ type: 'failed', message: err instanceof Error ? err.message : 'Failed to void the ShipStation label' });
    } finally {
      finishOperation(isCurrent);
    }
  };

  const requestShipstationLabel = useCallback(async (action: 'check' | 'confirm' | 'download') => {
    if (!activeShipstationOrder?.shipstationShipmentId || !canManage) return;
    if (action === 'confirm' && (!labelConfirmation || !canConfirmLabel)) return;
    const isCurrent = beginOperation();
    if (!isCurrent) return;
    dispatch({ type: 'started', operation: 'label' });
    try {
      const { deliveryId, dropId } = activeShipstationOrder;
      const response = action === 'confirm' && labelConfirmation
        ? await api.getFulfillmentShipStationLabel(deliveryId, dropId, {
          ...labelConfirmation, labelId: labelConfirmation.labelId.trim(),
        })
        : await api.getFulfillmentShipStationLabel(deliveryId, dropId);
      if (!isCurrent()) return;
      const download = action === 'download' && !response.purchaseUnknown && response.label?.status === 'completed';
      applyLabelResponse(activeShipstationOrder, { type: 'label-received', response, download });
    } catch (err) {
      if (!isCurrent()) return;
      console.error(err);
      dispatch({ type: 'failed', message: err instanceof Error ? err.message : 'Failed to check the ShipStation label' });
    } finally {
      finishOperation(isCurrent);
    }
  }, [activeShipstationOrder, api, beginOperation, canManage, finishOperation, applyLabelResponse, labelConfirmation, canConfirmLabel]);

  const refreshShipstationLabel = useCallback((download: boolean) =>
    requestShipstationLabel(download ? 'download' : 'check'), [requestShipstationLabel]);

  useEffect(() => {
    if (!activeShipstationOrderKeyResolved || activeShipstationLabel?.status !== 'processing' || activeShipstationBusy) return;
    const interval = window.setInterval(() => { void refreshShipstationLabel(false); }, 2500);
    return () => window.clearInterval(interval);
  }, [activeShipstationBusy, activeShipstationLabel?.status, activeShipstationOrderKeyResolved, refreshShipstationLabel]);

  const editPackage = (field: keyof ShipStationPackageDraft, value: string) => {
    if (!activeShipstationOrder || operationPendingRef.current) return;
    dispatch({ type: 'package-edited', key: activeShipstationOrderKeyResolved, draft: activeShipstationPackageDraft, field, value });
  };
  const editAddress = (field: ShipStationEditableAddressField, value: string) => {
    if (operationPendingRef.current) return;
    dispatch({ type: 'address-edited', field, value });
  };
  const downloadLabel = () => {
    if (!completedLabel || !canOperate()) return;
    if (currentLabel?.downloadUrl) downloadShipStationLabel(currentLabel.downloadUrl);
    else void refreshShipstationLabel(true);
  };
  const reviewVoid = () => {
    if (!completedLabel || !canOperate()) return;
    const { shipmentId, labelId } = completedLabel;
    dispatch({ type: 'void-reviewed', shipmentId, labelId });
  };

  return {
    activeShipstationOrder,
    activeShipstationOrderKeyResolved,
    activeShipstationPackageDraft,
    activeShipstationLabel,
    activeShipstationErrorCheck,
    activeShipstationHasLabel,
    activeShipstationPackageKnown,
    activeShipstationMultiPackage,
    activeShipstationPurchaseUnknown,
    activeShipstationBusy,
    activeShipstationSelectedRate,
    activeShipstationPreparedRates,
    activeShipstationRateGroups,
    activeShipstationSelectedRateDetail,
    activeShipstationSelectedOtherRate: activeShipstationRateGroups.selectedOtherRate,
    visibleShipstationInvalidRates,
    activeShipstationCanAdd,
    activeShipstationAddressCorrectionValid,
    activeShipstationCanGetRates,
    shipstationSaving: state.operation === 'adding',
    shipstationRatesLoading: state.operation === 'rates',
    shipstationPurchasing: purchase.phase === 'purchasing',
    shipstationLabelLoading: state.operation === 'label',
    shipstationVoiding: state.operation === 'voiding',
    shipstationError: state.error,
    shipstationAddressCorrection: state.addressCorrection,
    shipstationRates: quote?.rates ?? [],
    shipstationRatesExpanded: quote?.expanded ?? false,
    shipstationSelectedRateId: selectedRateId,
    shipstationRatesRequested: purchase.phase === 'refresh-rates' || Boolean(quote),
    shipstationReviewingPurchase: Boolean(quote) && (purchase.phase === 'review' || purchase.phase === 'purchasing'),
    shipstationReviewingVoid: currentLabel?.phase === 'void-review',
    shipstationPurchaseRequestId: 'requestId' in purchase ? purchase.requestId : null,
    shipstationLabelDownloadUrl: currentLabel?.downloadUrl ?? null,
    shipstationPurchaseUnknown: purchase.phase === 'unknown',
    handleCloseShipstationModal,
    handleAddToShipStation,
    handleGetShipstationRates,
    handleSelectShipstationRate: (rateId: string) => dispatch({ type: 'rate-selected', rateId }),
    handleReviewShipstationPurchase,
    handleConfirmShipstationPurchase,
    handleConfirmShipstationVoid,
    labelConfirmation,
    canConfirmLabel,
    editConfirmationLabelId: (labelId: string) => dispatch({ type: 'confirmation-edited', labelId }),
    confirmExistingLabel: () => requestShipstationLabel('confirm'),
    refreshShipstationLabel,
    editPackage,
    toggleRatesExpanded: () => dispatch({ type: 'rates-toggled' }),
    editAddress,
    reviewVoid,
    cancelVoidReview: () => dispatch({ type: 'void-cancelled' }),
    cancelPurchaseReview: () => dispatch({ type: 'purchase-cancelled' }),
    downloadLabel,
  };
}
