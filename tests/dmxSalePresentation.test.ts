import assert from 'node:assert/strict';
import test from 'node:test';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { dmxStripeNetwork } from '../shared/ethereum/dmxStripe.ts';
import { dmxSaleControls, dmxSaleOffer } from '../src/ethereum/dmxSalePresentation.ts';

const wallet = { ready: true, status: 'connected' } as const;
const disconnected = { ready: true, status: 'disconnected' } as const;
const runtime = {
  owner: '0x' + '1'.repeat(40), busy: false, revealing: false, recoveryNeeded: false, unitAmountCents: 20_000,
};
const config: DmxSaleConfig = {
  chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: '0x' + '2'.repeat(40),
  remaining: 10, maxQuantity: 15, saleOpen: true, storefrontVisible: true, priceWei: DMX_MAINNET_MINT_PRICE_WEI,
  stripeCheckout: { enabled: true, unitAmountCents: runtime.unitAmountCents },
};

test('initial DMX controls match the idle runtime before and after the first sale read', () => {
  for (const chainId of [1, 11155111] as const) {
    const initial = dmxSaleOffer(chainId, undefined);
    const unitAmountCents = dmxStripeNetwork(chainId).unitAmountCentsDefault;
    assert.deepEqual(dmxSaleControls(initial, wallet), dmxSaleControls(initial, wallet, { ...runtime, unitAmountCents }));
    const loaded = dmxSaleOffer(chainId, { ...config, chainId });
    assert.deepEqual(dmxSaleControls(loaded, wallet), dmxSaleControls(loaded, wallet, runtime));
  }
});

test('V3 requires connection and a reviewed selection for minting while Stripe remains independent', () => {
  const offer = dmxSaleOffer(1, { ...config, v3: true });
  const connect = dmxSaleControls(offer, disconnected, { ...runtime, owner: null });
  assert.equal(connect.mintAction, 'connect');
  assert.equal(connect.actionDisabled, false);
  assert.equal(connect.showPrice, true);
  const waiting = dmxSaleControls(offer, wallet, runtime);
  assert.equal(waiting.actionDisabled, true);
  assert.equal(waiting.checkoutDisabled, false);
  const selection = { wallet: runtime.owner, quantity: 1, regular: true };
  assert.equal(dmxSaleControls(offer, wallet, { ...runtime, offers: { selection } }).actionDisabled, false);
  assert.equal(dmxSaleControls(offer, wallet, { ...runtime, offers: { selection, review() {} } }).actionDisabled, true);
});

test('paused sales keep inventory access and recovery available without advertising new purchases', () => {
  const offer = dmxSaleOffer(1, { ...config, saleOpen: false });
  const connect = dmxSaleControls(offer, disconnected, { ...runtime, owner: null });
  const recover = dmxSaleControls(offer, wallet, { ...runtime, recoveryNeeded: true });
  assert.equal(connect.mintAction, 'connect');
  assert.equal(recover.mintAction, 'recover');
  for (const controls of [connect, recover]) {
    assert.equal(controls.disabled, true);
    assert.equal(controls.actionDisabled, false);
    assert.equal(controls.showPrice, false);
    assert.equal(controls.showPurchaseAttention, false);
    assert.equal(controls.showStripePaymentButton, false);
    assert.equal(controls.checkoutDisabled, true);
  }
  assert.equal(dmxSaleControls(offer, wallet, { ...runtime, recoveryNeeded: true, busy: true }).actionDisabled, true);
});
