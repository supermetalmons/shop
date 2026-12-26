import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import { JSDOM } from 'jsdom';
import { useCallback, useState } from 'react';
import type { ProfileApiClientDependencies } from '../src/api/transport.ts';
import { fulfillmentOrderKey } from '../src/fulfillment/orders.ts';
import { parseShipStationShipTo, validateShipStationShipTo } from '../shared/shipstationAddress.ts';
import type {
  FulfillmentOrder,
  FulfillmentShipStationRate,
  GetFulfillmentShipStationLabelResponse,
  GetFulfillmentShipStationRatesResponse,
} from '../src/types.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mons.shop/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'MutationObserver'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? dom.window : dom.window[key] });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });

const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useShipStationWorkflow } = await import('../src/fulfillment/useShipStationWorkflow.ts');
const { ProfileApiError, requestProfileApi } = await import('../src/api/transport.ts');
const { createFulfillmentApiClient } = await import('../src/api/fulfillment.ts');

type Options = Parameters<typeof useShipStationWorkflow>[0];
type Api = NonNullable<Parameters<typeof useShipStationWorkflow>[1]>;
type OrderUpdated = Options['onOrderUpdated'];

afterEach(() => {
  cleanup();
  mock.restoreAll();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function order(overrides: Partial<FulfillmentOrder> = {}): FulfillmentOrder {
  return {
    dropId: 'little_swag_boxes',
    deliveryId: 1,
    owner: 'owner-1',
    status: 'processed',
    address: { countryCode: 'US', full: 'Recipient\n1 Main Street\nPortland, OR 97201\nUnited States' },
    boxes: [{ boxId: 1, dudeIds: [1] }],
    looseDudes: [],
    relics: [],
    cardClaims: [],
    shipstationShipmentId: 'shipment-1',
    shipstationPackage: { length: 10, width: 8, height: 6, weight: 20 },
    shipstationPackageCount: 1,
    ...overrides,
  };
}

function label(status: NonNullable<FulfillmentOrder['shipstationLabel']>['status'] = 'completed') {
  return { labelId: 'label-1', shipmentId: 'shipment-1', status, trackingNumber: 'TRACK-1' };
}

function rate(): FulfillmentShipStationRate {
  const zero = { currency: 'usd', amount: 0 };
  return {
    rateId: 'rate-1',
    shipmentId: 'shipment-1',
    carrierId: 'carrier-1',
    carrierCode: 'stamps_com',
    carrierName: 'USPS',
    serviceCode: 'usps_ground_advantage',
    serviceName: 'USPS Ground Advantage',
    shippingAmount: { currency: 'usd', amount: 6.25 },
    insuranceAmount: zero,
    confirmationAmount: zero,
    otherAmount: zero,
    totalAmount: { currency: 'usd', amount: 6.25 },
    guaranteedService: false,
    warningMessages: [],
  };
}

function ratesResponse(overrides: Partial<GetFulfillmentShipStationRatesResponse> = {}): GetFulfillmentShipStationRatesResponse {
  return {
    deliveryId: 1,
    shipmentId: 'shipment-1',
    packageCount: 1,
    rates: [rate()],
    invalidRates: [],
    ...overrides,
  };
}

function labelResponse(overrides: Partial<GetFulfillmentShipStationLabelResponse> = {}): GetFulfillmentShipStationLabelResponse {
  return {
    deliveryId: 1,
    shipmentId: 'shipment-1',
    label: label(),
    labelDownloadUrl: 'https://labels.example/label-1.pdf',
    purchaseUnknown: false,
    ...overrides,
  };
}

function mount(initialOrders: FulfillmentOrder[] = [order()], overrides: Partial<Api> = {}) {
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected ShipStation API call'); };
  const api: Api = {
    addFulfillmentOrderToShipStation: unexpected,
    getFulfillmentShipStationRates: unexpected,
    purchaseFulfillmentShipStationLabel: unexpected,
    voidFulfillmentShipStationLabel: unexpected,
    getFulfillmentShipStationLabel: unexpected,
    ...overrides,
  };
  const updates: string[] = [];
  let scopeCurrent = true;
  const view = renderHook(({ canManage }: { canManage: boolean }) => {
    const [orders, setOrders] = useState(() => Object.fromEntries(initialOrders.map((item) => [fulfillmentOrderKey(item), item])));
    const [selectedKey, setSelectedKey] = useState<string | null>(fulfillmentOrderKey(initialOrders[0]));
    const onOrderUpdated = useCallback<OrderUpdated>((key, update) => {
      updates.push(key);
      setOrders((current) => ({ ...current, [key]: update(current[key]) }));
    }, []);
    const onClose = useCallback(() => setSelectedKey(null), []);
    const isCurrentScope = useCallback(() => scopeCurrent, []);
    const workflow = useShipStationWorkflow({
      order: selectedKey ? orders[selectedKey] : null,
      canManage,
      onOrderUpdated,
      onClose,
      isCurrentScope,
    }, api);
    return { workflow, orders, selectedKey, openOrder: setSelectedKey, onOrderUpdated };
  }, { initialProps: { canManage: true } });
  return { ...view, api, updates, invalidateScope: () => { scopeCurrent = false; } };
}

test('adding a shipment requires an unshipped order without a live label or pending purchase', async t => {
  const add = t.mock.fn(async () => ({ deliveryId: 1, shipmentId: 'new-shipment', alreadyAdded: false }));
  for (const state of [
    { shipstationLabel: label() }, { shipstationLabel: label('processing') }, { shipstationLabel: label('error') },
    { shipstationUnlinkedLabelError: true }, { shipstationPurchaseUnknown: true }, { fulfillmentStatus: 'Shipped' },
  ] as const) {
    const view = mount([order({ shipstationShipmentId: undefined, ...state })], { addFulfillmentOrderToShipStation: add });
    assert.equal(view.result.current.workflow.activeShipstationCanAdd, false);
    await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
    view.unmount();
  }
  assert.equal(add.mock.callCount(), 0);
  const view = mount([order({ shipstationShipmentId: undefined, shipstationLabel: label('voided') })]);
  assert.equal(view.result.current.workflow.activeShipstationCanAdd, true);
});

test('label confirmation cannot carry over to a different order, shipment, version or access level', async t => {
  const initial = order({ shipstationPurchaseUnknown: true });
  const key = fulfillmentOrderKey(initial);
  const getLabel = t.mock.fn<Api['getFulfillmentShipStationLabel']>(async () => ({
    deliveryId: 1, shipmentId: 'shipment-1', purchaseUnknown: true, canConfirmLabel: true,
    fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 2,
  }));
  for (const change of ['order', 'shipment', 'version', 'access']) {
    const other = { ...initial, deliveryId: 2, fulfillmentTrackingVersion: 2 };
    const view = mount([initial, other], { getFulfillmentShipStationLabel: getLabel });
    await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
    act(() => view.result.current.workflow.editConfirmationLabelId('se-123'));
    assert.equal(view.result.current.workflow.canConfirmLabel, true);
    if (change === 'order') act(() => view.result.current.openOrder(fulfillmentOrderKey(other)));
    else if (change === 'access') view.rerender({ canManage: false });
    else act(() => view.result.current.onOrderUpdated(key, current => ({
      ...current, ...(change === 'shipment' ? { shipstationShipmentId: 'other' } : { fulfillmentTrackingVersion: 3 }),
    })));
    assert.equal(view.result.current.workflow.labelConfirmation, undefined);
    await act(async () => { await view.result.current.workflow.confirmExistingLabel(); });
    view.unmount();
  }
  assert.equal(getLabel.mock.callCount(), 4);
});

test('package drafts remain isolated by order across closing and reopening, while quotes reset', async () => {
  const first = order();
  const second = order({ dropId: 'another-drop' });
  const view = mount([first, second], { getFulfillmentShipStationRates: async () => ratesResponse() });
  const firstKey = fulfillmentOrderKey(first);
  const secondKey = fulfillmentOrderKey(second);

  act(() => view.result.current.workflow.editPackage('length', '12'));
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.equal(view.result.current.workflow.shipstationRates.length, 1);
  act(() => view.result.current.workflow.handleCloseShipstationModal());
  assert.equal(view.result.current.selectedKey, null);

  act(() => view.result.current.openOrder(secondKey));
  assert.equal(view.result.current.workflow.activeShipstationPackageDraft.length, '10');
  act(() => view.result.current.workflow.editPackage('length', '7'));
  act(() => view.result.current.openOrder(firstKey));
  assert.equal(view.result.current.workflow.activeShipstationPackageDraft.length, '12');
  assert.deepEqual(view.result.current.workflow.shipstationRates, []);
  assert.equal(view.result.current.workflow.shipstationSelectedRateId, null);
  assert.equal(view.result.current.workflow.shipstationReviewingPurchase, false);
  act(() => view.result.current.openOrder(secondKey));
  assert.equal(view.result.current.workflow.activeShipstationPackageDraft.length, '7');
});

test('rate requests omit unchanged package values and apply the accepted server package', async (t) => {
  const acceptedPackage = { length: 12, width: 8, height: 6, weight: 20 };
  const getRates = t.mock.fn(async () => ratesResponse({ package: acceptedPackage }));
  const initial = order();
  const view = mount([initial], { getFulfillmentShipStationRates: getRates });
  act(() => view.result.current.workflow.editPackage('length', '10,0'));
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });

  assert.deepEqual(getRates.mock.calls[0].arguments, [1, initial.dropId, undefined]);
  assert.equal(view.result.current.workflow.activeShipstationPackageDraft.length, '12');
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationPackage, acceptedPackage);
  act(() => view.result.current.workflow.editPackage('weight', '25,5'));
  assert.deepEqual(view.result.current.workflow.shipstationRates, []);
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.deepEqual(getRates.mock.calls[1].arguments, [1, initial.dropId, { ...acceptedPackage, weight: 25.5 }]);
});

