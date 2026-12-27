import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, type TestContext } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { type ComponentProps, createElement, useRef, useState } from 'react';
import { markRouteLoadsInterrupted } from '../../../src/lib/routeLoading.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, fireEvent, render } = await import('@testing-library/react');
afterEach(cleanup);
after(() => dom.window.close());

const modalsUrl = new URL('../../../src/shop/ui/ShopCommerceModals.tsx', import.meta.url).href;
const formsUrl = new URL('../../../src/components/ShopForms.tsx', import.meta.url).href;
let fixtureId = 0;

async function mount(t: TestContext, failures: ('interrupted' | 'failed')[]) {
  const id = ++fixtureId;
  const downloads: string[] = [];
  const imports = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(modalsUrl) && specifier.endsWith('/ShopForms')) {
        return next(`${formsUrl}?test=${id}`, context);
      }
      if (/\/(DeliveryForm|ClaimForm|ReceiptTransferForm)$/.test(specifier)) {
        downloads.push(specifier.split('/').at(-1)!);
        const failure = failures.shift();
        if (failure === 'interrupted') markRouteLoadsInterrupted();
        if (failure) throw new TypeError('Form unavailable');
      }
      return next(specifier, context);
    },
  });
  t.after(() => imports.deregister());
  const { ShopCommerceModals } = await import(`${modalsUrl}?test=${id}`) as typeof import('../../../src/shop/ui/ShopCommerceModals.tsx');
  const { loadClaimForm } = await import(`${formsUrl}?test=${id}`) as typeof import('../../../src/components/ShopForms.tsx');
  type Props = ComponentProps<typeof ShopCommerceModals>;
  const ship = t.mock.fn<Props['handleShip']>(async () => {});
  function Harness({ busy = false }: { busy?: boolean }) {
    const [activeModalLayer, setLayer] = useState<Props['activeModalLayer']>(null);
    const receiptTransferReturnFocusRef = useRef<HTMLButtonElement>(null);
    const close = () => setLayer(null);
    const [deliveryCountryCode, setDeliveryCountryCode] = useState('US');
    return createElement('div', null,
      createElement('button', { onClick: () => setLayer('shipment') }, 'Ship'),
      createElement('button', { onClick: () => setLayer('claim') }, 'Enter code'),
      createElement('button', { ref: receiptTransferReturnFocusRef, onClick: () => setLayer('transfer') }, 'Transfer'),
      createElement(ShopCommerceModals, {
        modals: {
          deliveryOpen: activeModalLayer === 'shipment', closeDelivery: close, deliveryCountryCode, setDeliveryCountryCode,
          receiptTransferTarget: activeModalLayer === 'transfer' ? { id: 'receipt', name: 'Card' } : null,
          receiptTransferReturnFocusRef, closeReceiptTransferModal: close, adminIrlRedeeming: false,
          claimOpen: activeModalLayer === 'claim', claimInitialCode: '123456', closeClaimModal: close,
        } as Props['modals'],
        selection: {
          selectionSummary: '2 cards', selectedDropConfig: { itemsPerBox: 2, figureNamePrefix: 'card', dropFamily: 'mi_note_cards' },
          canShipSelected: true, deliveryCtaLabel: 'Ship cards',
        } as Props['selection'],
        activeModalLayer, suspended: false, walletActionBusy: busy,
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
  return { view, open, opener, ship, loadClaimForm, downloads, attempts: () => downloads.length,
    busy: (busy: boolean) => view.rerender(createElement(Harness, { busy })) };
}

test('claim preloading shares the open request and a failed download retries with the original code', async t => {
  const { view, loadClaimForm, downloads, busy } = await mount(t, ['failed']);
  const opener = view.getByRole('button', { name: 'Enter code' });
  opener.focus();
  const pending = loadClaimForm();
  fireEvent.click(opener);
  const dialog = view.getByRole('dialog', { name: 'Secret Code' });
  assert.equal(document.activeElement, view.getByRole('button', { name: 'Close' }));
  view.getByRole('status');
  await view.findByRole('alert');
  assert.equal(await pending, null);
  assert.deepEqual(downloads, ['ClaimForm']);
  busy(true);
  fireEvent.click(view.getByRole('button', { name: 'Retry' }));
  const input = await view.findByDisplayValue('123456');
  assert.equal(document.activeElement, input);
  assert.equal(view.getByRole('dialog'), dialog);
  assert.ok(view.getByRole('button', { name: 'Claim' }).hasAttribute('disabled'));
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(document.activeElement, opener);
  fireEvent.click(opener);
  assert.equal(document.activeElement, view.getByDisplayValue('123456'));
  assert.deepEqual(downloads, ['ClaimForm', 'ClaimForm']);
});

test('receipt transfer offers Cancel while loading and after failure, and focuses the destination on retry', async t => {
  const { view, downloads } = await mount(t, ['failed']);
  const opener = view.getByRole('button', { name: 'Transfer' });
  opener.focus();
  fireEvent.click(opener);
  view.getByRole('dialog', { name: 'Transfer receipt: Card' });
  view.getByRole('status');
  const cancel = view.getByRole('button', { name: 'Cancel' });
  assert.equal(document.activeElement, cancel);
  fireEvent.click(cancel);
  assert.equal(document.activeElement, opener);
  fireEvent.click(opener);
  await view.findByRole('alert');
  const dialog = view.getByRole('dialog');
  view.getByRole('button', { name: 'Cancel' });
  fireEvent.click(view.getByRole('button', { name: 'Retry' }));
  const destination = await view.findByLabelText('Destination address');
  assert.equal(document.activeElement, destination);
  assert.equal(view.getByRole('dialog'), dialog);
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  assert.equal(document.activeElement, opener);
  assert.deepEqual(downloads, ['ReceiptTransferForm', 'ReceiptTransferForm']);
});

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
