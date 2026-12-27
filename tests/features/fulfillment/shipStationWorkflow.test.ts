import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import { JSDOM } from 'jsdom';
import { useCallback, useState } from 'react';
import type { ProfileApiClientDependencies } from '../../../src/api/transport.ts';
import { shipStationRate } from '../../helpers/shipStationRate.ts';
import { fulfillmentOrderKey } from '../../../src/fulfillment/orders.ts';
import { parseShipStationShipTo, validateShipStationShipTo } from '../../../shared/shipstationAddress.ts';
import type {
  FulfillmentOrder,
  GetFulfillmentShipStationLabelResponse,
  GetFulfillmentShipStationRatesResponse,
} from '../../../src/types.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mons.shop/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'MutationObserver'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? dom.window : dom.window[key] });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });

const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useShipStationWorkflow } = await import('../../../src/fulfillment/useShipStationWorkflow.ts');
const { ProfileApiError, requestProfileApi } = await import('../../../src/api/transport.ts');
const { createFulfillmentApiClient, ShipStationPurchaseError } = await import('../../../src/api/fulfillment.ts');

type Options = Parameters<typeof useShipStationWorkflow>[0];
type Api = NonNullable<Parameters<typeof useShipStationWorkflow>[1]>;
type OrderUpdated = Options['onOrderUpdated'];

afterEach(() => {
  cleanup();
  mock.restoreAll();
});

function run(command?: () => Promise<void>) {
  assert.ok(command, 'Expected an available ShipStation command');
  return act(command);
}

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

function ratesResponse(overrides: Partial<GetFulfillmentShipStationRatesResponse> = {}): GetFulfillmentShipStationRatesResponse {
  return {
    deliveryId: 1,
    shipmentId: 'shipment-1',
    packageCount: 1,
    rates: [shipStationRate()],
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
  const workflow = () => view.result.current.workflow;
  type Step = ReturnType<typeof workflow>['step'];
  function step<P extends Step['phase']>(phase: P) {
    const current = workflow().step;
    assert.equal(current.phase, phase);
    return current as Extract<Step, { phase: P }>;
  }
  const selected = () => {
    const { selectedKey, orders } = view.result.current;
    assert.ok(selectedKey);
    return orders[selectedKey];
  };
  return { ...view, api, updates, workflow, step, selected, invalidateScope: () => { scopeCurrent = false; } };
}

test('adding a shipment sends the displayed measurements without requiring an edit', async t => {
  for (const stored of [order().shipstationPackage, undefined]) {
    const initial = order({ shipstationShipmentId: undefined, shipstationPackage: stored });
    const add = t.mock.fn<Api['addFulfillmentOrderToShipStation']>(async () => ({
      deliveryId: initial.deliveryId, shipmentId: 'new-shipment', alreadyAdded: false,
    }));
    const view = mount([initial], { addFulfillmentOrderToShipStation: add });
    const { parcel } = view.step('add');
    const expected = stored ?? { length: 12, width: 9, height: 2, weight: 4 };
    assert.deepEqual(parcel.draft, Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, String(value)])));
    await run(view.step('add').add);
    assert.deepEqual(add.mock.calls[0].arguments[2], expected);
    assert.deepEqual(view.selected().shipstationPackage, expected);
    view.unmount();
  }
});

test('adding a shipment requires an unshipped order without a live label or pending purchase', async t => {
  const add = t.mock.fn(async () => ({ deliveryId: 1, shipmentId: 'new-shipment', alreadyAdded: false }));
  for (const state of [
    { shipstationLabel: label() }, { shipstationLabel: label('processing') }, { shipstationLabel: label('error') },
    { shipstationUnlinkedLabelError: true }, { shipstationPurchaseUnknown: true }, { fulfillmentStatus: 'Shipped' },
  ] as const) {
    const view = mount([order({ shipstationShipmentId: undefined, ...state })], { addFulfillmentOrderToShipStation: add });
    assert.equal('add' in view.workflow().step, false);
    view.unmount();
  }
  assert.equal(add.mock.callCount(), 0);
  const view = mount([order({ shipstationShipmentId: undefined, shipstationLabel: label('voided') })]);
  assert.ok(view.step('add').add);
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
    await run(view.step('unknown').check);
    act(() => view.step('unknown').confirmation!.edit!('se-123'));
    const confirm = view.step('unknown').confirmation?.confirm;
    assert.ok(confirm);
    if (change === 'order') act(() => view.result.current.openOrder(fulfillmentOrderKey(other)));
    else if (change === 'access') view.rerender({ canManage: false });
    else act(() => view.result.current.onOrderUpdated(key, current => ({
      ...current, ...(change === 'shipment' ? { shipstationShipmentId: 'other' } : { fulfillmentTrackingVersion: 3 }),
    })));
    const { step } = view.workflow();
    assert.ok(step.phase !== 'unknown' || !step.confirmation);
    await act(confirm);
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

  act(() => view.step('rates').parcel.edit!('length', '12'));
  await run(view.step('rates').getRates);
  assert.equal(view.step('quoted').rates.length, 1);
  act(view.workflow().close);
  assert.equal(view.result.current.selectedKey, null);

  act(() => view.result.current.openOrder(secondKey));
  assert.equal(view.step('rates').parcel.draft?.length, '10');
  act(() => view.step('rates').parcel.edit!('length', '7'));
  act(() => view.result.current.openOrder(firstKey));
  assert.equal(view.step('rates').parcel.draft?.length, '12');
  act(() => view.result.current.openOrder(secondKey));
  assert.equal(view.step('rates').parcel.draft?.length, '7');
});

