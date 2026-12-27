import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement, useState } from 'react';
import { shipStationRate } from '../../helpers/shipStationRate.ts';
import type { FulfillmentOrder, GetFulfillmentShipStationRatesResponse } from '../../../src/types.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mons.shop/' });
for (const name of ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'Node'] as const) {
  const value = name === 'window' ? dom.window : dom.window[name];
  Object.defineProperty(globalThis, name, { configurable: true, value });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });
let scrollTop = 0;
Object.defineProperty(dom.window, 'scrollY', { configurable: true, get: () => scrollTop });
Object.defineProperty(dom.window, 'scrollTo', {
  configurable: true,
  value: (_left: number, top: number) => { scrollTop = top; },
});

const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
const { FulfillmentShipStationModal } = await import('../../../src/fulfillment/FulfillmentShipStationModal.tsx');
type ModalProps = Parameters<typeof FulfillmentShipStationModal>[0];
type Api = NonNullable<ModalProps['api']>;

afterEach(() => {
  cleanup();
  scrollTop = 0;
});

function order(): FulfillmentOrder {
  return {
    dropId: 'card_nft_2',
    deliveryId: 42,
    owner: 'wallet',
    status: 'processed',
    address: { countryCode: 'US' },
    boxes: [],
    relics: [],
    cardClaims: [],
    looseDudes: [1],
    shipstationShipmentId: 'se-42',
    shipstationPackage: { length: 8, width: 6, height: 2, weight: 5 },
    shipstationPackageCount: 1,
  };
}

function api(overrides: Partial<Api> = {}): Api {
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected ShipStation request'); };
  return {
    addFulfillmentOrderToShipStation: unexpected,
    getFulfillmentShipStationRates: unexpected,
    purchaseFulfillmentShipStationLabel: unexpected,
    voidFulfillmentShipStationLabel: unexpected,
    getFulfillmentShipStationLabel: unexpected,
    ...overrides,
  };
}

function Harness({ suspended = false, api: client, initialOrder }: {
  suspended?: boolean;
  api: Api;
  initialOrder?: FulfillmentOrder;
}) {
  const [currentOrder, setOrder] = useState(initialOrder ?? order);
  const [open, setOpen] = useState(false);
  return createElement('div', null,
    createElement('button', { onClick: () => setOpen(true) }, 'Print order label'),
    createElement(FulfillmentShipStationModal, {
      order: open ? currentOrder : null,
      canManage: true,
      suspended,
      api: client,
      isCurrentScope: () => true,
      onClose: () => setOpen(false),
      onOrderUpdated: (_key, update) => setOrder(update),
    }),
  );
}

for (const flag of ['shipstationPurchaseUnknown', 'shipstationUnlinkedLabelError'] as const) {
  test(`${flag} blocks purchases and status requests without a shipment`, () => {
    const view = render(createElement(Harness, {
      initialOrder: { ...order(), shipstationShipmentId: undefined, [flag]: true },
      api: api(),
    }));
    fireEvent.click(view.getByRole('button', { name: 'Print order label' }));
    assert.match(view.getByRole('status').textContent!, /no linked shipment/);
    assert.equal(view.queryByRole('button', { name: /add to shipstation|rates|purchase|download|void/i }), null);
  });
}

test('staff can link a verified label only by explicitly confirming its ID after a status check', async t => {
  const pending = {
    deliveryId: 42, shipmentId: 'se-42', purchaseUnknown: true, canConfirmLabel: true as const,
    fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 7,
  };
  const getLabel = t.mock.fn<Api['getFulfillmentShipStationLabel']>(async (_delivery, _drop, confirmation) =>
    confirmation ? {
      deliveryId: 42, shipmentId: 'se-42', fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 8,
      label: { labelId: 'se-123', shipmentId: 'se-42', status: 'completed' },
    } : pending);
  const view = render(createElement(Harness, {
    initialOrder: { ...order(), shipstationPurchaseUnknown: true },
    api: api({ getFulfillmentShipStationLabel: getLabel }),
  }));
  const check = () => fireEvent.click(view.getByRole('button', { name: 'Check purchase status' }));
  const field = () => view.getByRole('textbox', { name: 'ShipStation label ID' }) as HTMLInputElement;
  const enter = (value: string) => fireEvent.change(field(), { target: { value } });
  const confirm = () => view.getByRole('button', { name: 'Confirm existing label' }) as HTMLButtonElement;
  fireEvent.click(view.getByRole('button', { name: 'Print order label' }));
  assert.equal(view.queryByRole('textbox'), null);
  check();
  await view.findByRole('textbox');
  assert.match(view.getByRole('status').textContent!, /shipment se-42/);
  assert.equal(view.queryByRole('button', { name: /rates|purchase label|download|void/i }), null);
  assert.equal(confirm().disabled, true);
  for (const value of [' ', 'https://labels.example/se-123', 'x'.repeat(65)]) {
    enter(value);
    assert.equal(confirm().disabled, true);
  }
  enter('se-123');
  await act(async () => { check(); });
  assert.equal(field().value, '');
  assert.deepEqual(getLabel.mock.calls.map(call => call.arguments), [[42, 'card_nft_2'], [42, 'card_nft_2']]);
  enter('  se-123  ');
  fireEvent.click(confirm());
  assert.ok(await view.findByRole('button', { name: 'Download PDF' }));
  assert.deepEqual(getLabel.mock.calls[2].arguments, [
    42, 'card_nft_2', { labelId: 'se-123', shipmentId: 'se-42', orderVersion: 7 },
  ]);
  assert.equal(view.queryByRole('textbox'), null);
});

