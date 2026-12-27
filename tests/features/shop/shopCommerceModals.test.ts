import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, type TestContext } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { type ComponentProps, createElement, useState } from 'react';
import { markRouteLoadsInterrupted } from '../../../src/lib/routeLoading.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
afterEach(cleanup);
after(() => dom.window.close());

const modalsUrl = new URL('../../../src/shop/ui/ShopCommerceModals.tsx', import.meta.url).href;
const shipmentUrl = new URL('../../../src/components/ShipmentForm.tsx', import.meta.url).href;
let fixtureId = 0;

async function mount(t: TestContext, failures: ('interrupted' | 'failed')[]) {
  let attempts = 0;
  const imports = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(modalsUrl) && specifier.endsWith('/ShipmentForm')) {
        return next(`${shipmentUrl}?test=${fixtureId}`, context);
      }
      if (context.parentURL?.startsWith(shipmentUrl) && specifier.endsWith('/DeliveryForm')) {
        attempts++;
        const failure = failures.shift();
        if (failure === 'interrupted') markRouteLoadsInterrupted();
        if (failure) throw new TypeError('Shipping form unavailable');
      }
      return next(specifier, context);
    },
  });
  t.after(() => imports.deregister());
  const { ShopCommerceModals } = await import(`${modalsUrl}?test=${++fixtureId}`) as typeof import('../../../src/shop/ui/ShopCommerceModals.tsx');
  type Props = ComponentProps<typeof ShopCommerceModals>;
  const ship = t.mock.fn<Props['handleShip']>(async () => {});
  function Harness({ busy = false }: { busy?: boolean }) {
    const [deliveryOpen, setOpen] = useState(false);
    const [deliveryCountryCode, setDeliveryCountryCode] = useState('US');
    return createElement('div', null,
      createElement('button', { onClick: () => setOpen(true) }, 'Ship'),
      createElement(ShopCommerceModals, {
        modals: {
          deliveryOpen, closeDelivery: () => setOpen(false), deliveryCountryCode, setDeliveryCountryCode,
          receiptTransferTarget: null, claimOpen: false, adminIrlRedeeming: false,
        } as Props['modals'],
        selection: {
          selectionSummary: '2 cards', selectedDropConfig: { itemsPerBox: 2, figureNamePrefix: 'card', dropFamily: 'mi_note_cards' },
          canShipSelected: true, deliveryCtaLabel: 'Ship cards',
        } as Props['selection'],
        activeModalLayer: deliveryOpen ? 'shipment' : null, suspended: false, walletActionBusy: busy,
        connectedWallet: PublicKey.default.toBase58(), publicKey: PublicKey.default, routeDrop: null,
        viewedProfile: { email: 'buyer@example.com' } as Props['viewedProfile'],
        pendingDeliveryItemIds: new Set<string>(), revealOverlay: null,
        handleShip: ship, handleAdminIrlRedeem: async () => {}, handleReceiptTransfer: async () => {},
        handleClaim: async () => ({ deferred: false }),
      }),
    );
  }
  const view = render(createElement(Harness), { reactStrictMode: true });
  const opener = view.getByRole('button', { name: 'Ship' });
  const open = () => { opener.focus(); fireEvent.click(opener); };
  return { view, open, opener, ship, attempts: () => attempts, busy: (busy: boolean) => view.rerender(createElement(Harness, { busy })) };
}

test('shipment loads only on open, keeps the dialog usable while loading and shares interrupted downloads across reopen', async t => {
  const { view, open, opener, attempts, busy, ship } = await mount(t, ['interrupted']);
  await act(async () => {});
  assert.equal(attempts(), 0);
  open();
  view.getByRole('dialog', { name: 'Shipment' });
  view.getByText('2 cards');
  view.getByRole('status');
  assert.equal(document.activeElement, view.getByRole('button', { name: 'Close' }));
  assert.equal(document.body.style.overflow, 'hidden');
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(document.activeElement, opener);
  assert.equal(document.body.style.overflow, '');
  assert.equal(view.queryByRole('dialog'), null);

  open();
  busy(true);
  const email = await view.findByLabelText('Email') as HTMLInputElement;
  assert.equal(attempts(), 2);
  assert.equal(email.value, 'buyer@example.com');
  const submit = view.getByRole('button', { name: 'Ship cards' }) as HTMLButtonElement;
  assert.equal(submit.disabled, true);
  fireEvent.change(email, { target: { value: 'updated@example.com' } });
  fireEvent.change(view.getByLabelText('Country'), { target: { value: 'IE' } });
  view.getByText(/International delivery: 0.24 SOL up to 2 cards/);
  fireEvent.change(view.getByLabelText('Full name'), { target: { value: 'Buyer' } });
  fireEvent.change(view.getByLabelText('Address line 1'), { target: { value: '1 Example Street' } });
  fireEvent.change(view.getByLabelText('City'), { target: { value: 'Dublin' } });
  fireEvent.submit(submit.form!);
  assert.equal(ship.mock.callCount(), 0);
  busy(false);
  assert.equal(submit.disabled, false);
  assert.equal(email.value, 'updated@example.com');
  await act(async () => { fireEvent.click(submit); });
  assert.equal(ship.mock.callCount(), 1);
  assert.equal(ship.mock.calls[0].arguments[0].countryCode, 'IE');
  assert.equal(ship.mock.calls[0].arguments[0].email, 'updated@example.com');
  fireEvent.click(view.getByRole('button', { name: 'Close' }));
  assert.equal(document.activeElement, opener);
  open();
  await view.findByLabelText('Email');
  assert.equal(attempts(), 2);
  assert.equal((view.getByLabelText('Country') as HTMLSelectElement).value, 'IE');
});

test('a failed shipment download can be retried in the same dialog or by reopening it', async t => {
  const { view, open, attempts, opener } = await mount(t, ['failed', 'failed']);
  open();
  const dialog = view.getByRole('dialog', { name: 'Shipment' });
  await view.findByRole('alert');
  const retry = view.getByRole('button', { name: 'Retry' });
  retry.focus();
  fireEvent.click(retry);
  assert.ok(dialog.contains(document.activeElement));
  view.getByRole('status');
  await view.findByRole('alert');
  assert.equal(attempts(), 2);
  assert.equal(view.getByRole('dialog'), dialog);
  view.getByText('2 cards');
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(document.activeElement, opener);
  open();
  await view.findByLabelText('Email');
  assert.equal(attempts(), 3);
  assert.equal(view.queryByRole('alert'), null);
});