test('rate requests omit unchanged package values and apply the accepted server package', async (t) => {
  const acceptedPackage = { length: 12, width: 8, height: 6, weight: 20 };
  const getRates = t.mock.fn(async () => ratesResponse({ package: acceptedPackage }));
  const initial = order();
  const view = mount([initial], { getFulfillmentShipStationRates: getRates });
  act(() => view.step('rates').parcel.edit!('length', '10,0'));
  await run(view.step('rates').getRates);

  assert.deepEqual(getRates.mock.calls[0].arguments, [1, initial.dropId, undefined]);
  assert.equal(view.step('quoted').parcel.draft?.length, '12');
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationPackage, acceptedPackage);
  act(() => view.step('quoted').parcel.edit!('weight', '25,5'));
  assert.equal(view.workflow().step.phase, 'rates');
  await run(view.step('rates').getRates);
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
  const prior = view.step('add').add!;
  await act(prior);
  assert.equal(view.step('add').add, undefined);
  await act(prior);
  assert.equal(add.mock.callCount(), 1);

  act(() => view.step('add').correction!.edit!('country_code', 'ca'));
  assert.equal(view.step('add').correction?.draft.country_code, 'CA');
  assert.ok(view.step('add').add);
  add.mock.mockImplementation(async () => ({ deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false }));
  await run(view.step('add').add);
  assert.deepEqual(add.mock.calls[1].arguments[3], { country_code: 'CA' });
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].address, initial.address);
  assert.equal(view.workflow().step.phase, 'rates');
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
  await run(view.step('add').add);
  assert.equal(current().fulfillmentTrackingCode, undefined);
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  await run(view.step('review').confirm);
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
    await run(view.step('unknown').check);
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
  await run(view.step('rates').getRates);
  assert.equal(current().fulfillmentTrackingCode, undefined);
  act(view.step('quoted').review);
  await run(view.step('review').confirm);
  assert.equal(current().fulfillmentTrackingCode, 'MANUAL');
});

test('ShipStation actions apply the newest tracking snapshot independently of the label', async t => {
  t.mock.method(dom.window, 'open', () => null);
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
  await run(view.step('add').add);
  assert.equal(current().fulfillmentTrackingCode, undefined);
  assert.equal(current().fulfillmentTrackingVersion, 2);
  await run(view.step('rates').getRates);
  assert.equal(current().fulfillmentTrackingCode, undefined);
  act(view.step('quoted').review);
  await run(view.step('review').confirm);
  assert.equal(current().fulfillmentTrackingVersion, 3);
  await run(view.step('label').download);
  assert.equal(current().shipstationLabel?.trackingNumber, 'TRACK-2');
  assert.equal(current().fulfillmentTrackingCode, 'TRACK-1');
  act(view.step('label').reviewVoid!);
  await run(view.step('void-review').confirm);
  assert.equal(current().shipstationLabel?.status, 'voided');
  assert.equal(current().fulfillmentTrackingCode, 'TRACK-1');
  assert.equal(current().fulfillmentTrackingVersion, 4);
});