test('an errored label shows shipment details and requires checking status before fresh rates', async t => {
  const label = { labelId: 'se-123', shipmentId: 'se-42', trackingNumber: 'TRACK-42', status: 'error' } as const;
  const getLabel = t.mock.fn<Api['getFulfillmentShipStationLabel']>(async () => ({
    deliveryId: 42, shipmentId: label.shipmentId, label,
  }));
  const view = render(createElement(Harness, {
    initialOrder: { ...order(), shipstationLabel: label },
    api: api({ getFulfillmentShipStationLabel: getLabel }),
  }));
  const open = () => fireEvent.click(view.getByRole('button', { name: 'Print order label' }));
  const check = () => fireEvent.click(view.getByRole('button', { name: 'Check label status' }));
  open();
  const warning = view.getByRole('alert');
  assert.match(warning.textContent!, /ShipStation label error/);
  assert.match(warning.textContent!, /Shipment se-42/);
  assert.match(warning.textContent!, /Label se-123/);
  assert.match(warning.textContent!, /Tracking TRACK-42/);
  assert.equal(view.queryByRole('button', { name: /rates|purchase|download|void/i }), null);
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(getLabel.mock.callCount(), 0);

  check();
  assert.ok(await view.findByText(/error is still present/));
  assert.deepEqual(getLabel.mock.calls[0].arguments, [42, 'card_nft_2']);
  assert.equal(view.queryByRole('button', { name: 'Get rates' }), null);
  getLabel.mock.mockImplementation(async () => ({
    deliveryId: 42, shipmentId: label.shipmentId, label, canRetryLabel: true,
  }));
  check();
  assert.ok(await view.findByRole('button', { name: 'Get rates' }));
  assert.match(view.getByRole('alert').textContent!, /pending/);

  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  open();
  assert.equal(view.queryByRole('button', { name: 'Get rates' }), null);
  getLabel.mock.mockImplementation(async () => ({
    deliveryId: 42, shipmentId: label.shipmentId, label: { ...label, status: 'voided' },
  }));
  check();
  assert.ok(await view.findByText('Previous label was voided'));
  assert.equal(view.queryByRole('alert'), null);
  assert.ok(view.getByRole('button', { name: 'Get rates' }));
});

test('an unknown package count allows retry after checking, then a real multi-package shipment shows guidance', async t => {
  const label = { labelId: 'se-123', shipmentId: 'se-42', status: 'error' } as const;
  const response = { deliveryId: 42, shipmentId: label.shipmentId, label, rates: [], invalidRates: [] };
  const getRates = t.mock.fn<Api['getFulfillmentShipStationRates']>(async () => ({ ...response, packageCount: 0 }));
  const view = render(createElement(Harness, {
    initialOrder: { ...order(), shipstationPackage: undefined, shipstationPackageCount: undefined },
    api: api({
      getFulfillmentShipStationRates: getRates,
      getFulfillmentShipStationLabel: async () => ({ deliveryId: 42, shipmentId: label.shipmentId, label, canRetryLabel: true }),
    }),
  }));
  fireEvent.click(view.getByRole('button', { name: 'Print order label' }));
  fireEvent.click(view.getByRole('button', { name: 'Get rates' }));
  fireEvent.click(await view.findByRole('button', { name: 'Check label status' }));
  getRates.mock.mockImplementation(async () => ({ ...response, packageCount: 2, canRetryLabel: true }));
  fireEvent.click(await view.findByRole('button', { name: 'Get rates' }));
  assert.ok(await view.findByText(/This shipment has 2 packages/));
  assert.equal(view.queryByRole('button', { name: /check label|rates|purchase/i }), null);
});

