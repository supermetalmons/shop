import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useEffect, useState } from 'react';
import { LABEL_PURCHASE_BODY, SHIP_FROM, SHIPSTATION_RATE } from '../../cloud/workers/api/test/profileWriteTestSupport.ts';
import type { FulfillmentShipStationLabel } from '../../shared/contracts.ts';
import { ShipStationPurchaseError } from '../../src/api/fulfillment.ts';
import { ProfileApiError } from '../../src/api/transport.ts';
import { fulfillmentClient } from '../helpers/fulfillmentClient.ts';
import { setupFrontendDom } from '../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, fireEvent, render, waitFor } = await import('@testing-library/react');
const { FulfillmentShipStationModal } = await import('../../src/fulfillment/FulfillmentShipStationModal.tsx');

const { dropId, deliveryId } = LABEL_PURCHASE_BODY;
const shipmentId = SHIPSTATION_RATE.shipment_id;

async function renderPurchaseDialog(
  t: TestContext, labelResponse: (path: string) => Response | Promise<Response>, label?: FulfillmentShipStationLabel,
) {
  const calls: string[] = [];
  const client = fulfillmentClient(t, async (input, init) => {
    const { pathname } = new URL(String(input));
    calls.push(`${init?.method} ${pathname}`);
    switch (pathname) {
      case '/v2/shipments/shipment-1': return Response.json({
        shipment_id: shipmentId, shipment_status: 'pending', ship_to: SHIP_FROM,
        packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
      });
      case '/v2/carriers': return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      case '/v2/rates': return Response.json({
        shipment_id: shipmentId, rate_request_id: 'request-1', status: 'completed', rates: [SHIPSTATION_RATE],
      });
      case '/v2/rates/rate-1': return Response.json(SHIPSTATION_RATE);
      default: return labelResponse(pathname);
    }
  }, { shipstation: { shipmentId, ...(label && { label }) } });
  const reload = async () => (await client.listFulfillmentOrders({ dropId })).orders[0];
  const initial = await reload();
  function Dialog({ corrected = false }: { corrected?: boolean }) {
    const [order, setOrder] = useState(initial);
    useEffect(() => {
      if (corrected) setOrder(current => ({ ...current, shipstationPackage: { ...current.shipstationPackage!, weight: 25 } }));
    }, [corrected]);
    return createElement(FulfillmentShipStationModal, {
      order, api: client, suspended: false, canManage: true, isCurrentScope: () => true,
      onClose: () => {}, onOrderUpdated: (_, update) => setOrder(update),
    });
  }
  const view = render(createElement(Dialog));
  t.after(() => view.unmount());
  const click = async (name: string | RegExp) => fireEvent.click(await view.findByRole('button', { name }));
  return { view, click, calls, reload, client, correctPackage: () => view.rerender(createElement(Dialog, { corrected: true })) };
}