test('a label check preserves tracking edited or cleared while the request was pending', async () => {
  for (const fulfillmentTrackingCode of ['MANUAL', undefined]) {
    const initial = order({ fulfillmentTrackingCode: 'OLD', shipstationPurchaseUnknown: true });
    const key = fulfillmentOrderKey(initial);
    const pending = deferred<GetFulfillmentShipStationLabelResponse>();
    const view = mount([initial], { getFulfillmentShipStationLabel: () => pending.promise });
    let request!: Promise<void>;
    act(() => { request = view.step('unknown').check!(); });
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
  act(() => view.step('add').parcel.edit!('length', '12'));
  await run(view.step('add').add);
  const updated = view.result.current.orders[fulfillmentOrderKey(initial)];
  assert.equal(updated.shipstationShipmentId, 'existing-shipment');
  assert.equal(updated.shipstationPackage, undefined);
  assert.equal(view.step('rates').parcel.draft, null);
  assert.match(view.workflow().error ?? '', /measurements.*were not applied/);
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
  await run(view.step('add').add);
  assert.equal(view.step('add').correction?.draft.country_code, 'GB');
  assert.ok(view.step('add').add);
  add.mock.mockImplementation(async () => ({ deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false }));
  await run(view.step('add').add);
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
  assert.equal(view.step('add').parcel.draft?.weight, '25');
  await run(view.step('add').add);
  assert.equal(view.step('add').correction?.draft.address_line1, '1 Main Street');
  act(() => view.step('add').correction!.edit!('country_code', 'de'));
  assert.ok(view.step('add').add);
  add.mock.mockImplementation(async () => ({ deliveryId: 1, shipmentId: 'shipment-1', alreadyAdded: false }));
  await run(view.step('add').add);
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
  assert.equal(view.step('add').parcel.draft?.weight, '25');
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
  await run(view.step('add').add);
  act(() => view.step('add').correction!.edit!('country_code', 'HK'));
  await run(view.step('add').add);
  assert.deepEqual(add.mock.calls[1].arguments[3], { country_code: 'HK' });
  assert.equal(view.step('add').correction?.draft.state_province, 'Kowloon');
  assert.equal(view.step('add').correction?.draft.postal_code, '00000');
  assert.equal(view.step('add').add, undefined);
  act(() => view.step('add').correction!.edit!('state_province', 'Kowloon'));
  assert.equal(view.step('add').add, undefined);
  act(() => view.step('add').correction!.edit!('state_province', 'Kowloon City'));
  assert.ok(view.step('add').add);
  await run(view.step('add').add);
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
  await run(view.step('add').add);
  assert.equal(view.step('add').correction?.draft.address_line2, 'Toronto ON');
  act(() => {
    view.step('add').correction!.edit!('country_code', 'CA');
    view.step('add').correction!.edit!('city_locality', 'Toronto');
    view.step('add').correction!.edit!('state_province', 'ON');
  });
  await run(view.step('add').add);
  const draft = view.step('add').correction?.draft;
  assert.equal(draft?.address_line2, '');
  assert.equal(draft?.city_locality, 'Toronto');
  assert.equal(draft?.postal_code, 'M5V 3A8');
  assert.equal(view.step('add').add, undefined);
  assert.equal(add.mock.callCount(), 2);
  act(() => view.step('add').correction!.edit!('address_line1', '2 Main Street'));
  await run(view.step('add').add);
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
  await run(view.step('add').add);
  assert.equal(view.step('add').correction?.draft.address_line2, '');
  act(() => {
    view.step('add').correction!.edit!('country_code', 'US');
    view.step('add').correction!.edit!('city_locality', 'Pittsburgh');
    view.step('add').correction!.edit!('state_province', 'PA');
    view.step('add').correction!.edit!('postal_code', '15222');
  });
  assert.ok(view.step('add').add);
  await run(view.step('add').add);
  assert.equal(add.mock.callCount(), 2);
  assert.equal(add.mock.calls[1].arguments[3]?.address_line2, '');
  assert.equal(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationShipmentId, 'shipment-us');
  assert.deepEqual(view.result.current.orders[fulfillmentOrderKey(initial)].address, initial.address);
});

for (const invalidation of ['unmount', 'switch order', 'scope invalidated'] as const) {
  test(`a label response after ${invalidation} cannot update orders or open a PDF`, async (t) => {
    const pending = deferred<GetFulfillmentShipStationLabelResponse>();
    const first = order({ shipstationLabel: label() });
    const second = order({ deliveryId: 2, shipstationShipmentId: 'shipment-2' });
    const open = t.mock.method(dom.window, 'open', () => null);
    const view = mount([first, second], { getFulfillmentShipStationLabel: () => pending.promise });
    let request!: Promise<void>;
    act(() => { request = view.step('label').download!(); });
    assert.equal(view.workflow().busy, true);

    if (invalidation === 'unmount') view.unmount();
    else if (invalidation === 'switch order') act(() => view.result.current.openOrder(fulfillmentOrderKey(second)));
    else view.invalidateScope();

    await act(async () => { pending.resolve(labelResponse()); await request; });
    assert.deepEqual(view.updates, []);
    assert.equal(open.mock.callCount(), 0);
    if (invalidation === 'switch order') {
      assert.equal(view.workflow().busy, false);
      assert.equal(view.workflow().step.phase, 'rates');
    }
  });
}

test('a different shipment with the same delivery number cannot update an order or open its label', async t => {
  t.mock.method(console, 'error', () => undefined);
  const open = t.mock.method(dom.window, 'open', () => null);
  const shipmentId = 'shipment-2';
  const other = { shipmentId, label: { ...label(), shipmentId } };
  const second = order({ dropId: 'another-drop' });
  const view = mount([order({ shipstationLabel: label() }), second], {
    getFulfillmentShipStationLabel: async () => labelResponse(other),
    getFulfillmentShipStationRates: async () => ratesResponse({ ...other, rates: [] }),
  });
  await run(view.step('label').download);
  assert.match(view.workflow().error ?? '', /different shipment/);
  act(() => view.result.current.openOrder(fulfillmentOrderKey(second)));
  await run(view.step('rates').getRates);
  assert.match(view.workflow().error ?? '', /different shipment/);
  assert.deepEqual(view.updates, []);
  assert.equal(view.workflow().step.phase, 'rates');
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
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  const confirm = view.step('review').confirm;
  await act(confirm);
  assert.equal(view.workflow().step.phase, 'unknown');
  assert.equal(view.selected().shipstationLabel, undefined);
  assert.equal('download' in view.workflow().step, false);
  await act(confirm);
  assert.equal(purchase.mock.callCount(), 1);
});

test('a failed rate request from the previous order cannot show an error in the next order', async () => {
  const pending = deferred<GetFulfillmentShipStationRatesResponse>();
  const first = order();
  const second = order({ deliveryId: 2 });
  const view = mount([first, second], { getFulfillmentShipStationRates: () => pending.promise });
  let request!: Promise<void>;
  act(() => { request = view.step('rates').getRates!(); });
  act(() => view.result.current.openOrder(fulfillmentOrderKey(second)));
  await act(async () => { pending.reject(new Error('Old rate failure')); await request; });
  assert.equal(view.workflow().error, null);
  assert.equal(view.workflow().busy, false);
  assert.equal(view.workflow().step.phase, 'rates');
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
    await run(view.step('rates').getRates);
    act(view.step('quoted').review);
    const requestId = view.step('review').requestId;
    assert.ok(requestId);
    const confirm = view.step('review').confirm;
    await act(confirm);
    assert.equal(view.step('unknown').requestId, requestId);
    assert.equal('confirm' in view.workflow().step, false);
    assert.equal('getRates' in view.workflow().step, false);
    await act(confirm);
    assert.deepEqual(requestIds, [requestId]);
    await run(view.step('unknown').check);
    assert.equal(view.workflow().step.phase, 'label');
    assert.equal(view.selected().shipstationLabel?.status, 'completed');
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
    await run(view.step('rates').getRates);
    act(view.step('quoted').review);
    await run(view.step('review').confirm);
    assert.equal(fetch.mock.callCount(), failure === 'credential failure' ? 0 : 1);
    assert.equal(view.step('review').requestId, null);
    assert.equal(view.step('review').quote.selected.rateId, 'rate-1');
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
  await run(view.step('rates').getRates);
  assert.equal('confirm' in view.step('quoted'), false);
  assert.deepEqual(requests, []);
  act(view.step('quoted').review);
  const first = view.step('review').requestId;
  assert.ok(first);
  await run(view.step('review').confirm);
  assert.deepEqual(requests, [first]);
  await run(view.step('review').confirm);
  assert.equal(requests.length, 2);
  assert.ok(requests[1]);
  assert.notEqual(requests[1], first);
  assert.equal(view.workflow().step.phase, 'label');
  assert.equal(view.selected().shipstationLabel?.status, 'completed');
});

test('review locks the selected quote and duplicate confirmations cannot dispatch a second charge', async t => {
  const selected = shipStationRate('rate-2', { totalAmount: { currency: 'usd', amount: 12 } });
  const pending = deferred<Awaited<ReturnType<Api['purchaseFulfillmentShipStationLabel']>>>();
  const purchase = t.mock.fn<Api['purchaseFulfillmentShipStationLabel']>(() => pending.promise);
  const view = mount([order()], {
    getFulfillmentShipStationRates: async () => ratesResponse({ rates: [shipStationRate(), selected] }),
    purchaseFulfillmentShipStationLabel: purchase,
  });
  await run(view.step('rates').getRates);
  act(() => view.step('quoted').select(selected.rateId));
  const quote = view.step('quoted');
  act(quote.review);
  const requestId = view.step('review').requestId;
  assert.ok(requestId);
  act(() => {
    quote.select(shipStationRate().rateId);
    quote.review();
  });
  assert.equal(view.step('review').quote.selected, selected);
  assert.equal('select' in view.workflow().step, false);
  let request!: Promise<void>;
  act(() => {
    request = view.step('review').confirm();
    void view.step('review').confirm();
    view.step('review').back();
  });
  assert.equal(view.workflow().step.phase, 'purchasing');
  assert.equal(view.workflow().busy, true);
  assert.deepEqual(purchase.mock.calls.map(call => call.arguments[0]), [{
    dropId: order().dropId, deliveryId: 1, requestId, rateId: selected.rateId, expectedTotal: selected.totalAmount,
  }]);
  await act(async () => {
    pending.resolve({ deliveryId: 1, shipmentId: 'shipment-1', label: label(), alreadyPurchased: false });
    await request;
  });
  assert.equal(view.workflow().busy, false);
  assert.equal(view.workflow().step.phase, 'label');
});

function correctPackage(current: FulfillmentOrder) {
  return { ...current, shipstationPackage: { ...current.shipstationPackage!, weight: 25 } };
}

for (const change of ['replacement shipment', 'corrected package'] as const) {
  test(`a reviewed quote cannot be used on a ${change} for the same order`, async t => {
    const initial = order();
    const purchase = t.mock.fn<Api['purchaseFulfillmentShipStationLabel']>(async () => { throw new Error('Unexpected purchase'); });
    const view = mount([initial], {
      getFulfillmentShipStationRates: async () => ratesResponse(),
      purchaseFulfillmentShipStationLabel: purchase,
    });
    await run(view.step('rates').getRates);
    act(view.step('quoted').review);
    const confirmPrevious = view.step('review').confirm;
    act(() => view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current =>
      change === 'corrected package' ? correctPackage(current) : { ...current, shipstationShipmentId: 'shipment-2' }));
    assert.equal(view.workflow().step.phase, 'rates');
    await act(confirmPrevious);
    assert.equal('confirm' in view.workflow().step, false);
    assert.equal(purchase.mock.callCount(), 0);
  });
}

