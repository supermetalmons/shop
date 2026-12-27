import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';
import { createElement, useState } from 'react';
import type {
  FulfillmentOrder, GetFulfillmentShipStationLabelResponse, VoidFulfillmentShipStationLabelResponse,
} from '../../../shared/contracts.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

setupFrontendDom();

const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
const { FulfillmentStatusModal } = await import('../../../src/fulfillment/FulfillmentStatusModal.tsx');
const { FulfillmentShipStationModal } = await import('../../../src/fulfillment/FulfillmentShipStationModal.tsx');
const { FulfillmentAddressModal } = await import('../../../src/fulfillment/FulfillmentAddressModal.tsx');
type StatusProps = Parameters<typeof FulfillmentStatusModal>[0];
type AddressProps = Parameters<typeof FulfillmentAddressModal>[0];
type StatusResponse = Awaited<ReturnType<NonNullable<StatusProps['api']>['updateFulfillmentStatus']>>;
type AddressResponse = Awaited<ReturnType<NonNullable<AddressProps['api']>['updateFulfillmentAddress']>>;

afterEach(() => {
  cleanup();
  mock.restoreAll();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function order(deliveryId = 42): FulfillmentOrder {
  return {
    dropId: 'card_nft_2',
    deliveryId,
    owner: 'wallet',
    status: 'processed',
    fulfillmentStatus: 'Preparing',
    address: { full: `${deliveryId} Main Street`, email: 'recipient@example.com', countryCode: 'US' },
    boxes: [],
    looseDudes: [],
    relics: [],
    cardClaims: [],
  };
}

function statusProps(overrides: Partial<StatusProps> = {}): StatusProps {
  return {
    order: order(),
    canManage: true,
    suspended: false,
    isCurrentScope: () => true,
    onClose: () => undefined,
    onOrderUpdated: () => undefined,
    onError: () => undefined,
    api: { updateFulfillmentStatus: async () => { throw new Error('Unexpected status request'); } },
    ...overrides,
  };
}

function addressResponse(deliveryId: number, full: string, countryCode?: string): AddressResponse {
  return { deliveryId, address: { full, encrypted: 'ciphertext', hint: 'hint', ...(countryCode && { countryCode }) } };
}

function addressProps(overrides: Partial<AddressProps> = {}): AddressProps {
  return {
    order: order(),
    canManage: true,
    suspended: false,
    isCurrentScope: () => true,
    onClose: () => undefined,
    onOrderUpdated: () => undefined,
    api: { updateFulfillmentAddress: async () => { throw new Error('Unexpected address request'); } },
    ...overrides,
  };
}

test('status saves sanitized tracking once and merges the normalized response into the order', async (t) => {
  const request = deferred<StatusResponse>();
  const update = t.mock.fn(() => request.promise);
  const onClose = t.mock.fn();
  let current: FulfillmentOrder = { ...order(), stripeChargeback: true };
  const props = statusProps({
    order: current,
    api: { updateFulfillmentStatus: update },
    onClose,
    onOrderUpdated: (key, apply) => {
      assert.equal(key, 'card_nft_2:42');
      current = apply(current);
    },
  });
  const view = render(createElement(FulfillmentStatusModal, props), { reactStrictMode: true });
  fireEvent.change(view.getByRole('combobox', { name: 'Fulfillment status' }), { target: { value: 'Shipped' } });
  fireEvent.change(view.getByRole('textbox', { name: 'Tracking link' }), { target: { value: '  https://tracking.example/package  ' } });
  const save = view.getByRole('button', { name: 'Save' });
  act(() => { fireEvent.click(save); fireEvent.click(save); });
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Preparing', 'https://tracking.example/package']);
  assert.equal((save as HTMLButtonElement).disabled, true);
  await act(async () => request.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: '  https://tracking.example/canonical  ' }));
  assert.equal(current.fulfillmentStatus, 'Shipped');
  assert.equal(current.stripeChargeback, true);
  assert.equal(current.fulfillmentTrackingCode, 'https://tracking.example/canonical');
  assert.equal(onClose.mock.callCount(), 1);
});

const uspsLabel = {
  labelId: 'label-1', shipmentId: 'shipment-1', status: 'completed' as const,
  carrierCode: 'stamps_com', trackingNumber: 'TRACK-1',
};
const uspsLink = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK-1';