test('address corrections apply only to the shipment and prevent an unchanged failed retry', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const initial = order({ shipstationShipmentId: undefined, address: { countryCode: 'US', full: '***' } });
  const add = t.mock.fn<Api['addFulfillmentOrderToShipStation']>(async () => {
    throw new ProfileApiError({
      code: 'failed-precondition',
      message: 'Correct the destination country.',
      details: { kind: 'shipstation-address-correction', fields: ['country_code'] },
    });
  });
  const view = mount([initial], { addFulfillmentOrderToShipStation: add });
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, false);
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(add.mock.callCount(), 1);

  act(() => view.result.current.workflow.editAddress('country_code', 'ca'));
  assert.equal(view.result.current.workflow.shipstationAddressCorrection?.draft.country_code, 'CA');
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, true);
  add.mock.mockImplementation(async () => ({ deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false }));
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.deepEqual(add.mock.calls[1].arguments[3], { country_code: 'CA' });
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].address, initial.address);
  assert.equal(view.result.current.workflow.shipstationAddressCorrection, null);
});

test('a replacement shipment clears obsolete tracking before the new label arrives without a reload', async () => {
  const initial = order({ shipstationShipmentId: undefined, fulfillmentTrackingCode: 'OLD' });
  const view = mount([initial], {
    addFulfillmentOrderToShipStation: async () => ({
      deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false, fulfillmentTrackingCode: null,
    }),
    getFulfillmentShipStationRates: async () => ratesResponse(),
    purchaseFulfillmentShipStationLabel: async () => ({
      deliveryId: 1, shipmentId: 'shipment-1', alreadyPurchased: false,
      label: { ...label(), carrierCode: 'usps', trackingNumber: 'NEW' },
    }),
  });
  const current = () => view.result.current.orders[fulfillmentOrderKey(initial)];
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(current().fulfillmentTrackingCode, undefined);
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(current().fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
});

test('checking a hidden conflicting label clears or replaces its old tracking link without a reload', async () => {
  const initial = order({
    shipstationPurchaseUnknown: true,
    fulfillmentTrackingCode: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD',
  });
  for (const fulfillmentTrackingCode of [null, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK-1']) {
    const replacement = fulfillmentTrackingCode ? { ...label(), carrierCode: 'usps' } : undefined;
    const view = mount([initial], {
      getFulfillmentShipStationLabel: async () => ({
        deliveryId: 1, shipmentId: 'shipment-1', label: replacement, fulfillmentTrackingCode,
      }),
    });
    await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
    const updated = view.result.current.orders[fulfillmentOrderKey(initial)];
    assert.equal(updated.fulfillmentTrackingCode, fulfillmentTrackingCode ?? undefined);
    assert.equal(updated.shipstationLabel, replacement);
    assert.equal(updated.shipstationPurchaseUnknown, false);
    view.unmount();
  }
});

test('rates and purchases use the saved order tracking even when the label suggests a different value', async () => {
  const initial = order({ fulfillmentTrackingCode: 'OLD' });
  const view = mount([initial], {
    getFulfillmentShipStationRates: async () => ratesResponse({ fulfillmentTrackingCode: null }),
    purchaseFulfillmentShipStationLabel: async () => ({
      deliveryId: 1, shipmentId: 'shipment-1', label: label(), alreadyPurchased: false, fulfillmentTrackingCode: 'MANUAL',
    }),
  });
  const current = () => view.result.current.orders[fulfillmentOrderKey(initial)];
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.equal(current().fulfillmentTrackingCode, undefined);
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(current().fulfillmentTrackingCode, 'MANUAL');
});

test('ShipStation actions apply the newest tracking snapshot independently of the label', async () => {
  const initial = order({ shipstationShipmentId: undefined, fulfillmentTrackingCode: 'OLD', fulfillmentTrackingVersion: 1 });
  const shipment = { deliveryId: 1, shipmentId: 'shipment-1' };
  const cleared = { fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 2 };
  const manual = { fulfillmentTrackingCode: 'TRACK-1', fulfillmentTrackingVersion: 3 };
  const view = mount([initial], {
    addFulfillmentOrderToShipStation: async () => ({ ...shipment, alreadyAdded: false, ...cleared }),
    getFulfillmentShipStationRates: async () => ratesResponse({ fulfillmentTrackingCode: 'OLD', fulfillmentTrackingVersion: 1 }),
    purchaseFulfillmentShipStationLabel: async () => ({ ...shipment, alreadyPurchased: false, label: label(), ...manual }),
    getFulfillmentShipStationLabel: async () => labelResponse({ label: { ...label(), trackingNumber: 'TRACK-2' }, ...cleared }),
    voidFulfillmentShipStationLabel: async () => ({
      ...shipment, label: { ...label(), status: 'voided' }, ...manual, fulfillmentTrackingVersion: 4,
    }),
  });
  const current = () => view.result.current.orders[fulfillmentOrderKey(initial)];
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(current().fulfillmentTrackingCode, undefined);
  assert.equal(current().fulfillmentTrackingVersion, 2);
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.equal(current().fulfillmentTrackingCode, undefined);
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(current().fulfillmentTrackingVersion, 3);
  await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
  assert.equal(current().shipstationLabel?.trackingNumber, 'TRACK-2');
  assert.equal(current().fulfillmentTrackingCode, 'TRACK-1');
  act(() => view.result.current.workflow.reviewVoid());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationVoid(); });
  assert.equal(current().shipstationLabel?.status, 'voided');
  assert.equal(current().fulfillmentTrackingCode, 'TRACK-1');
  assert.equal(current().fulfillmentTrackingVersion, 4);
});