for (const outcome of ['lost', 'paid', 'declined'] as const) {
  for (const timing of ['while pending', 'batched before the response', 'batched after the response'] as const) {
    test(`a package correction ${timing} preserves a ${outcome} purchase outcome`, async t => {
      t.mock.method(console, 'error', () => undefined);
      const initial = order({ fulfillmentTrackingVersion: 1 });
      const pending = deferred<Awaited<ReturnType<Api['purchaseFulfillmentShipStationLabel']>>>();
      const getRates = t.mock.fn(async () => ratesResponse());
      const purchase = t.mock.fn(() => pending.promise);
      const tracking = { fulfillmentTrackingCode: 'TRACK-1', fulfillmentTrackingVersion: 4 };
      const paid = {
        ...tracking, deliveryId: 1, shipmentId: 'shipment-1', label: label(), alreadyPurchased: false,
        labelDownloadUrl: 'https://labels.example/label-1.pdf',
      };
      const view = mount([initial], {
        getFulfillmentShipStationRates: getRates,
        purchaseFulfillmentShipStationLabel: purchase,
        getFulfillmentShipStationLabel: async () => labelResponse(tracking),
      });
      const correct = () => view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), correctPackage);
      await run(view.step('rates').getRates);
      act(view.step('quoted').review);
      const requestId = view.step('review').requestId;
      assert.ok(requestId);
      let request!: Promise<void>;
      act(() => { request = view.step('review').confirm(); });
      assert.equal(purchase.mock.callCount(), 1);
      if (timing === 'while pending') {
        act(correct);
        assert.equal(view.step('purchasing').quote, null);
        assert.equal(view.step('purchasing').requestId, requestId);
        assert.equal('getRates' in view.workflow().step, false);
        assert.equal('confirm' in view.workflow().step, false);
      }
      await act(async () => {
        if (timing === 'batched before the response') correct();
        if (outcome === 'lost') pending.reject(new Error('Lost purchase response'));
        else if (outcome === 'declined') pending.reject(new ShipStationPurchaseError('review', new Error('Insufficient funds')));
        else pending.resolve(paid);
        await request;
        if (timing === 'batched after the response') correct();
      });
      assert.equal(view.workflow().busy, false);
      assert.equal(view.selected().shipstationPackage?.weight, 25);
      assert.equal('rates' in view.workflow().step, false);
      if (outcome === 'declined') {
        assert.equal(view.workflow().error, 'Insufficient funds');
        assert.equal(view.step('rates').refresh, true);
        assert.equal('confirm' in view.workflow().step, false);
        assert.equal(purchase.mock.callCount(), 1);
        return;
      }
      assert.equal('getRates' in view.workflow().step, false);
      assert.equal('confirm' in view.workflow().step, false);
      assert.equal(getRates.mock.callCount(), 1);
      assert.equal(purchase.mock.callCount(), 1);
      if (outcome === 'lost') {
        assert.equal(view.selected().shipstationPurchaseUnknown, true);
        assert.equal(view.step('unknown').requestId, requestId);
        await run(view.step('unknown').check);
      }
      assert.equal(view.workflow().step.phase, 'label');
      assert.deepEqual(view.selected().shipstationLabel, label());
      assert.equal(view.selected().fulfillmentTrackingCode, tracking.fulfillmentTrackingCode);
      assert.equal(view.selected().fulfillmentTrackingVersion, tracking.fulfillmentTrackingVersion);
      const open = t.mock.method(dom.window, 'open', () => null);
      await run(view.step('label').download);
      assert.equal(open.mock.calls[0].arguments[0], paid.labelDownloadUrl);
    });
  }
}