for (const statusFirst of [true, false]) {
  const original = 'https://tracking.example/original';
  const manual = 'https://tracking.example/independent';
  const nextLink = uspsLink.replace('TRACK-1', 'TRACK-2');
  for (const [operation, saved, expected, statusVersion, labelVersion] of [
    ['void', uspsLink, ''],
    ['replacement', uspsLink, nextLink],
    ['unchanged', uspsLink, uspsLink],
    ['untrackable', uspsLink, uspsLink],
    ['replacement', manual, manual],
    ['replacement', '', ''],
    ['first number', '', nextLink, 2, 3],
    ['first number', '', '', 3, 2],
    ['pasted URL', uspsLink, uspsLink, 3, 2],
    ['pasted URL', uspsLink, nextLink, 2, 3],
    ['void', uspsLink, '', 2, 3],
    ['unchanged', manual, manual, undefined, 2],
    ['unchanged', '', '', undefined, 2],
    ['void', uspsLink, '', 2, undefined],
    ['preserve then void', uspsLink, '', 2, undefined],
  ] as const) {
    const preserve = operation === 'preserve then void';
    const voiding = operation === 'void' || preserve;
    const automatic = saved === uspsLink && operation !== 'untrackable' && operation !== 'pasted URL';
    const edit = automatic ? 'carrier link' : saved ? 'manual link' : 'tracking clear';
    const ordering = `status ${statusVersion ?? 'legacy'}, label ${labelVersion ?? 'legacy'}`;
    test(`a ${edit} save overlaps a label check (${operation}, ${ordering}, ${statusFirst ? 'status' : 'label'} response first)`, async () => {
      const save = deferred<StatusResponse>();
      const lookup = deferred<GetFulfillmentShipStationLabelResponse>();
      const voidLabel = deferred<VoidFulfillmentShipStationLabelResponse>();
      const unexpected = async (): Promise<never> => assert.fail('Unexpected ShipStation request');
      const initial: FulfillmentOrder = {
        ...order(), fulfillmentStatus: preserve ? 'Preparing' : 'Shipped', fulfillmentTrackingCode: preserve ? uspsLink : original,
        fulfillmentTrackingVersion: preserve ? 1 : undefined,
        shipstationShipmentId: uspsLabel.shipmentId,
        shipstationLabel: voiding ? uspsLabel : {
          ...uspsLabel, status: 'processing', ...(operation === 'untrackable' ? { trackable: false } : {}),
          ...(operation === 'first number' ? { trackingNumber: undefined } : {}),
        },
      };
      function Harness() {
        const [current, setOrder] = useState(initial);
        const [open, setOpen] = useState('status');
        const common = {
          onClose: () => setOpen(''),
          onOrderUpdated: (_key: string, apply: (order: FulfillmentOrder) => FulfillmentOrder) => setOrder(apply),
        };
        return createElement('div', null,
          createElement('output', { 'data-testid': 'tracking' }, current.fulfillmentTrackingCode),
          createElement('output', { 'data-testid': 'version' }, current.fulfillmentTrackingVersion),
          createElement('output', { 'data-testid': 'label' }, current.shipstationLabel?.status),
          createElement('button', { onClick: () => setOpen('print') }, 'Print label'),
          createElement(FulfillmentStatusModal, statusProps({
            ...common, order: open === 'status' ? current : null, api: { updateFulfillmentStatus: () => save.promise },
          })),
          createElement(FulfillmentShipStationModal, {
            ...common, order: open === 'print' ? current : null, canManage: true, suspended: false, isCurrentScope: () => true,
            api: {
              addFulfillmentOrderToShipStation: unexpected, getFulfillmentShipStationRates: unexpected,
              purchaseFulfillmentShipStationLabel: unexpected,
              getFulfillmentShipStationLabel: () => lookup.promise, voidFulfillmentShipStationLabel: () => voidLabel.promise,
            },
          }),
        );
      }
      const view = render(createElement(Harness));
      const click = (name: string) => fireEvent.click(view.getByRole('button', { name }));
      if (preserve) fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
      else if (automatic) click('Use carrier link');
      else fireEvent.change(view.getByRole('textbox'), { target: { value: saved } });
      click('Save');
      click('Cancel');
      click('Print label');
      if (voiding) {
        click('Void label');
        click('Confirm void');
      } else click('Check purchase status');
      const finishSave = () => act(async () => save.resolve({
        deliveryId: 42, fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: saved || (statusVersion ? null : undefined),
        fulfillmentTrackingVersion: statusVersion,
      }));
      if (statusFirst) await finishSave();
      await act(async () => {
        const shipment = {
          deliveryId: 42, shipmentId: uspsLabel.shipmentId,
          fulfillmentTrackingVersion: labelVersion,
        };
        if (voiding) voidLabel.resolve({
          ...shipment, label: { ...uspsLabel, status: 'voided' }, ...(labelVersion ? { fulfillmentTrackingCode: null } : {}),
        });
        else if (operation === 'unchanged') lookup.resolve({ ...shipment, label: uspsLabel, fulfillmentTrackingCode: original });
        else lookup.resolve({
          ...shipment, label: { ...uspsLabel, trackingNumber: 'TRACK-2' },
          fulfillmentTrackingCode: statusVersion === 3 ? original : nextLink,
        });
      });
      if (!statusFirst) await finishSave();
      assert.equal(view.getByTestId('tracking').textContent, expected);
      assert.equal(view.getByTestId('label').textContent, voiding ? 'voided' : 'completed');
      const latestVersion = Math.max(initial.fulfillmentTrackingVersion ?? 0, statusVersion ?? 0, labelVersion ?? 0);
      assert.equal(view.getByTestId('version').textContent, latestVersion ? String(latestVersion) : '');
    });
  }
}