test('a label check preserves tracking edited or cleared while the request was pending', async () => {
  for (const fulfillmentTrackingCode of ['MANUAL', undefined]) {
    const initial = order({ fulfillmentTrackingCode: 'OLD' });
    const key = fulfillmentOrderKey(initial);
    const pending = deferred<GetFulfillmentShipStationLabelResponse>();
    const view = mount([initial], { getFulfillmentShipStationLabel: () => pending.promise });
    let request!: Promise<void>;
    act(() => { request = view.result.current.workflow.refreshShipstationLabel(false); });
    act(() => view.result.current.onOrderUpdated(key, current => ({ ...current, fulfillmentTrackingCode })));
    await act(async () => {
      pending.resolve(labelResponse({ fulfillmentTrackingCode: 'TRACK-1' }));
      await request;
    });
    assert.equal(view.result.current.orders[key].fulfillmentTrackingCode, fulfillmentTrackingCode);
    assert.deepEqual(view.result.current.orders[key].shipstationLabel, label());
    view.unmount();
  }
});

test('an already-added shipment does not claim package edits were applied', async () => {
  const initial = order({ shipstationShipmentId: undefined, shipstationPackage: undefined });
  const view = mount([initial], {
    addFulfillmentOrderToShipStation: async () => ({ deliveryId: 1, shipmentId: 'existing-shipment', alreadyAdded: true }),
  });
  act(() => view.result.current.workflow.editPackage('length', '12'));
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  const updated = view.result.current.orders[fulfillmentOrderKey(initial)];
  assert.equal(updated.shipstationShipmentId, 'existing-shipment');
  assert.equal(updated.shipstationPackage, undefined);
  assert.equal(view.result.current.workflow.activeShipstationPackageKnown, false);
  assert.match(view.result.current.workflow.shipstationError ?? '', /measurements.*were not applied/);
});

test('masked international orders use the saved country name for optional corrections', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const initial = order({
    shipstationShipmentId: undefined,
    address: { country: 'United Kingdom', full: '***' },
  });
  const add = t.mock.fn<Api['addFulfillmentOrderToShipStation']>(async () => {
    throw new ProfileApiError({
      code: 'failed-precondition',
      message: 'Correct the destination region.',
      details: { kind: 'shipstation-address-correction', fields: ['state_province'] },
    });
  });
  const view = mount([initial], { addFulfillmentOrderToShipStation: add });
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(view.result.current.workflow.shipstationAddressCorrection?.draft.country_code, 'GB');
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, true);
  add.mock.mockImplementation(async () => ({ deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false }));
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.deepEqual(add.mock.calls[1].arguments[3], { state_province: '' });
});

test('legacy international countries can be corrected while preserving the saved address', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const initial = order({
    dropId: 'little_swag_hoodies',
    shipstationShipmentId: undefined,
    shipstationPackage: undefined,
    address: {
      countryCode: 'INTL',
      full: 'Recipient\n1 Main Street\nBerlin, Berlin 10115\nOther (International)',
    },
  });
  const add = t.mock.fn<Api['addFulfillmentOrderToShipStation']>(async () => {
    throw new ProfileApiError({
      code: 'failed-precondition',
      message: 'Choose the destination country for this address',
      details: { kind: 'shipstation-address-correction', fields: ['country_code'] },
    });
  });
  const view = mount([initial], { addFulfillmentOrderToShipStation: add });
  assert.equal(view.result.current.workflow.activeShipstationPackageDraft.weight, '25');
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(view.result.current.workflow.shipstationAddressCorrection?.draft.address_line1, '1 Main Street');
  act(() => view.result.current.workflow.editAddress('country_code', 'de'));
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, true);
  add.mock.mockImplementation(async () => ({ deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false }));
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.deepEqual(add.mock.calls[1].arguments[3], { country_code: 'DE' });
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].address, initial.address);
});