test('a late purchase result cannot update a replacement shipment or release its pending status check', async () => {
  const initial = order();
  const pending = deferred<Awaited<ReturnType<Api['purchaseFulfillmentShipStationLabel']>>>();
  const check = deferred<GetFulfillmentShipStationLabelResponse>();
  const view = mount([initial], {
    getFulfillmentShipStationRates: async () => ratesResponse(),
    purchaseFulfillmentShipStationLabel: () => pending.promise,
    getFulfillmentShipStationLabel: () => check.promise,
  });
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  let request!: Promise<void>;
  act(() => { request = view.step('review').confirm(); });
  act(() => view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current => ({
    ...current, shipstationShipmentId: 'shipment-2', shipstationPurchaseUnknown: true,
  })));
  let status!: Promise<void>;
  act(() => { status = view.step('unknown').check!(); });
  await act(async () => {
    pending.resolve({ deliveryId: 1, shipmentId: 'shipment-1', label: label(), alreadyPurchased: false });
    await request;
  });
  assert.equal(view.step('unknown').check, undefined);
  assert.equal(view.selected().shipstationLabel, undefined);
  await act(async () => {
    check.resolve({ deliveryId: 1, shipmentId: 'shipment-2' });
    await status;
  });
  assert.equal(view.workflow().busy, false);
});

for (const action of ['rates', 'purchase', 'purchase failure', 'download', 'void'] as const) {
  for (const timing of ['before the response', 'in the same render'] as const) {
    test(`a replacement label wins over late ${action} when updated ${timing}`, async t => {
      t.mock.method(console, 'error', () => undefined);
      const open = t.mock.method(dom.window, 'open', () => null);
      const initial = order({
        shipstationLabel: action === 'download' || action === 'void' ? label() : undefined,
        fulfillmentTrackingVersion: 1,
      });
      const pending = deferred<void>();
      const check = deferred<GetFulfillmentShipStationLabelResponse>();
      const stale = { fulfillmentTrackingVersion: 2, fulfillmentTrackingCode: 'TRACK-1' };
      const lookup = t.mock.fn(() => check.promise);
      if (action === 'download') lookup.mock.mockImplementationOnce(async () => {
        await pending.promise;
        return labelResponse(stale);
      });
      const view = mount([initial], {
        getFulfillmentShipStationRates: async () => {
          if (action !== 'rates') return ratesResponse();
          await pending.promise;
          return ratesResponse(stale);
        },
        purchaseFulfillmentShipStationLabel: async () => {
          await pending.promise;
          if (action === 'purchase failure') throw new Error('Lost purchase response');
          return {
            ...stale, deliveryId: 1, shipmentId: 'shipment-1', alreadyPurchased: false, label: label(),
            labelDownloadUrl: 'https://labels.example/label-1.pdf',
          };
        },
        getFulfillmentShipStationLabel: lookup,
        voidFulfillmentShipStationLabel: async () => {
          await pending.promise;
          return { ...stale, deliveryId: 1, shipmentId: 'shipment-1', label: { ...label(), status: 'voided' } };
        },
      });
      if (action === 'purchase' || action === 'purchase failure') {
        await run(view.step('rates').getRates);
        act(view.step('quoted').review);
      }
      if (action === 'void') act(view.step('label').reviewVoid!);
      let request!: Promise<void>;
      act(() => {
        switch (action) {
          case 'rates': request = view.step('rates').getRates!(); break;
          case 'download': request = view.step('label').download!(); break;
          case 'void': request = view.step('void-review').confirm!(); break;
          default: request = view.step('review').confirm();
        }
      });
      assert.equal(view.workflow().busy, true);
      const replacement = { ...label(), labelId: 'replacement', trackingNumber: 'NEW' };
      const replace = () => view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current => ({
        ...current, shipstationLabel: replacement, fulfillmentTrackingCode: 'NEW', fulfillmentTrackingVersion: 3,
      }));
      let status: Promise<void> | undefined;
      if (timing === 'before the response') {
        act(replace);
        act(() => { status = view.step('label').download!(); });
      }
      await act(async () => {
        if (timing === 'in the same render') replace();
        pending.resolve();
        await request;
      });
      assert.equal(open.mock.callCount(), 0);
      assert.equal(view.selected().shipstationLabel, replacement);
      assert.equal(view.selected().fulfillmentTrackingCode, 'NEW');
      assert.equal(view.workflow().step.phase, 'label');
      assert.equal(view.workflow().error, null);
      if (status) {
        assert.equal(view.step('label').download, undefined);
        const pdf = 'https://labels.example/replacement.pdf';
        await act(async () => {
          check.resolve(labelResponse({ label: replacement, labelDownloadUrl: pdf }));
          await status;
        });
        assert.deepEqual(open.mock.calls.map(call => call.arguments[0]), [pdf]);
      }
      assert.equal(view.workflow().busy, false);
    });
  }
}