for (const latest of [uspsLink, 'https://tracking.example/updated']) {
  test(`untouched tracking accepts a legacy reply when the saved link is ${latest === uspsLink ? 'unchanged' : 'updated'}`, async t => {
    const onClose = t.mock.fn();
    const update = t.mock.fn(async () => ({ deliveryId: 42, fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: latest }));
    let current: FulfillmentOrder = { ...order(), shipstationLabel: uspsLabel, fulfillmentTrackingCode: uspsLink };
    const view = render(createElement(FulfillmentStatusModal, statusProps({
      order: current, onClose, api: { updateFulfillmentStatus: update },
      onOrderUpdated: (_key, apply) => { current = apply(current); },
    })));
    fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
    assert.equal((view.getByRole('textbox') as HTMLInputElement).value, uspsLink);
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Preparing', { mode: 'preserve', value: uspsLink }]);
    assert.equal(current.fulfillmentTrackingCode, latest);
    assert.equal(onClose.mock.callCount(), 1);
  });
}

test('a late status change cannot restore tracking cleared by a hidden label check', async () => {
  const save = deferred<StatusResponse>();
  let current: FulfillmentOrder = {
    ...order(), shipstationShipmentId: uspsLabel.shipmentId, shipstationPurchaseUnknown: true, fulfillmentTrackingCode: uspsLink,
  };
  const view = render(createElement(FulfillmentStatusModal, statusProps({
    order: current, api: { updateFulfillmentStatus: () => save.promise },
    onOrderUpdated: (_key, apply) => { current = apply(current); },
  })));
  fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  current = { ...current, fulfillmentTrackingCode: undefined, shipstationPurchaseUnknown: false };
  await act(async () => save.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: uspsLink }));
  assert.equal(current.fulfillmentStatus, 'Shipped');
  assert.equal(current.fulfillmentTrackingCode, undefined);
});

test('Shipped prefills a matching label number and follows label updates until staff edit the link', async (t) => {
  const manual = 'https://tracking.example/custom';
  const update = t.mock.fn(async () => ({ deliveryId: 42, fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: manual }));
  const element = (trackingNumber: string) => createElement(FulfillmentStatusModal, statusProps({
    order: { ...order(), shipstationLabel: { ...uspsLabel, trackingNumber }, fulfillmentTrackingCode: trackingNumber },
    api: { updateFulfillmentStatus: update },
  }));
  const view = render(element('TRACK-1'));
  fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
  const input = view.getByRole('textbox', { name: 'Tracking link' }) as HTMLInputElement;
  assert.equal(input.value, uspsLink);
  assert.equal(view.queryByRole('button', { name: 'Use carrier link' }), null);
  view.rerender(element('TRACK-2'));
  assert.equal(input.value, uspsLink.replace('TRACK-1', 'TRACK-2'));
  fireEvent.change(input, { target: { value: manual } });
  view.rerender(element('TRACK-3'));
  assert.equal(input.value, manual);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
  assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Preparing', manual]);
});

for (const saved of [uspsLabel.trackingNumber, uspsLink]) {
  test(`undoing a tracking edit preserves a matching manual ${saved === uspsLink ? 'URL' : 'number'} when marking Shipped`, async t => {
    const update = t.mock.fn(async () => ({
      deliveryId: 42, fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: saved, fulfillmentTrackingVersion: 3,
    }));
    const view = render(createElement(FulfillmentStatusModal, statusProps({
      order: { ...order(), shipstationLabel: uspsLabel, fulfillmentTrackingCode: saved, fulfillmentTrackingVersion: 2 },
      api: { updateFulfillmentStatus: update },
    })));
    fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
    const input = view.getByRole('textbox') as HTMLInputElement;
    assert.equal(input.value, saved);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: ` ${saved} ` } });
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Preparing', { mode: 'preserve', value: saved }]);
  });
}

test('the status editor keeps a versioned number until staff explicitly choose the matching carrier link', async t => {
  const update = t.mock.fn(async () => ({
    deliveryId: 42, fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: uspsLink, fulfillmentTrackingVersion: 3,
  }));
  const view = render(createElement(FulfillmentStatusModal, statusProps({
    order: {
      ...order(), fulfillmentStatus: 'Shipped', shipstationLabel: uspsLabel,
      fulfillmentTrackingCode: uspsLabel.trackingNumber, fulfillmentTrackingVersion: 2,
    },
    api: { updateFulfillmentStatus: update },
  })));
  const input = view.getByRole('textbox') as HTMLInputElement;
  const save = view.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
  assert.equal(input.value, uspsLabel.trackingNumber);
  assert.equal(save.disabled, true);
  fireEvent.click(view.getByRole('button', { name: 'Use carrier link' }));
  assert.equal(input.value, uspsLink);
  await act(async () => fireEvent.click(save));
  assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Shipped', { mode: 'carrier', value: uspsLink }]);
});