test('international package defaults follow edited address text before stale country names', () => {
  const initial = order({
    dropId: 'little_swag_hoodies',
    shipstationShipmentId: undefined,
    shipstationPackage: undefined,
    address: { country: 'United States', full: 'Recipient\n1 Example Street\nBerlin, 10115\nDE' },
  });
  const view = mount([initial]);
  assert.equal(view.result.current.workflow.activeShipstationPackageDraft.weight, '25');
});

test('a provider rejection refreshes the correction draft after a country change', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const initial = order({
    shipstationShipmentId: undefined,
    address: {
      countryCode: 'INTL',
      full: 'Recipient\n1 Main Street\nHong Kong, Kowloon 00000\nOther (International)',
    },
  });
  let attempt = 0;
  const add = t.mock.fn<Api['addFulfillmentOrderToShipStation']>(async () => {
    attempt += 1;
    if (attempt <= 2) {
      throw new ProfileApiError({
        code: 'failed-precondition',
        message: 'Correct the destination address.',
        details: {
          kind: 'shipstation-address-correction',
          fields: [attempt === 1 ? 'country_code' : 'state_province'],
        },
      });
    }
    return { deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false };
  });
  const view = mount([initial], { addFulfillmentOrderToShipStation: add });
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  act(() => view.result.current.workflow.editAddress('country_code', 'HK'));
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.deepEqual(add.mock.calls[1].arguments[3], { country_code: 'HK' });
  assert.equal(view.result.current.workflow.shipstationAddressCorrection?.draft.state_province, 'Kowloon');
  assert.equal(view.result.current.workflow.shipstationAddressCorrection?.draft.postal_code, '00000');
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, false);
  act(() => view.result.current.workflow.editAddress('state_province', 'Kowloon'));
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, false);
  act(() => view.result.current.workflow.editAddress('state_province', 'Kowloon City'));
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, true);
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.deepEqual(add.mock.calls[2].arguments[3], { state_province: 'Kowloon City', country_code: 'HK' });
  assert.equal(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationShipmentId, 'shipment-1');
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].address, initial.address);
});

test('country reparsing does not restore an old city line as a street during a later retry', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const initial = order({
    shipstationShipmentId: undefined,
    address: {
      countryCode: 'INTL',
      full: 'Recipient\n1 Main Street\nToronto ON\nM5V 3A8\nOther (International)',
    },
  });
  let attempt = 0;
  const add = t.mock.fn<Api['addFulfillmentOrderToShipStation']>(async () => {
    attempt += 1;
    if (attempt <= 2) {
      throw new ProfileApiError({
        code: 'failed-precondition',
        message: 'Correct the destination address.',
        details: {
          kind: 'shipstation-address-correction',
          fields: attempt === 1 ? ['city_locality', 'state_province', 'country_code'] : [
            'name', 'address_line1', 'address_line2', 'address_line3',
            'city_locality', 'state_province', 'postal_code', 'country_code',
          ],
        },
      });
    }
    return { deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false };
  });
  const view = mount([initial], { addFulfillmentOrderToShipStation: add });
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(view.result.current.workflow.shipstationAddressCorrection?.draft.address_line2, 'Toronto ON');
  act(() => {
    view.result.current.workflow.editAddress('country_code', 'CA');
    view.result.current.workflow.editAddress('city_locality', 'Toronto');
    view.result.current.workflow.editAddress('state_province', 'ON');
  });
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  const draft = view.result.current.workflow.shipstationAddressCorrection?.draft;
  assert.equal(draft?.address_line2, '');
  assert.equal(draft?.city_locality, 'Toronto');
  assert.equal(draft?.postal_code, 'M5V 3A8');
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, false);
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(add.mock.callCount(), 2);
  act(() => view.result.current.workflow.editAddress('address_line1', '2 Main Street'));
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.deepEqual(add.mock.calls[2].arguments[3], { address_line1: '2 Main Street', country_code: 'CA' });
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].address, initial.address);
});

test('a country correction preserves the displayed empty street on a successful next request', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const initial = order({
    shipstationShipmentId: undefined,
    address: {
      countryCode: 'CA',
      full: 'Recipient\n1 Main Street\nToronto ON\nM5V 3A8\nCanada',
    },
  });
  let attempt = 0;
  const add = t.mock.fn<Api['addFulfillmentOrderToShipStation']>(async (...args) => {
    attempt += 1;
    if (attempt === 1) {
      throw new ProfileApiError({
        code: 'failed-precondition',
        message: 'Correct the destination address.',
        details: {
          kind: 'shipstation-address-correction',
          fields: ['name', 'address_line1', 'address_line2', 'address_line3',
            'city_locality', 'state_province', 'postal_code', 'country_code'],
        },
      });
    }
    const patch = args[3];
    const parsed = parseShipStationShipTo(initial.address.full, patch?.country_code ?? initial.address.countryCode);
    assert.ok(parsed.shipTo);
    const corrected = validateShipStationShipTo({ ...parsed.shipTo, ...patch });
    assert.equal(corrected.ok, true);
    assert.equal(corrected.shipTo?.address_line2, '');
    assert.equal(corrected.shipTo?.city_locality, 'Pittsburgh');
    assert.equal(corrected.shipTo?.state_province, 'PA');
    assert.equal(corrected.shipTo?.postal_code, '15222');
    return { deliveryId: 1, shipmentId: 'shipment-us', alreadyAdded: false };
  });
  const view = mount([initial], { addFulfillmentOrderToShipStation: add });
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(view.result.current.workflow.shipstationAddressCorrection?.draft.address_line2, '');
  act(() => {
    view.result.current.workflow.editAddress('country_code', 'US');
    view.result.current.workflow.editAddress('city_locality', 'Pittsburgh');
    view.result.current.workflow.editAddress('state_province', 'PA');
    view.result.current.workflow.editAddress('postal_code', '15222');
  });
  assert.equal(view.result.current.workflow.activeShipstationAddressCorrectionValid, true);
  await act(async () => { await view.result.current.workflow.handleAddToShipStation(); });
  assert.equal(add.mock.callCount(), 2);
  assert.equal(add.mock.calls[1].arguments[3]?.address_line2, '');
  assert.equal(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationShipmentId, 'shipment-us');
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].address, initial.address);
});