for (const match of ['matches', 'differs from'] as const) {
  test(`a batched voided label update preserves the draft and rejects a late quote whose label ${match} the update`, async t => {
    const initial = order({ fulfillmentTrackingVersion: 1 });
    const parcel = { ...initial.shipstationPackage!, weight: 25 };
    const replacement = { ...label('voided'), labelId: 'replacement' };
    const pending = deferred<GetFulfillmentShipStationRatesResponse>();
    const fresh = shipStationRate('fresh');
    const getRates = t.mock.fn<Api['getFulfillmentShipStationRates']>(async () =>
      ratesResponse({ label: replacement, package: parcel, rates: [fresh] }));
    getRates.mock.mockImplementationOnce(() => pending.promise);
    const purchase = t.mock.fn<Api['purchaseFulfillmentShipStationLabel']>(async () => ({
      deliveryId: 1, shipmentId: 'shipment-1', label: { ...label(), labelId: 'fresh-label' }, alreadyPurchased: false,
    }));
    const view = mount([initial], {
      getFulfillmentShipStationRates: getRates,
      purchaseFulfillmentShipStationLabel: purchase,
    });
    act(() => view.step('rates').parcel.edit!('weight', '25'));
    let request!: Promise<void>;
    act(() => { request = view.step('rates').getRates!(); });
    await act(async () => {
      view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current => ({
        ...current, shipstationLabel: replacement, fulfillmentTrackingVersion: 3,
      }));
      pending.resolve(ratesResponse({
        label: match === 'matches' ? { ...replacement } : label('voided'),
        package: parcel, fulfillmentTrackingVersion: 2,
      }));
      await request;
    });
    assert.equal(view.selected().shipstationLabel, replacement);
    assert.equal(view.workflow().busy, false);
    assert.equal(view.selected().shipstationPackage?.weight, 20);
    assert.equal(view.step('rates').parcel.draft?.weight, '25');
    assert.equal('review' in view.step('rates'), false);
    assert.equal('confirm' in view.workflow().step, false);
    assert.equal(purchase.mock.callCount(), 0);

    await run(view.step('rates').getRates);
    assert.deepEqual(getRates.mock.calls.map(call => call.arguments[2]), [parcel, parcel]);
    assert.equal(view.selected().shipstationPackage?.weight, 25);
    act(view.step('quoted').review);
    await run(view.step('review').confirm);
    assert.deepEqual(purchase.mock.calls.map(call => call.arguments[0].rateId), [fresh.rateId]);
  });
}

for (const timing of ['before the response', 'in the same render'] as const) {
  test(`late rates cannot clear a purchase marked unknown ${timing}`, async t => {
    const initial = order({ fulfillmentTrackingVersion: 1 });
    const pending = deferred<GetFulfillmentShipStationRatesResponse>();
    const getRates = t.mock.fn(() => pending.promise);
    const view = mount([initial], {
      getFulfillmentShipStationRates: getRates,
      getFulfillmentShipStationLabel: async () => labelResponse({ fulfillmentTrackingVersion: 4 }),
    });
    let request!: Promise<void>;
    act(() => { request = view.step('rates').getRates!(); });
    const markUnknown = () => view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current => ({
      ...current, shipstationPurchaseUnknown: true, fulfillmentTrackingVersion: 3,
    }));
    if (timing === 'before the response') act(markUnknown);
    await act(async () => {
      if (timing === 'in the same render') markUnknown();
      pending.resolve(ratesResponse({ purchaseUnknown: false, fulfillmentTrackingVersion: 2 }));
      await request;
    });
    assert.equal(view.selected().shipstationPurchaseUnknown, true);
    assert.equal(view.workflow().step.phase, 'unknown');
    assert.equal('getRates' in view.step('unknown'), false);
    assert.equal(getRates.mock.callCount(), 1);
    await run(view.step('unknown').check);
    assert.equal(view.workflow().step.phase, 'label');
    assert.equal(view.selected().shipstationLabel?.status, 'completed');
  });
}

