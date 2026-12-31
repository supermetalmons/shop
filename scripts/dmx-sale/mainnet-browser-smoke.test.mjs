import assert from 'node:assert/strict';
import test from 'node:test';
import legacy from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import v3 from '../../releases/dmx-sale-mainnet-v3/deployment.json' with {type: 'json'};
import {validDmxDiscountQuote} from '../../shared/ethereum/dmxDiscounts.ts';
import {browserDiagnostic, browserEntry, mainnetRehearsalFixtures} from './mainnet-browser-smoke.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {collection} from './mainnet-state.mjs';

test('isolated rehearsal uses the public mainnet controller selected by the Worker', () => {
  const sale = mainnetSaleRelease();
  const {hidden, open} = mainnetRehearsalFixtures();
  assert.deepEqual(hidden, {chainId: 1, collectionAddress: collection, controllerAddress: null, priceWei: '0',
    saleOpen: false, remaining: 0, maxQuantity: 15, storefrontVisible: false});
  assert.equal(open.controllerAddress, sale.controller);
  assert.equal(open.collectionAddress, collection);
  assert.equal(open.v3, true);
  assert.throws(() => mainnetRehearsalFixtures({...sale, contractName: 'unknown'}), /Expected DMX V3/);
});

test('the V3 rehearsal uses valid wallet-specific tiers and flat Stripe pricing', () => {
  const {open, quote} = mainnetRehearsalFixtures(v3);
  assert.deepEqual(open.stripeCheckout, {enabled: true, unitAmountCents: 19900});
  assert.equal(open.v3, true);
  assert.equal(Object.hasOwn(open, 'hasPurchases'), false);
  assert.equal(quote.globalRemaining, 3);
  assert.equal(validDmxDiscountQuote(quote, open, quote.wallet), true);
  assert.equal(validDmxDiscountQuote({...quote, globalRemaining: 1}, open, quote.wallet), false);
  assert.equal(validDmxDiscountQuote(quote, {...open, controllerAddress: legacy.controller}, quote.wallet), false);
  assert.deepEqual(quote.offers.map(({maxQuantity, unitPriceWei}) => [maxQuantity, unitPriceWei]),
    [[1, '80000000000000000'], [2, '100000000000000000']]);
});

test('tested bundle detection accepts only a repository asset entry and diagnostics strip private query strings', () => {
  assert.equal(browserEntry('<script type="module" crossorigin src="/assets/index-example.js"></script>'), '/assets/index-example.js');
  assert.throws(() => browserEntry('<script type="module" src="https://external.example/main.js"></script>'));
  assert.throws(() => browserEntry('<script type="module" src="/assets/../../secret.js"></script>'));
  const message = browserDiagnostic('failed https://mons.shop/nfc?code=PRIVATE-CODE&tokenId=1 and mons_dmx_v1.PRIVATE-TOKEN');
  assert.doesNotMatch(message, /PRIVATE-CODE|PRIVATE-TOKEN|tokenId/);
});