for (const invalidation of ['unmount', 'switch order', 'scope invalidated'] as const) {
  test(`a label response after ${invalidation} cannot update orders or open a PDF`, async (t) => {
    const pending = deferred<GetFulfillmentShipStationLabelResponse>();
    const first = order();
    const second = order({ deliveryId: 2, shipstationShipmentId: 'shipment-2' });
    const open = t.mock.method(dom.window, 'open', () => null);
    const view = mount([first, second], { getFulfillmentShipStationLabel: () => pending.promise });
    let request!: Promise<void>;
    act(() => { request = view.result.current.workflow.refreshShipstationLabel(true); });
    assert.equal(view.result.current.workflow.activeShipstationBusy, true);

    if (invalidation === 'unmount') view.unmount();
    else if (invalidation === 'switch order') act(() => view.result.current.openOrder(fulfillmentOrderKey(second)));
    else view.invalidateScope();

    await act(async () => { pending.resolve(labelResponse()); await request; });
    assert.deepEqual(view.updates, []);
    assert.equal(open.mock.callCount(), 0);
    if (invalidation === 'switch order') {
      assert.equal(view.result.current.workflow.activeShipstationBusy, false);
      assert.equal(view.result.current.workflow.shipstationLabelDownloadUrl, null);
    }
  });
}

test('a different shipment with the same delivery number cannot update an order or open its label', async t => {
  t.mock.method(console, 'error', () => undefined);
  const open = t.mock.method(dom.window, 'open', () => null);
  const shipmentId = 'shipment-2';
  const other = { shipmentId, label: { ...label(), shipmentId } };
  const view = mount([order()], {
    getFulfillmentShipStationLabel: async () => labelResponse(other),
    getFulfillmentShipStationRates: async () => ratesResponse({ ...other, rates: [] }),
  });
  await act(async () => { await view.result.current.workflow.refreshShipstationLabel(true); });
  assert.match(view.result.current.workflow.shipstationError ?? '', /different shipment/);
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.match(view.result.current.workflow.shipstationError ?? '', /different shipment/);
  assert.deepEqual(view.updates, []);
  assert.equal(view.result.current.workflow.shipstationLabelDownloadUrl, null);
  assert.equal(open.mock.callCount(), 0);
});

test('a purchase response for another shipment requires a status check before retrying', async t => {
  t.mock.method(console, 'error', () => undefined);
  const shipmentId = 'shipment-2';
  const purchase = t.mock.fn(async () => ({
    deliveryId: 1, shipmentId, alreadyPurchased: false, label: { ...label(), shipmentId },
    labelDownloadUrl: 'https://labels.example/other.pdf',
  }));
  const view = mount([order()], {
    getFulfillmentShipStationRates: async () => ratesResponse(),
    purchaseFulfillmentShipStationLabel: purchase,
  });
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(view.result.current.workflow.activeShipstationPurchaseUnknown, true);
  assert.equal(view.result.current.workflow.activeShipstationLabel, undefined);
  assert.equal(view.result.current.workflow.shipstationLabelDownloadUrl, null);
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(purchase.mock.callCount(), 1);
});

test('a failed rate request from the previous order cannot show an error in the next order', async () => {
  const pending = deferred<GetFulfillmentShipStationRatesResponse>();
  const first = order();
  const second = order({ deliveryId: 2 });
  const view = mount([first, second], { getFulfillmentShipStationRates: () => pending.promise });
  let request!: Promise<void>;
  act(() => { request = view.result.current.workflow.handleGetShipstationRates(); });
  act(() => view.result.current.openOrder(fulfillmentOrderKey(second)));
  await act(async () => { pending.reject(new Error('Old rate failure')); await request; });
  assert.equal(view.result.current.workflow.shipstationError, null);
  assert.equal(view.result.current.workflow.activeShipstationBusy, false);
  assert.deepEqual(view.result.current.workflow.shipstationRates, []);
});

function purchaseThroughTransport(dependencies: {
  fetch: ProfileApiClientDependencies['fetch'];
  getCredential?: ProfileApiClientDependencies['getCredential'];
  timeoutMs?: number;
}) {
  return createFulfillmentApiClient(({ path, timeoutMs }, body, capture, options) => requestProfileApi(path, body, {
    origin: () => 'https://api.mons.shop',
    getCredential: async () => ({ authSubject: 'staff' }),
    timeoutMs,
    ...dependencies,
  }, capture, options)).purchaseFulfillmentShipStationLabel;
}