for (const editFirst of [false, true]) {
  test(`staff can switch to carrier tracking when the saved URL already matches (edit first ${editFirst})`, async t => {
    const update = t.mock.fn(async () => ({
      deliveryId: 42, fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: uspsLink, fulfillmentTrackingVersion: 3,
    }));
    const view = render(createElement(FulfillmentStatusModal, statusProps({
      order: {
        ...order(), fulfillmentStatus: 'Shipped', shipstationLabel: uspsLabel,
        fulfillmentTrackingCode: uspsLink, fulfillmentTrackingVersion: 2,
      },
      api: { updateFulfillmentStatus: update },
    })));
    const input = view.getByRole('textbox') as HTMLInputElement;
    const save = view.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    assert.equal(save.disabled, true);
    if (editFirst) fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(view.getByRole('button', { name: 'Use carrier link' }));
    assert.equal(input.value, uspsLink);
    assert.equal(save.disabled, false);
    assert.equal(update.mock.callCount(), 0);
    await act(async () => fireEvent.click(save));
    assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Shipped', { mode: 'carrier', value: uspsLink }]);
  });
}

for (const initialStatus of ['Shipped', 'Preparing'] as const) {
  test(`an unchanged legacy carrier reply keeps the saved status and allows an explicit retry from ${initialStatus}`, async t => {
    const response = { deliveryId: 42, fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: uspsLink };
    let attempts = 0;
    const update = t.mock.fn(async () => ++attempts === 1 ? response : { ...response, fulfillmentTrackingVersion: 4 });
    const onClose = t.mock.fn();
    let current: FulfillmentOrder = {
      ...order(), fulfillmentStatus: initialStatus, fulfillmentTrackingCode: uspsLink, shipstationLabel: uspsLabel,
      fulfillmentTrackingVersion: initialStatus === 'Shipped' ? 2 : undefined,
    };
    const element = () => createElement(FulfillmentStatusModal, statusProps({
      order: current, onClose, api: { updateFulfillmentStatus: update },
      onOrderUpdated: (_key, apply) => { current = apply(current); },
    }));
    const view = render(element());
    if (initialStatus !== 'Shipped') fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
    fireEvent.click(view.getByRole('button', { name: 'Use carrier link' }));
    const save = view.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    await act(async () => fireEvent.click(save));
    view.rerender(element());
    assert.equal(current.fulfillmentStatus, 'Shipped');
    assert.equal(current.fulfillmentTrackingCode, uspsLink);
    assert.equal(onClose.mock.callCount(), 0);
    assert.match(view.getByRole('alert').textContent!, /automatic tracking.*try saving/i);
    assert.equal(save.disabled, false);
    const carrier = { mode: 'carrier', value: uspsLink };
    assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', initialStatus, carrier]);
    await act(async () => fireEvent.click(save));
    assert.deepEqual(update.mock.calls[1].arguments, [42, 'Shipped', 'card_nft_2', 'Shipped', carrier]);
    assert.equal(current.fulfillmentTrackingVersion, 4);
    assert.equal(onClose.mock.callCount(), 1);
    assert.equal(view.queryByRole('alert'), null);
  });
}

test('a late legacy carrier reply warns about the original order without changing another draft', async t => {
  const request = deferred<StatusResponse>();
  const onError = t.mock.fn();
  const props = statusProps({
    order: { ...order(), fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: uspsLink, shipstationLabel: uspsLabel },
    api: { updateFulfillmentStatus: () => request.promise }, onError,
  });
  const view = render(createElement(FulfillmentStatusModal, props));
  fireEvent.click(view.getByRole('button', { name: 'Use carrier link' }));
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  view.rerender(createElement(FulfillmentStatusModal, { ...props, order: order(43) }));
  fireEvent.change(view.getByRole('combobox'), { target: { value: '' } });
  await act(async () => request.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: uspsLink }));
  assert.match(onError.mock.calls.at(-1)!.arguments[0], /order 42.*automatic tracking.*try saving/i);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal((view.getByRole('combobox') as HTMLSelectElement).value, '');
});

test('restoring the carrier link follows the latest label until Save', async (t) => {
  const manual = 'https://tracking.example/custom';
  const latest = uspsLink.replace('TRACK-1', 'TRACK-2');
  const onClose = t.mock.fn();
  const update = t.mock.fn(async () => ({ deliveryId: 42, fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: latest }));
  const element = (trackingNumber: string) => createElement(FulfillmentStatusModal, statusProps({
    order: { ...order(), fulfillmentStatus: 'Shipped', shipstationLabel: { ...uspsLabel, trackingNumber }, fulfillmentTrackingCode: manual },
    api: { updateFulfillmentStatus: update }, onClose,
  }));
  const view = render(element('TRACK-1'));
  const input = view.getByRole('textbox') as HTMLInputElement;
  assert.equal(input.value, manual);
  const save = view.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
  assert.equal(save.disabled, true);
  fireEvent.click(view.getByRole('button', { name: 'Use carrier link' }));
  assert.equal(input.value, uspsLink);
  view.rerender(element('TRACK-2'));
  assert.equal(input.value, latest);
  assert.equal(update.mock.callCount(), 0);
  await act(async () => fireEvent.click(save));
  assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Shipped', { mode: 'carrier', value: latest }]);
  assert.equal(onClose.mock.callCount(), 1);
});