test('staff recover an interrupted purchase, download the verified label and void it with one postage charge', async t => {
  t.mock.method(console, 'error', () => undefined);
  const pdf = 'https://labels.example/paid.pdf';
  const open = t.mock.method(dom.window, 'open', () => null);
  const reply = Promise.withResolvers<void>();
  const { view, click, calls, reload, correctPackage } = await renderPurchaseDialog(t, async pathname => {
    switch (pathname) {
      case '/v2/labels': return Response.json({ labels: [] });
      case '/v2/labels/rates/rate-1':
        await reply.promise;
        throw new Error('Lost reply after charge');
      case '/v2/labels/paid': return Response.json({
        label_id: 'paid', shipment_id: shipmentId, rate_id: 'rate-1', status: 'completed',
        tracking_number: 'PAID', carrier_code: 'usps', label_download: { pdf },
      });
      case '/v2/labels/paid/void': return Response.json({ approved: true });
      default: assert.fail(`Unexpected provider call ${pathname}`);
    }
  });
  await click('Get rates');
  await click('Review purchase');
  await click(/Confirm purchase/);
  await waitFor(() => assert.equal(calls.at(-1), 'POST /v2/labels/rates/rate-1'));
  correctPackage();
  assert.match(view.getByRole('status').textContent!, /package changed after submission/i);
  assert.equal((view.getByRole('button', { name: 'Purchasing…' }) as HTMLButtonElement).disabled, true);
  assert.equal(view.queryByRole('button', { name: /rates|review purchase|confirm purchase/i }), null);
  await act(async () => reply.resolve());
  await click('Check purchase status');
  const field = await view.findByRole('textbox', { name: 'ShipStation label ID' });
  assert.equal((await reload()).shipstationPurchaseUnknown, true);
  assert.equal(view.queryByRole('button', { name: /Confirm purchase|Download PDF|Void label/ }), null);
  assert.equal(calls.at(-1), 'POST /v2/labels/rates/rate-1');

  fireEvent.change(field, { target: { value: 'paid' } });
  await click('Confirm existing label');
  await click('Download PDF');
  assert.equal(open.mock.calls[0].arguments[0], pdf);
  const paid = await reload();
  assert.equal(paid.shipstationPurchaseUnknown, undefined);
  assert.equal(paid.shipstationLabel?.labelId, 'paid');
  assert.equal(paid.fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=PAID');

  await click('Void label');
  await click('Confirm void');
  await view.findByRole('button', { name: 'Get rates' });
  const voided = await reload();
  assert.equal(voided.shipstationLabel?.status, 'voided');
  assert.equal(voided.fulfillmentTrackingCode, undefined);
  assert.deepEqual(calls.slice(calls.indexOf('POST /v2/labels/rates/rate-1')), [
    'POST /v2/labels/rates/rate-1', 'GET /v2/labels/paid', 'PUT /v2/labels/paid/void',
  ]);
});

async function checkedErrorDialog(t: TestContext) {
  let tracking: string | undefined;
  const dialog = await renderPurchaseDialog(t, pathname => {
    const failed = { label_id: 'failed', shipment_id: shipmentId, status: 'error', tracking_number: tracking };
    switch (pathname) {
      case '/v2/labels': return Response.json({ labels: [failed] });
      case '/v2/labels/failed': return Response.json(failed);
      case '/v2/labels/rates/rate-1': return Response.json({ label_id: 'paid', shipment_id: shipmentId, status: 'completed' });
      default: assert.fail(`Unexpected provider call ${pathname}`);
    }
  }, { labelId: 'failed', shipmentId, status: 'error' });
  const { client, click, view, calls } = dialog;
  const otherTab = {
    check: () => client.getFulfillmentShipStationLabel(deliveryId, dropId),
    rates: () => client.getFulfillmentShipStationRates(deliveryId, dropId),
  };
  assert.equal((await otherTab.check()).canRetryLabel, true);
  await click('Check label status');
  await view.findByRole('button', { name: 'Get rates' });
  async function discoverTracking() {
    tracking = 'NEW';
    const result = await otherTab.rates();
    assert.equal(result.label?.trackingNumber, tracking);
    assert.deepEqual(result.rates, []);
    assert.equal(client.fixture.station().rateQuotes, undefined);
  }
  const charges = () => calls.filter(call => call.startsWith('POST /v2/labels/')).length;
  return { ...dialog, otherTab, discoverTracking, charges };
}

test('new error tracking found by another tab before rates requires a fresh check, quote and approval', async t => {
  const { view, click, calls, reload, discoverTracking, charges } = await checkedErrorDialog(t);
  await discoverTracking();
  await click('Get rates');
  await view.findByRole('button', { name: 'Check label status' });
  assert.match(view.getByRole('alert').textContent!, /Tracking NEW/);
  assert.equal(view.queryByRole('button', { name: /rates|review purchase|confirm purchase/i }), null);
  assert.equal(charges(), 0);

  await click('Check label status');
  await click('Get rates');
  await click('Review purchase');
  assert.equal(calls.filter(call => call === 'POST /v2/rates').length, 2);
  assert.equal(charges(), 0);
  await click(/Confirm purchase/);
  await view.findByRole('button', { name: 'Download PDF' });
  assert.equal((await reload()).shipstationLabel?.labelId, 'paid');
  assert.equal(charges(), 1);
});

test('identical rates refreshed by another tab cannot authorize a stale review after error tracking changes', async t => {
  t.mock.method(console, 'error', () => undefined);
  const { view, click, client, otherTab, discoverTracking, charges } = await checkedErrorDialog(t);
  await click('Get rates');
  await click('Review purchase');
  const original = client.fixture.station().rateQuotes;
  assert.deepEqual(original, [{ shipmentId, rateId: LABEL_PURCHASE_BODY.rateId, totalAmount: LABEL_PURCHASE_BODY.expectedTotal }]);
  await discoverTracking();
  assert.equal((await otherTab.check()).canRetryLabel, true);
  await otherTab.rates();
  assert.deepEqual(client.fixture.station().rateQuotes, original);

  const purchase = t.mock.method(client, 'purchaseFulfillmentShipStationLabel');
  await click(/Confirm purchase/);
  await view.findByRole('button', { name: 'Check label status' });
  assert.equal(charges(), 0);
  assert.equal(purchase.mock.callCount(), 1);
  assert.deepEqual(purchase.mock.calls[0].arguments[0].reviewedError, { shipmentId, labelId: 'failed' });
  await assert.rejects(purchase.mock.calls[0].result!, error => error instanceof ShipStationPurchaseError &&
    error.action === 'check-status' && error.cause instanceof ProfileApiError && error.cause.status === 409);
  assert.equal(view.queryByRole('button', { name: /rates|review purchase|confirm purchase/i }), null);
  await click('Check label status');
  await view.findByRole('button', { name: 'Get rates' });
  assert.match(view.getByRole('alert').textContent!, /Tracking NEW/);
  assert.equal(charges(), 0);
});