for (const failure of [
  'truncated HTTP 200 response', 'truncated HTTP 409 response', 'truncated HTTP 429 response', 'lost connection', 'timeout',
  'legacy HTTP 429 response', 'gateway failure', 'contradictory authentication error', 'misleading gateway response',
  'charge missing confirmation', 'previous purchase awaiting confirmation',
] as const) {
  test(`a label purchase with a ${failure} requires a status check before retrying`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const requestIds: string[] = [];
    const purchase = purchaseThroughTransport({
      timeoutMs: 50,
      fetch: async (_url, init) => {
        requestIds.push(JSON.parse(String(init?.body)).requestId);
        if (failure === 'charge missing confirmation' || failure === 'previous purchase awaiting confirmation') {
          const message = failure === 'charge missing confirmation'
            ? 'ShipStation did not confirm the label purchase. Check purchase status or open ShipStation before retrying.'
            : 'Check purchase status and confirm the label before retrying.';
          return Response.json({ error: { code: 'aborted', message } }, { status: 409 });
        }
        if (failure === 'lost connection') throw new TypeError('Failed to fetch');
        if (failure === 'gateway failure') return new Response('Bad Gateway', { status: 502 });
        if (failure === 'legacy HTTP 429 response') return Response.json({ error: {
          code: 'resource-exhausted', message: 'ShipStation rate limit during label lookup (code: invalid_status)',
        } }, { status: 429 });
        if (failure === 'contradictory authentication error' || failure === 'misleading gateway response') {
          const authError = failure === 'contradictory authentication error';
          return Response.json({ error: {
            code: authError ? 'unauthenticated' : 'failed-precondition', message: 'Retry.',
            details: { kind: 'shipstation-label-purchase', action: 'review' },
          } }, { status: authError ? 409 : 502 });
        }
        if (failure === 'timeout') {
          const signal = init?.signal;
          assert.ok(signal);
          return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        }
        return new Response('{"deliveryId":1,"label":', {
          status: failure === 'truncated HTTP 409 response' ? 409 : failure === 'truncated HTTP 429 response' ? 429 : 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const view = mount([order()], {
      getFulfillmentShipStationRates: async () => ratesResponse(),
      purchaseFulfillmentShipStationLabel: purchase,
      getFulfillmentShipStationLabel: async () => labelResponse(),
    });
    await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
    act(() => view.result.current.workflow.handleReviewShipstationPurchase());
    const requestId = view.result.current.workflow.shipstationPurchaseRequestId;
    assert.ok(requestId);
    await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
    assert.equal(view.result.current.workflow.shipstationPurchaseRequestId, requestId);
    assert.equal(view.result.current.workflow.activeShipstationPurchaseUnknown, true);
    assert.equal(view.result.current.workflow.shipstationReviewingPurchase, false);
    assert.deepEqual(view.result.current.workflow.shipstationRates, []);
    await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
    assert.deepEqual(requestIds, [requestId]);
    await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
    assert.equal(view.result.current.workflow.activeShipstationPurchaseUnknown, false);
    assert.equal(view.result.current.workflow.activeShipstationLabel?.status, 'completed');
  });
}

for (const failure of ['credential failure', 'failed credential refresh', 'explicit decline', 'commerce maintenance'] as const) {
  test(`label purchase keeps the quote available for review after ${failure}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const fetch = t.mock.fn(async () => {
      if (failure === 'commerce maintenance') return Response.json({ error: 'commerce-maintenance' }, { status: 503 });
      if (failure === 'explicit decline') return Response.json({ error: {
        code: 'failed-precondition', message: 'Refresh rates or check purchase status.',
        details: { kind: 'shipstation-label-purchase', action: 'review' },
      } }, { status: 409 });
      return Response.json({ error: { code: 'unauthenticated', message: 'Sign in again.' } }, { status: 401 });
    });
    const purchase = purchaseThroughTransport({
      getCredential: async forceRefresh => {
        if (failure === 'credential failure' || forceRefresh) throw new TypeError('Failed to fetch');
        return { authSubject: 'staff' };
      },
      fetch,
    });
    const view = mount([order()], {
      getFulfillmentShipStationRates: async () => ratesResponse(),
      purchaseFulfillmentShipStationLabel: purchase,
    });
    await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
    act(() => view.result.current.workflow.handleReviewShipstationPurchase());
    await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
    assert.equal(fetch.mock.callCount(), failure === 'credential failure' ? 0 : 1);
    assert.equal(view.result.current.workflow.activeShipstationPurchaseUnknown, false);
    assert.equal(view.result.current.workflow.shipstationReviewingPurchase, true);
    assert.equal(view.result.current.workflow.shipstationPurchaseRequestId, null);
    assert.equal(view.result.current.workflow.shipstationSelectedRateId, 'rate-1');
  });
}

test('only explicit confirmation starts a new purchase attempt after a definite rejection', async t => {
  t.mock.method(console, 'error', () => undefined);
  const requests: string[] = [];
  const purchase = purchaseThroughTransport({
    fetch: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)).requestId);
      if (requests.length === 1) return Response.json({ error: {
        code: 'failed-precondition', message: 'Insufficient funds.',
        details: { kind: 'shipstation-label-purchase', action: 'review' },
      } }, { status: 409 });
      return Response.json({ deliveryId: 1, shipmentId: 'shipment-1', label: label(), alreadyPurchased: false });
    },
  });
  const view = mount([order()], {
    getFulfillmentShipStationRates: async () => ratesResponse(),
    purchaseFulfillmentShipStationLabel: purchase,
  });
  const workflow = () => view.result.current.workflow;
  await act(() => workflow().handleGetShipstationRates());
  await act(() => workflow().handleConfirmShipstationPurchase());
  assert.deepEqual(requests, []);
  act(() => workflow().handleReviewShipstationPurchase());
  const first = workflow().shipstationPurchaseRequestId;
  assert.ok(first);
  await act(() => workflow().handleConfirmShipstationPurchase());
  assert.deepEqual(requests, [first]);
  await act(() => workflow().handleConfirmShipstationPurchase());
  assert.equal(requests.length, 2);
  assert.ok(requests[1]);
  assert.notEqual(requests[1], first);
  assert.equal(workflow().shipstationPurchaseRequestId, null);
  assert.equal(workflow().activeShipstationLabel?.status, 'completed');
});

test('purchase uncertainty preserves its request identity and survives reopening until status resolves', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const getRates = t.mock.fn(async () => ratesResponse());
  const purchase = t.mock.fn(async () => { throw new Error('Unexpected purchase failure'); });
  const initial = order();
  const key = fulfillmentOrderKey(initial);
  const view = mount([initial], {
    getFulfillmentShipStationRates: getRates,
    purchaseFulfillmentShipStationLabel: purchase,
    getFulfillmentShipStationLabel: async () => labelResponse(),
  });
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  const requestId = view.result.current.workflow.shipstationPurchaseRequestId;
  assert.ok(requestId);
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });

  assert.deepEqual(purchase.mock.calls[0].arguments, [{
    dropId: initial.dropId,
    deliveryId: initial.deliveryId,
    rateId: rate().rateId,
    expectedTotal: rate().totalAmount,
    requestId,
  }]);
  assert.equal(view.result.current.workflow.shipstationPurchaseRequestId, requestId);
  assert.equal(view.result.current.orders[key].shipstationPurchaseUnknown, true);
  assert.equal(view.result.current.workflow.activeShipstationCanGetRates, false);
  act(() => view.result.current.workflow.handleCloseShipstationModal());
  act(() => view.result.current.openOrder(key));
  assert.equal(view.result.current.workflow.activeShipstationPurchaseUnknown, true);
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.equal(getRates.mock.callCount(), 1);

  await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
  assert.equal(view.result.current.workflow.activeShipstationPurchaseUnknown, false);
  assert.equal(view.result.current.orders[key].shipstationPurchaseUnknown, false);
  assert.equal(view.result.current.orders[key].shipstationLabel?.status, 'completed');
  assert.equal(view.result.current.orders[key].fulfillmentTrackingCode, 'TRACK-1');
});

test('a checked label error survives rate review but needs a new check after closing or a new purchase', async () => {
  const initial = order({ shipstationLabel: label('error') });
  const key = fulfillmentOrderKey(initial);
  const view = mount([initial], {
    getFulfillmentShipStationLabel: async () => labelResponse({ label: label('error'), canRetryLabel: true }),
    getFulfillmentShipStationRates: async () => ratesResponse({ label: label('error'), canRetryLabel: true }),
    purchaseFulfillmentShipStationLabel: async () => ({
      deliveryId: 1, shipmentId: 'shipment-1', alreadyPurchased: false, label: label('error'),
    }),
  });
  const checkAndReview = async () => {
    await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
    await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
    act(() => view.result.current.workflow.handleReviewShipstationPurchase());
    assert.equal(view.result.current.workflow.shipstationReviewingPurchase, true);
    assert.equal(view.result.current.workflow.activeShipstationErrorCheck?.canRetry, true);
    assert.equal(view.result.current.orders[key].shipstationLabel?.status, 'error');
  };
  await checkAndReview();
  act(() => view.result.current.workflow.handleCloseShipstationModal());
  assert.equal(view.result.current.orders[key].shipstationLabel?.status, 'error');
  act(() => view.result.current.openOrder(key));
  assert.equal(view.result.current.workflow.activeShipstationCanGetRates, false);
  await checkAndReview();
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(view.result.current.workflow.activeShipstationCanGetRates, false);
  assert.equal(view.result.current.workflow.activeShipstationErrorCheck, null);
});

test('rates accompanying a newly discovered or changed label error require a local status check', async t => {
  let failed = label('error');
  const purchase = t.mock.fn(async () => ({
    deliveryId: 1, shipmentId: 'shipment-1', alreadyPurchased: false, label: { ...label(), labelId: 'replacement' },
  }));
  const view = mount([order()], {
    getFulfillmentShipStationRates: async () => ratesResponse({ label: failed, canRetryLabel: true }),
    getFulfillmentShipStationLabel: async () => labelResponse({ label: failed, canRetryLabel: true }),
    purchaseFulfillmentShipStationLabel: purchase,
  });
  for (const labelId of ['first-error', 'second-error']) {
    failed = { ...failed, labelId };
    await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
    act(() => view.result.current.workflow.handleReviewShipstationPurchase());
    await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
    assert.equal(purchase.mock.callCount(), 0);
    assert.equal(view.result.current.workflow.activeShipstationCanGetRates, false);
    assert.equal(view.result.current.workflow.shipstationReviewingPurchase, false);
    assert.deepEqual(view.result.current.workflow.shipstationRates, []);
    await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
    assert.equal(view.result.current.workflow.activeShipstationCanGetRates, true);
  }
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(purchase.mock.callCount(), 1);
  assert.equal(view.result.current.workflow.activeShipstationLabel?.status, 'completed');
});

test('a failed rate refresh revokes a previous pending status check', async t => {
  t.mock.method(console, 'error', () => undefined);
  const view = mount([order({ shipstationLabel: label('error') })], {
    getFulfillmentShipStationLabel: async () => labelResponse({ label: label('error'), canRetryLabel: true }),
    getFulfillmentShipStationRates: async () => { throw new Error('The shipment is no longer pending.'); },
  });
  await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
  assert.equal(view.result.current.workflow.activeShipstationCanGetRates, true);
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.equal(view.result.current.workflow.activeShipstationErrorCheck, null);
  assert.equal(view.result.current.workflow.activeShipstationCanGetRates, false);
});

test('empty rate results report the missing quotes and a voided label replaces a checked error', async () => {
  const initial = order({ shipstationLabel: label('error') });
  const view = mount([initial], {
    getFulfillmentShipStationLabel: async () => labelResponse({ label: label('error'), canRetryLabel: true }),
    getFulfillmentShipStationRates: async () => ratesResponse({ label: label('error'), canRetryLabel: true, rates: [] }),
  });
  await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.match(view.result.current.workflow.shipstationError ?? '', /no valid rates/);
  view.api.getFulfillmentShipStationRates = async () => ratesResponse({ label: label('voided'), rates: [] });
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.equal(view.result.current.workflow.activeShipstationErrorCheck, null);
  assert.equal(view.result.current.workflow.activeShipstationLabel?.status, 'voided');
  assert.match(view.result.current.workflow.shipstationError ?? '', /no valid rates/);
  view.api.getFulfillmentShipStationRates = async () => ratesResponse({ label: label('voided') });
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  assert.equal(view.result.current.workflow.activeShipstationSelectedRate?.rateId, 'rate-1');
});

test('a label error returned at purchase stops further rate, purchase, and PDF actions', async t => {
  const initial = order();
  const getRates = t.mock.fn(async () => ratesResponse());
  const purchase = t.mock.fn(async () => ({
    deliveryId: 1, shipmentId: 'shipment-1', alreadyPurchased: false,
    label: label('error'), labelDownloadUrl: 'https://labels.example/error.pdf',
  }));
  const open = t.mock.method(dom.window, 'open', () => null);
  const view = mount([initial], {
    getFulfillmentShipStationRates: getRates,
    purchaseFulfillmentShipStationLabel: purchase,
    getFulfillmentShipStationLabel: async () => labelResponse({ label: label('error') }),
  });
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.equal(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationLabel?.status, 'error');
  assert.equal(view.result.current.workflow.shipstationReviewingPurchase, false);
  assert.equal(view.result.current.workflow.shipstationLabelDownloadUrl, null);
  assert.equal(view.result.current.workflow.activeShipstationCanGetRates, false);
  await act(async () => {
    await view.result.current.workflow.handleGetShipstationRates();
    await view.result.current.workflow.handleConfirmShipstationPurchase();
    await view.result.current.workflow.refreshShipstationLabel(true);
  });
  assert.equal(getRates.mock.callCount(), 1);
  assert.equal(purchase.mock.callCount(), 1);
  assert.equal(open.mock.callCount(), 0);
});

for (const [reason, details] of [
  ['explicit status check', { kind: 'shipstation-label-purchase', action: 'check-status' }],
  ['legacy conflict', undefined],
  ['unrecognized action', { kind: 'shipstation-label-purchase', action: 'retry' }],
  ['unrelated details', { kind: 'other', action: 'review' }],
  ['malformed details', { kind: 'shipstation-label-purchase', action: 'review', extra: true }],
] as const) {
  test(`purchase requires a status check and discards the quote after ${reason}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const purchase = t.mock.fn(purchaseThroughTransport({
      fetch: async () => Response.json({ error: {
        code: 'failed-precondition', message: 'Refresh rates.', details,
      } }, { status: 409 }),
    }));
    const view = mount([order({ shipstationLabel: label('error') })], {
      getFulfillmentShipStationRates: async () => ratesResponse({ label: label('error'), canRetryLabel: true }),
      purchaseFulfillmentShipStationLabel: purchase,
      getFulfillmentShipStationLabel: async () => labelResponse({ label: label('error'), canRetryLabel: true }),
    });
    await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
    await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
    act(() => view.result.current.workflow.handleReviewShipstationPurchase());
    const requestId = view.result.current.workflow.shipstationPurchaseRequestId;
    await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
    assert.equal(view.result.current.workflow.shipstationPurchaseRequestId, requestId);
    assert.equal(view.result.current.workflow.activeShipstationPurchaseUnknown, true);
    assert.equal(view.result.current.workflow.activeShipstationErrorCheck, null);
    assert.equal(view.result.current.workflow.shipstationReviewingPurchase, false);
    assert.deepEqual(view.result.current.workflow.shipstationRates, []);
    await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
    assert.equal(purchase.mock.callCount(), 1);
    await act(async () => { await view.result.current.workflow.refreshShipstationLabel(false); });
    assert.equal(view.result.current.workflow.activeShipstationCanGetRates, true);
    assert.equal(view.result.current.workflow.shipstationReviewingPurchase, false);
    assert.deepEqual(view.result.current.workflow.shipstationRates, []);
  });
}

test('a typed rate refresh discards the quote even when the message asks staff to check status', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const view = mount([order()], {
    getFulfillmentShipStationRates: async () => ratesResponse(),
    purchaseFulfillmentShipStationLabel: purchaseThroughTransport({
      fetch: async () => Response.json({ error: {
        code: 'failed-precondition', message: 'Check purchase status.',
        details: { kind: 'shipstation-label-purchase', action: 'refresh-rates' },
      } }, { status: 409 }),
    }),
  });
  await act(async () => { await view.result.current.workflow.handleGetShipstationRates(); });
  act(() => view.result.current.workflow.handleReviewShipstationPurchase());
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationPurchase(); });
  assert.deepEqual(view.result.current.workflow.shipstationRates, []);
  assert.equal(view.result.current.workflow.shipstationSelectedRateId, null);
  assert.equal(view.result.current.workflow.shipstationReviewingPurchase, false);
  assert.equal(view.result.current.workflow.shipstationPurchaseRequestId, null);
  assert.equal(view.result.current.workflow.shipstationRatesRequested, true);
  assert.equal(view.result.current.workflow.activeShipstationCanGetRates, true);
});