for (const tracking of ['https://tracking.example/manual', { mode: 'carrier', value: uspsLink }] as const) {
  test(`a ${typeof tracking === 'string' ? 'manual' : 'carrier'} tracking edit keeps its original status after a concurrent change`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const update = t.mock.fn(async () => { throw new Error('Order status changed'); });
    const onOrderUpdated = t.mock.fn();
    const element = (fulfillmentStatus: 'Shipped' | 'Preparing') => createElement(FulfillmentStatusModal, statusProps({
      order: { ...order(), fulfillmentStatus, shipstationLabel: uspsLabel },
      api: { updateFulfillmentStatus: update },
      onOrderUpdated,
    }));
    const view = render(element('Shipped'));
    if (typeof tracking === 'string') fireEvent.change(view.getByRole('textbox'), { target: { value: tracking } });
    else fireEvent.click(view.getByRole('button', { name: 'Use carrier link' }));
    view.rerender(element('Preparing'));
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Shipped', tracking]);
    assert.equal(onOrderUpdated.mock.callCount(), 0);
  });
}

for (const versioned of [true, false]) {
  test(`a prefilled link stays cleared after reopening a shipped order (${versioned ? 'versioned' : 'legacy'})`, async t => {
    let current: FulfillmentOrder = {
      ...order(), shipstationLabel: uspsLabel, fulfillmentTrackingVersion: versioned ? 1 : undefined,
    };
    const update = t.mock.fn(async () => ({
      deliveryId: 42, fulfillmentStatus: 'Shipped' as const,
      ...(versioned ? { fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 2 } : {}),
    }));
    const props = statusProps({
      order: current,
      api: { updateFulfillmentStatus: update },
      onOrderUpdated: (_key, apply) => { current = apply(current); },
    });
    const view = render(createElement(FulfillmentStatusModal, props));
    fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
    const input = view.getByRole('textbox') as HTMLInputElement;
    assert.equal(input.value, uspsLink);
    fireEvent.change(input, { target: { value: '' } });
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
    assert.deepEqual(update.mock.calls[0].arguments, [42, 'Shipped', 'card_nft_2', 'Preparing', '']);
    assert.equal(current.fulfillmentTrackingVersion, versioned ? 2 : undefined);
    view.rerender(createElement(FulfillmentStatusModal, { ...props, order: null }));
    view.rerender(createElement(FulfillmentStatusModal, { ...props, order: current }));
    assert.equal((view.getByRole('textbox') as HTMLInputElement).value, '');
    assert.ok(view.getByRole('button', { name: 'Use carrier link' }));
  });
}