test('review preserves a selected rate outside the lowest prices and locks its package until Back', async t => {
  const shipmentId = 'se-42';
  const rates = ['a', 'b', 'c', 'd'].map(id => shipStationRate(id, { shipmentId }));
  const purchase = t.mock.fn<Api['purchaseFulfillmentShipStationLabel']>(async () => ({
    deliveryId: 42, shipmentId, label: { labelId: 'paid', shipmentId, status: 'completed' }, alreadyPurchased: false,
  }));
  const view = render(createElement(Harness, {
    api: api({
      getFulfillmentShipStationRates: async () => ({ deliveryId: 42, shipmentId, packageCount: 1, rates, invalidRates: [] }),
      purchaseFulfillmentShipStationLabel: purchase,
    }),
  }));
  const click = (name: string | RegExp) => fireEvent.click(view.getByRole('button', { name }));
  const weight = () => view.getByRole('textbox', { name: 'Package weight in ounces' }) as HTMLInputElement;
  const chosen = () => view.getByRole('radio', { name: /ShipStation quote: d/ }) as HTMLInputElement;
  click('Print order label');
  click('Get rates');
  await view.findByRole('radiogroup');
  assert.equal(view.getAllByRole('radio').length, 3);
  click('Show all 4 rates');
  fireEvent.click(chosen());
  click('Show fewer');
  assert.ok(chosen().checked);
  click('Review purchase');
  assert.ok(view.getByText('ShipStation quote: d'));
  assert.equal(view.queryByRole('radiogroup'), null);
  assert.equal(weight().disabled, true);
  click('Back');
  assert.ok(chosen().checked);
  assert.equal(weight().disabled, false);
  assert.equal(purchase.mock.callCount(), 0);
  click('Review purchase');
  click(/Confirm purchase/);
  await view.findByRole('button', { name: 'Download PDF' });
  assert.equal(purchase.mock.callCount(), 1);
  assert.equal(purchase.mock.calls[0].arguments[0].rateId, 'd');
  assert.deepEqual(purchase.mock.calls[0].arguments[0].expectedTotal, rates[3].totalAmount);
});

test('ShipStation modal blocks busy dismissal, then restores opener focus and page scroll on close', async () => {
  let resolveRates!: (response: GetFulfillmentShipStationRatesResponse) => void;
  const rates = new Promise<GetFulfillmentShipStationRatesResponse>((resolve) => { resolveRates = resolve; });
  const view = render(createElement(Harness, {
    api: api({ getFulfillmentShipStationRates: () => rates }),
  }), { reactStrictMode: true });
  const opener = view.getByRole('button', { name: 'Print order label' });
  scrollTop = 720;
  opener.focus();
  fireEvent.click(opener);
  const dialog = view.getByRole('dialog', { name: 'Print label · Order 42' });
  assert.equal(dialog.contains(document.activeElement), true);
  assert.equal(document.documentElement.classList.contains('overlay-scroll-lock'), true);
  fireEvent.click(view.getByRole('button', { name: 'Get rates' }));
  assert.equal((view.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled, true);
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(dialog.parentElement!);
  assert.equal(view.getByRole('dialog'), dialog);

  await act(async () => resolveRates({
    deliveryId: 42,
    shipmentId: 'se-42',
    rates: [],
    invalidRates: [],
    packageCount: 1,
  }));
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  assert.equal(view.queryByRole('dialog'), null);
  assert.equal(document.activeElement, opener);
  assert.equal(document.documentElement.classList.contains('overlay-scroll-lock'), false);
  assert.equal(document.body.style.overflow, '');
  assert.equal(scrollTop, 720);
});

test('wallet suspension preserves package edits and resumes the same modal', () => {
  const client = api();
  const view = render(createElement(Harness, { api: client }));
  fireEvent.click(view.getByRole('button', { name: 'Print order label' }));
  fireEvent.change(view.getByRole('textbox', { name: 'Package weight in ounces' }), { target: { value: '12.5' } });
  const dialog = view.getByRole('dialog');

  view.rerender(createElement(Harness, { api: client, suspended: true }));
  assert.equal(dialog.hasAttribute('inert'), true);
  assert.equal(dialog.getAttribute('aria-hidden'), 'true');
  assert.equal(document.documentElement.classList.contains('overlay-scroll-lock'), false);
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(document.querySelector('[role="dialog"]'), dialog);

  view.rerender(createElement(Harness, { api: client, suspended: false }));
  assert.equal(view.getByRole('dialog'), dialog);
  assert.equal(document.documentElement.classList.contains('overlay-scroll-lock'), true);
  assert.equal((view.getByRole('textbox', { name: 'Package weight in ounces' }) as HTMLInputElement).value, '12.5');
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(view.queryByRole('dialog'), null);
});