for (const [tracking, expected] of [
  ['TRACK-1', undefined],
  [' TRACK-1 ', undefined],
  ['MANUAL-TRACKING', 'MANUAL-TRACKING'],
] as const) {
  test(`voiding a label ${expected ? 'preserves' : 'clears'} tracking ${JSON.stringify(tracking)}`, async () => {
    const initial = order({ shipstationLabel: label(), fulfillmentTrackingCode: tracking });
    const view = mount([initial], {
      voidFulfillmentShipStationLabel: async () => ({
        deliveryId: initial.deliveryId,
        shipmentId: initial.shipstationShipmentId!,
        label: { ...label(), status: 'voided' },
      }),
    });
    act(() => view.result.current.workflow.reviewVoid());
    await act(async () => { await view.result.current.workflow.handleConfirmShipstationVoid(); });
    const updated = view.result.current.orders[fulfillmentOrderKey(initial)];
    assert.equal(updated.shipstationLabel?.status, 'voided');
    assert.equal(updated.fulfillmentTrackingCode, expected);
    assert.equal(view.result.current.workflow.shipstationReviewingVoid, false);
    assert.equal(view.result.current.workflow.shipstationLabelDownloadUrl, null);
    assert.equal(view.result.current.workflow.activeShipstationCanGetRates, true);
  });
}

