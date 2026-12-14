import assert from 'node:assert/strict';
import test from 'node:test';
import legacy from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import v3 from '../../releases/dmx-sale-mainnet-v3/deployment.json' with {type: 'json'};
import {validDmxDiscountQuote} from '../../shared/ethereum/dmxDiscounts.ts';
import {browserDiagnostic, browserEntry, mainnetBrowserRequestPolicy, mainnetBrowserViewports,
  mainnetRehearsalFixtures, validateMainnetBrowserConfig} from './mainnet-browser-smoke.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {collection, unitPriceWei} from './mainnet-state.mjs';

const expected = {collection, controller: `0x${'22'.repeat(20)}`, apiVersionId: 'version-current',
  stripePriceVerifiedFrom: 'deployed-api-binding'};
const config = {chainId: 1, collectionAddress: collection, controllerAddress: expected.controller,
  priceWei: unitPriceWei, maxQuantity: 15, remaining: 499, saleOpen: false};

test('isolated rehearsal uses the public mainnet controller selected by the Worker', () => {
  const sale = mainnetSaleRelease();
  const {hidden, open} = mainnetRehearsalFixtures();
  validateMainnetBrowserConfig(hidden, {...expected, stage: 'prepared'});
  assert.equal(open.controllerAddress, sale.controller);
  assert.equal(open.collectionAddress, collection);
  assert.equal(!!open.v3, sale.contractName === 'DMXSaleControllerV3');
  assert.throws(() => mainnetRehearsalFixtures({...sale, contractName: 'unknown'}), /Unknown DMX/);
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

test('the legacy V2 rehearsal retains flat pricing without a wallet or discount response', () => {
  const {open, quote} = mainnetRehearsalFixtures(legacy);
  assert.equal(open.controllerAddress, legacy.controller);
  assert.equal(open.priceWei, '130000000000000000');
  assert.equal(open.hasPurchases, true);
  assert.equal(open.v3, undefined);
  assert.equal(quote, undefined);
});

test('closed browser smoke uses real desktop and mobile viewport settings', () => {
  assert.deepEqual(mainnetBrowserViewports, [
    {name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false},
    {name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true},
  ]);
});

test('browser verification requires the exact closed untouched mainnet configuration', () => {
  assert.equal(validateMainnetBrowserConfig(config, expected).stripeUnitAmountCents, 20000);
  assert.equal(validateMainnetBrowserConfig(config, expected).apiVersionId, 'version-current');
  assert.equal(validateMainnetBrowserConfig({...config, stripeCheckout: {enabled: false, unitAmountCents: 20000}}, expected).saleOpen, false);
  for (const patch of [{chainId: 11155111}, {controllerAddress: collection}, {collectionAddress: expected.controller},
    {priceWei: '1000000000000000'}, {saleOpen: true}, {remaining: 498}, {hasPurchases: true},
    {stripeCheckout: {enabled: true, unitAmountCents: 20000}}, {stripeCheckout: {enabled: false, unitAmountCents: 100}}]) {
    assert.throws(() => validateMainnetBrowserConfig({...config, ...patch}, expected), /expected closed V2/);
  }
});

test('headless smoke permits only exact empty guest bootstrap and bounded profile reads alongside GET requests', () => {
  assert.equal(mainnetBrowserRequestPolicy('GET', 'https://mons.shop/divination_machina_x'), 'allow-read');
  assert.equal(mainnetBrowserRequestPolicy('GET', 'https://api.mons.shop/ethereum/dmx-sale/mainnet/config'), 'allow-read');
  assert.equal(mainnetBrowserRequestPolicy('GET', 'https://cdn.lil.org/nft/dmx/vending.webp'), 'allow-read');
  assert.equal(mainnetBrowserRequestPolicy('POST', 'https://mons.shop/api/auth/anonymous/session', '{}'), 'allow-guest-bootstrap');
  assert.equal(mainnetBrowserRequestPolicy('POST', 'https://mons.shop/api/auth/anonymous/session', ' { } '), 'allow-guest-bootstrap');
  assert.equal(mainnetBrowserRequestPolicy('POST', 'https://mons.shop/api/profile/state', '{"shipmentsPage":{"limit":50}}'), 'allow-profile-read');
  for (const body of [undefined, '', 'null', '[]', '{"email":"test@example.com"}', '{"wallet":"other"}']) {
    assert.equal(mainnetBrowserRequestPolicy('POST', 'https://mons.shop/api/auth/anonymous/session', body), 'block-read-only-guard');
  }
  for (const body of ['{}', '{"shipmentsPage":{"limit":100}}', '{"shipmentsPage":{"limit":50,"cursor":"other"}}',
    '{"shipmentsPage":{"limit":50},"wallet":"other"}']) {
    assert.equal(mainnetBrowserRequestPolicy('POST', 'https://mons.shop/api/profile/state', body), 'block-read-only-guard');
  }
  for (const url of ['https://api.mons.shop/auth/anonymous/session', 'https://mons.shop/api/auth/anonymous/session?x=1',
    'https://example.com/api/auth/anonymous/session', 'http://mons.shop/api/auth/anonymous/session']) {
    assert.equal(mainnetBrowserRequestPolicy('POST', url, '{}'), 'block-read-only-guard');
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(mainnetBrowserRequestPolicy(method, 'https://mons.shop/api/profile/state'), 'block-read-only-guard');
    assert.equal(mainnetBrowserRequestPolicy(method, 'https://mons.shop/api/auth/anonymous/session'), 'block-read-only-guard');
  }
  for (const path of ['/api/checkout/session', '/api/notifications/subscribe', '/api/ethereum/tarot/claim',
    '/api/ethereum/tarot/prepare', '/api/ethereum/tarot/confirm', '/api/staff/auth/login', '/api/auth/verify']) {
    assert.equal(mainnetBrowserRequestPolicy('POST', 'https://mons.shop' + path), 'block-sensitive-action');
  }
  assert.equal(mainnetBrowserRequestPolicy('GET', 'https://checkout.stripe.com/c/pay/cs_live_example'), 'block-sensitive-action');
});

test('tested bundle detection accepts only a repository asset entry and diagnostics strip private query strings', () => {
  assert.equal(browserEntry('<script type="module" crossorigin src="/assets/index-example.js"></script>'), '/assets/index-example.js');
  assert.throws(() => browserEntry('<script type="module" src="https://external.example/main.js"></script>'));
  assert.throws(() => browserEntry('<script type="module" src="/assets/../../secret.js"></script>'));
  const message = browserDiagnostic('failed https://mons.shop/nfc?code=PRIVATE-CODE&tokenId=1 and mons_dmx_v1.PRIVATE-TOKEN');
  assert.doesNotMatch(message, /PRIVATE-CODE|PRIVATE-TOKEN|tokenId/);
});

test('browser smoke permits bounded mainnet order reads and rejects mutations or other request shapes', () => {
  const session = 'https://mons.shop/api/auth/dmx/session';
  const history = 'https://mons.shop/api/checkout/dmx/history';
  const orders = 'https://mons.shop/api/checkout/dmx/orders';
  assert.equal(mainnetBrowserRequestPolicy('POST', session, '{}'), 'allow-guest-bootstrap');
  for (const shipmentsPage of [{}, {limit: 50}]) {
    assert.equal(mainnetBrowserRequestPolicy('POST', history, JSON.stringify({chainId: 1, shipmentsPage})), 'allow-profile-read');
  }
  assert.equal(mainnetBrowserRequestPolicy('POST', orders, JSON.stringify({chainId: 1, sessionIds: ['cs_live_staged_browser']})), 'allow-profile-read');
  for (const [url, body] of [[session, {wallet: 'other'}], [history, {chainId: 11155111, shipmentsPage: {}}],
    [history, {chainId: 1, shipmentsPage: {limit: 100}}], [history, {chainId: 1, shipmentsPage: {}, wallet: 'other'}],
    [orders, {chainId: 1, sessionIds: ['cs_live_other']}], [orders, {chainId: 1, sessionIds: ['cs_live_staged_browser'], action: 'pay'}]]) {
    assert.equal(mainnetBrowserRequestPolicy('POST', url, JSON.stringify(body)), 'block-read-only-guard');
  }
});