test('non-shipped status updates retain stored tracking and Not set clears the status', async (t) => {
  let current: FulfillmentOrder = { ...order(), fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://tracking.example/old' };
  const update = t.mock.fn(async () => ({ deliveryId: 42, fulfillmentStatus: '' as const }));
  const view = render(createElement(FulfillmentStatusModal, statusProps({
    order: current,
    api: { updateFulfillmentStatus: update },
    onOrderUpdated: (_key, apply) => { current = apply(current); },
  })));
  fireEvent.change(view.getByRole('combobox'), { target: { value: '' } });
  assert.equal(view.queryByRole('textbox', { name: 'Tracking link' }), null);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
  assert.deepEqual(update.mock.calls[0].arguments, [42, '', 'card_nft_2', 'Shipped', undefined]);
  assert.equal(current.fulfillmentStatus, undefined);
  assert.equal(current.fulfillmentTrackingCode, 'https://tracking.example/old');
});

test('status failures preserve edits and report through the page error callback for retry', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const failed = deferred<StatusResponse>();
  let attempt = 0;
  const onError = t.mock.fn();
  const onClose = t.mock.fn();
  const view = render(createElement(FulfillmentStatusModal, statusProps({
    onError,
    onClose,
    api: { updateFulfillmentStatus: () => ++attempt === 1 ? failed.promise : Promise.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped' }) },
  })));
  fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
  fireEvent.change(view.getByRole('textbox', { name: 'Tracking link' }), { target: { value: 'keep this draft' } });
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  await act(async () => failed.reject(new Error('Status unavailable')));
  assert.equal((view.getByRole('textbox', { name: 'Tracking link' }) as HTMLInputElement).value, 'keep this draft');
  assert.deepEqual(onError.mock.calls.map((call) => call.arguments), [[null], ['Status unavailable']]);
  assert.equal(onClose.mock.callCount(), 0);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Save' })));
  assert.equal(attempt, 2);
  assert.equal(onClose.mock.callCount(), 1);
});

test('a dismissed status request retains its lock and updates the order without closing a reopened session', async (t) => {
  const request = deferred<StatusResponse>();
  const update = t.mock.fn(() => request.promise);
  const onClose = t.mock.fn();
  const onOrderUpdated = t.mock.fn();
  const props = statusProps({ api: { updateFulfillmentStatus: update }, onClose, onOrderUpdated });
  const view = render(createElement(FulfillmentStatusModal, props));
  fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(onClose.mock.callCount(), 1);
  view.rerender(createElement(FulfillmentStatusModal, { ...props, order: null }));
  view.rerender(createElement(FulfillmentStatusModal, props));
  assert.equal((view.getByRole('combobox') as HTMLSelectElement).value, 'Preparing');
  fireEvent.change(view.getByRole('combobox'), { target: { value: '' } });
  assert.equal((view.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled, true);
  await act(async () => request.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped' }));
  assert.equal(onOrderUpdated.mock.callCount(), 1);
  assert.equal(onOrderUpdated.mock.calls[0].arguments[0], 'card_nft_2:42');
  assert.equal(onClose.mock.callCount(), 1);
  assert.equal((view.getByRole('combobox') as HTMLSelectElement).value, '');
  assert.equal((view.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled, false);
});

test('finishing a status request cannot close another order or release that order’s pending lock', async (t) => {
  const first = deferred<StatusResponse>();
  const second = deferred<StatusResponse>();
  const onClose = t.mock.fn();
  const onOrderUpdated = t.mock.fn();
  const props = statusProps({
    onClose,
    onOrderUpdated,
    api: { updateFulfillmentStatus: (id) => id === 42 ? first.promise : second.promise },
  });
  const view = render(createElement(FulfillmentStatusModal, props));
  fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  view.rerender(createElement(FulfillmentStatusModal, { ...props, order: order(43) }));
  fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
  fireEvent.click(view.getByRole('button', { name: 'Save' }));
  await act(async () => first.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped' }));
  assert.equal(onOrderUpdated.mock.calls[0].arguments[0], 'card_nft_2:42');
  assert.equal(onClose.mock.callCount(), 0);
  assert.equal((view.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled, true);
  await act(async () => second.resolve({ deliveryId: 43, fulfillmentStatus: 'Shipped' }));
  assert.equal(onClose.mock.callCount(), 1);
});

test('address saves trim input, block duplicate submits and dismissal, and preserve unrelated address fields', async (t) => {
  const request = deferred<AddressResponse>();
  const update = t.mock.fn(() => request.promise);
  const onClose = t.mock.fn();
  let current = order();
  const view = render(createElement(FulfillmentAddressModal, addressProps({
    api: { updateFulfillmentAddress: update },
    onClose,
    onOrderUpdated: (key, apply) => {
      assert.equal(key, 'card_nft_2:42');
      current = apply(current);
    },
  })), { reactStrictMode: true });
  const input = view.getByRole('textbox', { name: 'Delivery address' }) as HTMLTextAreaElement;
  assert.equal(input.maxLength, 2048);
  assert.equal(input.rows, 8);
  fireEvent.change(input, { target: { value: '  99 New Street\nNew City  ' } });
  act(() => { fireEvent.submit(input.form!); fireEvent.submit(input.form!); });
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls[0].arguments, [42, '99 New Street\nNew City', 'card_nft_2']);
  assert.equal(input.disabled, true);
  assert.equal((view.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled, true);
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(view.getByRole('dialog').parentElement!);
  assert.equal(onClose.mock.callCount(), 0);
  const saved = addressResponse(42, '99 New Street\nNew City', 'CA');
  await act(async () => request.resolve(saved));
  assert.deepEqual(current.address, { ...saved.address, email: 'recipient@example.com' });
  assert.equal(onClose.mock.callCount(), 1);
});

test('address validation and save errors retain the draft and allow retry', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const first = deferred<AddressResponse>();
  let attempts = 0;
  const onClose = t.mock.fn();
  const view = render(createElement(FulfillmentAddressModal, addressProps({
    onClose,
    api: { updateFulfillmentAddress: () => ++attempts === 1 ? first.promise : Promise.resolve(addressResponse(42, 'New address')) },
  })));
  const input = view.getByRole('textbox', { name: 'Delivery address' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '   ' } });
  fireEvent.submit(input.form!);
  assert.ok(view.getByText('Enter a delivery address.'));
  assert.equal(attempts, 0);
  fireEvent.change(input, { target: { value: 'New address' } });
  fireEvent.submit(input.form!);
  await act(async () => first.reject(new Error('Address unavailable')));
  assert.ok(view.getByText('Address unavailable'));
  assert.equal(input.value, 'New address');
  assert.equal(input.disabled, false);
  assert.equal(onClose.mock.callCount(), 0);
  await act(async () => fireEvent.submit(input.form!));
  assert.equal(attempts, 2);
  assert.equal(onClose.mock.callCount(), 1);
});

test('address edits never submit without access or for an IRL-redeemed order', (t) => {
  const update = t.mock.fn(async () => addressResponse(42, 'New address'));
  const props = addressProps({ order: { ...order(), address: { full: '***' } }, canManage: false, api: { updateFulfillmentAddress: update } });
  const view = render(createElement(FulfillmentAddressModal, props));
  let input = view.getByRole('textbox', { name: 'Delivery address' }) as HTMLTextAreaElement;
  assert.equal(input.value, '');
  fireEvent.change(input, { target: { value: 'New address' } });
  fireEvent.submit(input.form!);
  assert.equal(update.mock.callCount(), 0);
  view.rerender(createElement(FulfillmentAddressModal, { ...props, canManage: true, order: { ...order(), source: 'admin_irl_redeem' } }));
  input = view.getByRole('textbox', { name: 'Delivery address' }) as HTMLTextAreaElement;
  fireEvent.submit(input.form!);
  assert.equal(update.mock.callCount(), 0);
});

test('an old address request cannot close a different order, change its draft, or release its saving lock', async (t) => {
  const first = deferred<AddressResponse>();
  const second = deferred<AddressResponse>();
  const onClose = t.mock.fn();
  const onOrderUpdated = t.mock.fn();
  const props = addressProps({
    onClose,
    onOrderUpdated,
    api: { updateFulfillmentAddress: (id) => id === 42 ? first.promise : second.promise },
  });
  const view = render(createElement(FulfillmentAddressModal, props));
  let input = view.getByRole('textbox', { name: 'Delivery address' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'First new address' } });
  fireEvent.submit(input.form!);
  view.rerender(createElement(FulfillmentAddressModal, { ...props, order: order(43) }));
  input = view.getByRole('textbox', { name: 'Delivery address' }) as HTMLTextAreaElement;
  assert.equal(input.value, '43 Main Street');
  fireEvent.change(input, { target: { value: 'Second new address' } });
  fireEvent.submit(input.form!);
  await act(async () => first.resolve(addressResponse(42, 'First new address')));
  assert.equal(onOrderUpdated.mock.calls[0].arguments[0], 'card_nft_2:42');
  assert.equal(onClose.mock.callCount(), 0);
  assert.equal(input.value, 'Second new address');
  assert.equal(input.disabled, true);
  await act(async () => second.resolve(addressResponse(43, 'Second new address')));
  assert.equal(onClose.mock.callCount(), 1);
});

for (const kind of ['status', 'address'] as const) {
  test(`${kind} keeps an active draft through order updates and reopens with the latest canonical values`, () => {
    const original = { ...order(), fulfillmentStatus: 'Shipped' as const, fulfillmentTrackingCode: 'https://tracking.example/original' };
    const refreshed = {
      ...original,
      fulfillmentTrackingCode: 'https://tracking.example/shipstation',
      address: { ...original.address, full: 'Updated canonical address' },
    };
    const element = (current: FulfillmentOrder | null) => kind === 'status'
      ? createElement(FulfillmentStatusModal, statusProps({ order: current }))
      : createElement(FulfillmentAddressModal, addressProps({ order: current }));
    const view = render(element(original));
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Keep my draft' } });
    view.rerender(element(refreshed));
    assert.equal((view.getByRole('textbox') as HTMLInputElement).value, 'Keep my draft');
    view.rerender(element(null));
    view.rerender(element(refreshed));
    assert.equal((view.getByRole('textbox') as HTMLInputElement).value,
      kind === 'status' ? 'https://tracking.example/shipstation' : 'Updated canonical address');
  });

  test(`${kind} scope remount isolates a new request from an old failure and finally handler`, async (t) => {
    const oldStatus = deferred<StatusResponse>();
    const newStatus = deferred<StatusResponse>();
    const oldAddress = deferred<AddressResponse>();
    const newAddress = deferred<AddressResponse>();
    let currentScope = 1;
    const onClose = t.mock.fn();
    const onOrderUpdated = t.mock.fn();
    const onError = t.mock.fn();
    const element = (scope: number) => {
      const common = { onClose, onOrderUpdated, isCurrentScope: () => currentScope === scope };
      return kind === 'status'
        ? createElement(FulfillmentStatusModal, {
          ...statusProps({ ...common, onError, api: { updateFulfillmentStatus: () => scope === 1 ? oldStatus.promise : newStatus.promise } }),
          key: scope,
        })
        : createElement(FulfillmentAddressModal, {
          ...addressProps({ ...common, api: { updateFulfillmentAddress: () => scope === 1 ? oldAddress.promise : newAddress.promise } }),
          key: scope,
        });
    };
    const view = render(element(1));
    const submit = () => {
      if (kind === 'status') {
        fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
        fireEvent.click(view.getByRole('button', { name: 'Save' }));
      } else {
        const input = view.getByRole('textbox') as HTMLTextAreaElement;
        fireEvent.change(input, { target: { value: 'New address' } });
        fireEvent.submit(input.form!);
      }
    };
    submit();
    currentScope = 2;
    view.rerender(element(2));
    submit();
    await act(async () => (kind === 'status' ? oldStatus : oldAddress).reject(new Error('Old scope error')));
    assert.equal(onOrderUpdated.mock.callCount(), 0);
    assert.equal(onClose.mock.callCount(), 0);
    assert.ok(onError.mock.calls.every((call) => call.arguments[0] === null));
    assert.equal(view.queryByText('Old scope error'), null);
    assert.equal((view.getByRole('button', { name: kind === 'status' ? 'Save' : 'Saving…' }) as HTMLButtonElement).disabled, true);
    await act(async () => {
      if (kind === 'status') newStatus.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped' });
      else newAddress.resolve(addressResponse(42, 'New address'));
    });
    assert.equal(onOrderUpdated.mock.callCount(), 1);
    assert.equal(onClose.mock.callCount(), 1);
  });

  test(`${kind} suspension and same-order refresh preserve drafts, while cancel restores focus and discards edits`, () => {
    function Harness({ suspended = false }: { suspended?: boolean }) {
      const [open, setOpen] = useState(false);
      const common = { order: open ? { ...order() } : null, suspended, onClose: () => setOpen(false) };
      return createElement('div', null,
        createElement('button', { onClick: () => setOpen(true) }, 'Edit order'),
        kind === 'status'
          ? createElement(FulfillmentStatusModal, statusProps(common))
          : createElement(FulfillmentAddressModal, addressProps(common)),
      );
    }
    const view = render(createElement(Harness));
    const opener = view.getByRole('button', { name: 'Edit order' });
    opener.focus();
    fireEvent.click(opener);
    if (kind === 'status') fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
    const input = view.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Preserved draft' } });
    const dialog = view.getByRole('dialog');
    view.rerender(createElement(Harness, { suspended: true }));
    assert.equal(dialog.hasAttribute('inert'), true);
    fireEvent.keyDown(document, { key: 'Escape' });
    assert.equal(document.querySelector('[role="dialog"]'), dialog);
    view.rerender(createElement(Harness, { suspended: false }));
    assert.equal((view.getByRole('textbox') as HTMLInputElement).value, 'Preserved draft');
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    assert.equal(view.queryByRole('dialog'), null);
    assert.equal(document.activeElement, opener);
    assert.equal(document.body.style.overflow, '');
    fireEvent.click(opener);
    if (kind === 'status') assert.equal((view.getByRole('combobox') as HTMLSelectElement).value, 'Preparing');
    else assert.equal((view.getByRole('textbox') as HTMLTextAreaElement).value, '42 Main Street');
  });

  for (const end of ['scope change', 'unmount'] as const) {
    for (const outcome of ['success', 'failure'] as const) {
      test(`${kind} ignores late ${outcome} after ${end}`, async (t) => {
        const statusRequest = deferred<StatusResponse>();
        const addressRequest = deferred<AddressResponse>();
        let currentScope = true;
        const onClose = t.mock.fn();
        const onOrderUpdated = t.mock.fn();
        const onError = t.mock.fn();
        const common = { onClose, onOrderUpdated, isCurrentScope: () => currentScope };
        const view = render(kind === 'status'
          ? createElement(FulfillmentStatusModal, statusProps({ ...common, onError, api: { updateFulfillmentStatus: () => statusRequest.promise } }))
          : createElement(FulfillmentAddressModal, addressProps({ ...common, api: { updateFulfillmentAddress: () => addressRequest.promise } })),
        );
        if (kind === 'status') {
          fireEvent.change(view.getByRole('combobox'), { target: { value: 'Shipped' } });
          fireEvent.click(view.getByRole('button', { name: 'Save' }));
        } else {
          const input = view.getByRole('textbox') as HTMLTextAreaElement;
          fireEvent.change(input, { target: { value: 'New address' } });
          fireEvent.submit(input.form!);
        }
        if (end === 'unmount') view.unmount();
        else currentScope = false;
        await act(async () => {
          if (outcome === 'failure') (kind === 'status' ? statusRequest : addressRequest).reject(new Error('Stale failure'));
          else if (kind === 'status') statusRequest.resolve({ deliveryId: 42, fulfillmentStatus: 'Shipped' });
          else addressRequest.resolve(addressResponse(42, 'New address'));
        });
        assert.equal(onClose.mock.callCount(), 0);
        assert.equal(onOrderUpdated.mock.callCount(), 0);
        assert.ok(onError.mock.calls.every((call) => call.arguments[0] === null));
      });
    }
  }
}