test('uncertain purchases keep their request through status checks until a verified label is linked', async t => {
  t.mock.method(console, 'error', () => undefined);
  const purchase = t.mock.fn(async () => { throw new Error('Lost acknowledgement'); });
  const getLabel = t.mock.fn<Api['getFulfillmentShipStationLabel']>(async (_id, _drop, confirmation) =>
    confirmation ? labelResponse({ fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 8 }) : {
      deliveryId: 1, shipmentId: 'shipment-1', purchaseUnknown: true, canConfirmLabel: true,
      fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 7,
    });
  const view = mount([order()], {
    getFulfillmentShipStationRates: async () => ratesResponse(),
    purchaseFulfillmentShipStationLabel: purchase,
    getFulfillmentShipStationLabel: getLabel,
  });
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  const requestId = view.step('review').requestId;
  assert.ok(requestId);
  await run(view.step('review').confirm);
  await run(view.step('unknown').check);
  act(() => view.step('unknown').confirmation!.edit!('label-1'));
  assert.equal(view.step('unknown').requestId, requestId);
  assert.equal('getRates' in view.workflow().step, false);
  await run(view.step('unknown').confirmation!.confirm);
  assert.equal(purchase.mock.callCount(), 1);
  assert.equal('confirmation' in view.step('label'), false);
  const open = t.mock.method(dom.window, 'open', () => null);
  await run(view.step('label').download);
  assert.equal(open.mock.calls[0].arguments[0], 'https://labels.example/label-1.pdf');
  assert.equal(getLabel.mock.callCount(), 2);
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
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  const requestId = view.step('review').requestId;
  assert.ok(requestId);
  await run(view.step('review').confirm);

  assert.deepEqual(purchase.mock.calls[0].arguments, [{
    dropId: initial.dropId,
    deliveryId: initial.deliveryId,
    rateId: shipStationRate().rateId,
    expectedTotal: shipStationRate().totalAmount,
    requestId,
  }]);
  assert.equal(view.step('unknown').requestId, requestId);
  assert.equal(view.result.current.orders[key].shipstationPurchaseUnknown, true);
  assert.equal('getRates' in view.workflow().step, false);
  act(view.workflow().close);
  act(() => view.result.current.openOrder(key));
  assert.equal(view.workflow().step.phase, 'unknown');
  assert.equal('getRates' in view.workflow().step, false);
  assert.equal(getRates.mock.callCount(), 1);

  await run(view.step('unknown').check);
  assert.equal(view.workflow().step.phase, 'label');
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
    await run(view.step('check').check);
    await run(view.step('rates').getRates);
    act(view.step('quoted').review);
    assert.equal(view.workflow().step.phase, 'review');
    assert.equal(view.workflow().checkedError?.canRetry, true);
    assert.equal(view.result.current.orders[key].shipstationLabel?.status, 'error');
  };
  await checkAndReview();
  act(view.workflow().close);
  assert.equal(view.result.current.orders[key].shipstationLabel?.status, 'error');
  act(() => view.result.current.openOrder(key));
  assert.equal(view.workflow().step.phase, 'check');
  await checkAndReview();
  await run(view.step('review').confirm);
  assert.equal(view.workflow().step.phase, 'check');
  assert.equal(view.workflow().checkedError, null);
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
    await run(view.step('rates').getRates);
    assert.equal('review' in view.step('check'), false);
    assert.equal('confirm' in view.workflow().step, false);
    assert.equal(purchase.mock.callCount(), 0);
    await run(view.step('check').check);
    assert.equal(view.workflow().step.phase, 'rates');
  }
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  await run(view.step('review').confirm);
  assert.equal(purchase.mock.callCount(), 1);
  assert.equal(view.selected().shipstationLabel?.status, 'completed');
});

for (const [change, before, after] of [
  ['added', undefined, 'NEW'], ['changed', 'OLD', 'NEW'], ['removed', 'OLD', undefined],
] as const) {
  test(`a tracking number ${change} on an errored label during rates requires a fresh check before retrying`, async t => {
    let failed: NonNullable<FulfillmentOrder['shipstationLabel']> = { ...label('error'), trackingNumber: before, carrierCode: 'usps' };
    const initial = order({ shipstationLabel: failed });
    const purchase = t.mock.fn<Api['purchaseFulfillmentShipStationLabel']>(async () => ({
      deliveryId: 1, shipmentId: 'shipment-1', label: { ...label(), labelId: 'paid' }, alreadyPurchased: false,
    }));
    const view = mount([initial], {
      getFulfillmentShipStationLabel: async () => labelResponse({ label: failed, canRetryLabel: true }),
      getFulfillmentShipStationRates: async () => ratesResponse({ label: failed, canRetryLabel: true }),
      purchaseFulfillmentShipStationLabel: purchase,
    });
    await run(view.step('check').check);
    failed = { ...failed, trackingNumber: after };
    await run(view.step('rates').getRates);
    assert.equal(view.selected().shipstationLabel?.trackingNumber, after);
    assert.equal(view.workflow().checkedError, null);
    assert.equal('getRates' in view.step('check'), false);
    assert.equal('confirm' in view.workflow().step, false);
    assert.equal(purchase.mock.callCount(), 0);

    await run(view.step('check').check);
    await run(view.step('rates').getRates);
    act(view.step('quoted').review);
    act(() => view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current => ({
      ...current, fulfillmentTrackingCode: 'MANUAL', fulfillmentTrackingVersion: 2,
    })));
    await run(view.step('review').confirm);
    assert.equal(purchase.mock.callCount(), 1);
    assert.deepEqual(purchase.mock.calls[0].arguments[0].reviewedError, {
      shipmentId: failed.shipmentId, labelId: failed.labelId, ...(after ? { trackingNumber: after } : {}),
    });
    assert.equal(view.selected().fulfillmentTrackingCode, 'MANUAL');
  });
}