test('a void response for a different label cannot replace the purchased label', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const initial = order({ shipstationLabel: label(), fulfillmentTrackingCode: 'TRACK-1' });
  const view = mount([initial], {
    voidFulfillmentShipStationLabel: async () => ({
      deliveryId: initial.deliveryId,
      shipmentId: initial.shipstationShipmentId!,
      label: { ...label(), labelId: 'another-label', status: 'voided' },
    }),
  });
  await act(async () => { await view.result.current.workflow.handleConfirmShipstationVoid(); });
  assert.deepEqual(view.updates, []);
  assert.equal(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationLabel?.status, 'completed');
  assert.match(view.result.current.workflow.shipstationError ?? '', /different label/);
  assert.equal(view.result.current.workflow.activeShipstationBusy, false);
});

test('processing labels poll while open and stop once completed or closed', async (t) => {
  const intervals = new Map<number, () => void>();
  let intervalId = 0;
  t.mock.method(dom.window, 'setInterval', (callback: () => void, delay: number) => {
    assert.equal(delay, 2500);
    intervals.set(++intervalId, callback);
    return intervalId;
  });
  t.mock.method(dom.window, 'clearInterval', (id: number) => { intervals.delete(id); });
  const getLabel = t.mock.fn(async () => labelResponse());
  const first = order({ shipstationLabel: label('processing') });
  const second = order({ deliveryId: 2, shipstationLabel: label('processing') });
  const view = mount([first, second], { getFulfillmentShipStationLabel: getLabel });
  assert.equal(intervals.size, 1);
  await act(async () => { intervals.values().next().value!(); });
  assert.equal(getLabel.mock.callCount(), 1);
  assert.equal(view.result.current.orders[fulfillmentOrderKey(first)].shipstationLabel?.status, 'completed');
  assert.equal(intervals.size, 0);

  act(() => view.result.current.openOrder(fulfillmentOrderKey(second)));
  assert.equal(intervals.size, 1);
  act(() => view.result.current.workflow.handleCloseShipstationModal());
  assert.equal(intervals.size, 0);
});