for (const stage of ['status check', 'rates', 'review'] as const) {
  test(`a new error tracking number on the order invalidates the previous ${stage}`, async t => {
    const failed = label('error');
    const initial = order({ shipstationLabel: failed });
    const pending = deferred<void>();
    const purchase = t.mock.fn<Api['purchaseFulfillmentShipStationLabel']>(async () => { throw new Error('Unexpected retry'); });
    const view = mount([initial], {
      getFulfillmentShipStationLabel: async () => {
        if (stage === 'status check') await pending.promise;
        return labelResponse({ label: failed, canRetryLabel: true });
      },
      getFulfillmentShipStationRates: async () => {
        if (stage === 'rates') await pending.promise;
        return ratesResponse({ label: failed, canRetryLabel: true });
      },
      purchaseFulfillmentShipStationLabel: purchase,
    });
    let request: Promise<void> | undefined;
    if (stage === 'status check') {
      act(() => { request = view.step('check').check!(); });
    } else {
      await run(view.step('check').check);
      if (stage === 'rates') act(() => { request = view.step('rates').getRates!(); });
      else {
        await run(view.step('rates').getRates);
        act(view.step('quoted').review);
        assert.equal(view.workflow().step.phase, 'review');
      }
    }
    const stale = view.workflow().step;
    await act(async () => {
      view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current => ({
        ...current, shipstationLabel: { ...failed, trackingNumber: 'NEW' },
      }));
      pending.resolve();
      await request;
    });
    assert.equal(view.selected().shipstationLabel?.trackingNumber, 'NEW');
    assert.equal(view.workflow().busy, false);
    assert.equal(view.workflow().checkedError, null);
    assert.equal('confirm' in view.step('check'), false);
    if (stale.phase === 'review') await act(stale.confirm);
    assert.equal(purchase.mock.callCount(), 0);
  });
}

test('a failed rate refresh revokes a previous pending status check', async t => {
  t.mock.method(console, 'error', () => undefined);
  const view = mount([order({ shipstationLabel: label('error') })], {
    getFulfillmentShipStationLabel: async () => labelResponse({ label: label('error'), canRetryLabel: true }),
    getFulfillmentShipStationRates: async () => { throw new Error('The shipment is no longer pending.'); },
  });
  await run(view.step('check').check);
  assert.equal(view.workflow().step.phase, 'rates');
  await run(view.step('rates').getRates);
  assert.equal(view.workflow().checkedError, null);
  assert.equal(view.workflow().step.phase, 'check');
});

test('empty rate results report the missing quotes and a voided label replaces a checked error', async () => {
  const initial = order({ shipstationLabel: label('error') });
  const view = mount([initial], {
    getFulfillmentShipStationLabel: async () => labelResponse({ label: label('error'), canRetryLabel: true }),
    getFulfillmentShipStationRates: async () => ratesResponse({ label: label('error'), canRetryLabel: true, rates: [] }),
  });
  await run(view.step('check').check);
  await run(view.step('rates').getRates);
  assert.match(view.workflow().error ?? '', /no valid rates/);
  view.api.getFulfillmentShipStationRates = async () => ratesResponse({ label: label('voided'), rates: [] });
  await run(view.step('rates').getRates);
  assert.equal(view.workflow().checkedError, null);
  assert.equal(view.selected().shipstationLabel?.status, 'voided');
  assert.match(view.workflow().error ?? '', /no valid rates/);
  view.api.getFulfillmentShipStationRates = async () => ratesResponse({ label: label('voided') });
  await run(view.step('rates').getRates);
  assert.equal(view.step('quoted').selected.rateId, 'rate-1');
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
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  await run(view.step('review').confirm);
  assert.equal(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationLabel?.status, 'error');
  assert.equal('download' in view.step('check'), false);
  assert.equal('getRates' in view.workflow().step, false);
  assert.equal('confirm' in view.workflow().step, false);
  await run(view.step('check').check);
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
    await run(view.step('check').check);
    await run(view.step('rates').getRates);
    act(view.step('quoted').review);
    const requestId = view.step('review').requestId;
    const confirm = view.step('review').confirm;
    await act(confirm);
    assert.equal(view.step('unknown').requestId, requestId);
    assert.equal(view.workflow().step.phase, 'unknown');
    assert.equal(view.workflow().checkedError, null);
    assert.equal('confirm' in view.workflow().step, false);
    await act(confirm);
    assert.equal(purchase.mock.callCount(), 1);
    await run(view.step('unknown').check);
    assert.equal(view.workflow().step.phase, 'rates');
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
  await run(view.step('rates').getRates);
  act(view.step('quoted').review);
  await run(view.step('review').confirm);
  assert.equal(view.step('rates').refresh, true);
  assert.ok(view.step('rates').getRates);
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
    act(view.step('label').reviewVoid!);
    await run(view.step('void-review').confirm);
    const updated = view.result.current.orders[fulfillmentOrderKey(initial)];
    assert.equal(updated.shipstationLabel?.status, 'voided');
    assert.equal(updated.fulfillmentTrackingCode, expected);
    assert.equal(view.workflow().step.phase, 'rates');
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
  act(view.step('label').reviewVoid!);
  await run(view.step('void-review').confirm);
  assert.deepEqual(view.updates, []);
  assert.equal(view.result.current.orders[fulfillmentOrderKey(initial)].shipstationLabel?.status, 'completed');
  assert.match(view.workflow().error ?? '', /different label/);
  assert.equal(view.workflow().busy, false);
});

test('a replacement label invalidates a cached PDF and pending void review for the same shipment', async t => {
  const initial = order({ shipstationPurchaseUnknown: true });
  const open = t.mock.method(dom.window, 'open', () => null);
  const voidLabel = t.mock.fn<Api['voidFulfillmentShipStationLabel']>(async () => { throw new Error('Unexpected void'); });
  const view = mount([initial], {
    getFulfillmentShipStationLabel: async () => labelResponse(),
    voidFulfillmentShipStationLabel: voidLabel,
  });
  await run(view.step('unknown').check);
  const download = view.step('label').download!;
  act(view.step('label').reviewVoid!);
  const previous = view.step('void-review').confirm!;
  act(() => view.result.current.onOrderUpdated(fulfillmentOrderKey(initial), current => ({
    ...current, shipstationLabel: { ...label(), labelId: 'label-2' },
  })));
  assert.equal('confirm' in view.step('label'), false);
  await act(download);
  await act(previous);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(voidLabel.mock.callCount(), 0);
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
  act(view.workflow().close);
  assert.equal(intervals.size, 0);
});
