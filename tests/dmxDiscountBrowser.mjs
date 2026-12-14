import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { encodeCall } from '../shared/ethereum/abi.ts';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI } from '../shared/ethereum/dmxSale.ts';
import { dmxDiscountLeaf, DMX_DISCOUNT_PATH } from '../shared/ethereum/dmxDiscounts.ts';

const origin = 'https://dmx-browser.invalid';
const path = '/divination_machina_x';
const dist = resolve(process.argv[2] || 'dist');
const output = resolve('.cache/dmx-discount-browser');
const buyer = '0x' + '1'.repeat(40);
const controller = '0x' + '2'.repeat(40);
const config = {chainId: 1, v3: true, controllerAddress: controller, collectionAddress: DMX_MAINNET_COLLECTION, storefrontVisible: true,
  saleOpen: true, maxQuantity: 15, remaining: 461, priceWei: DMX_MAINNET_MINT_PRICE_WEI,
  stripeCheckout: {enabled: true, unitAmountCents: 19900}};
const blockHash = '0x' + '3'.repeat(64);
const offer = (tierId, unitPriceWei, maxQuantity) => ({
  tierId, unitPriceWei, maxQuantity, tierRemaining: maxQuantity, proof: [], root: dmxDiscountLeaf(1, controller, tierId, buyer),
});
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';

async function check(browser, name, width, height, early = false) {
  const touch = name === 'mobile';
  const context = await browser.newContext({viewport: {width, height}, isMobile: touch, hasTouch: touch, serviceWorkers: 'block'});
  const quote = {chainId: 1, controllerAddress: controller, wallet: buyer, blockNumber: 30, blockHash, revision: '7',
    allowance: 3, used: 0, globalRemaining: 10, priceWei: config.priceWei, remaining: config.remaining,
    offers: [offer(0, '65000000000000000', 1), offer(2, '90000000000000000', 3)]};
  const errors = [], sent = [], checkouts = [];
  const runtime = early ? Promise.withResolvers() : null;
  const initialQuote = Promise.withResolvers();
  let unavailable = false;
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (runtime && url.pathname.startsWith('/assets/DmxSaleRuntime-')) await runtime.promise;
    if (url.hostname === 'api.mons.shop' || url.origin === origin && url.pathname.startsWith('/api/')) {
      const headers = {'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': request.headers()['access-control-request-headers'] ?? 'Content-Type,X-Mons-CSRF'};
      const reply = (json, status = 200) => route.fulfill({json, headers, status});
      if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers});
      const endpoint = url.pathname.replace(/^\/api\//, '/');
      if (endpoint === '/ethereum/dmx-sale/mainnet/config') return reply(config);
      if (endpoint === DMX_DISCOUNT_PATH && url.searchParams.get('wallet') === buyer) {
        await initialQuote.promise;
        return unavailable ? reply({error: {code: 'unavailable'}}, 503) : reply(quote);
      }
      if (endpoint === '/ethereum/dmx-sale/mainnet/inventory') return reply({items: [], nextCursor: null, observedBlock: 30, observedBlockHash: blockHash});
      if (endpoint === '/auth/dmx/session' || endpoint === '/auth/anonymous/session') return reply({subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});
      if (endpoint === '/profile/state') return reply({responseMode:'profile-state', sessionWallet:null, profile:null, shipments:null, nextCursor:null});
      if (endpoint === '/profile/reconcile') return reply({mergedStripeDeliveryOrders: 0});
      if (endpoint === '/checkout/dmx/history' || endpoint === '/checkout/dmx/orders') return reply({orders: [], nextCursor: null});
      if (endpoint === '/checkout/session') {
        checkouts.push({body: request.postDataJSON(), headers: request.headers()});
        return reply({id: 'cs_live_mock', url: 'https://checkout.invalid/', livemode: true});
      }
      errors.push(request.method() + ' ' + endpoint);
      return reply({}, 404);
    }
    if (url.hostname === 'checkout.invalid') return route.fulfill({body: '<p>Local Stripe fixture</p>', contentType:'text/html'});
    if (url.origin === origin && request.method() === 'GET' && /^\/[A-Za-z0-9_./-]+$/.test(url.pathname) && !url.pathname.includes('..')) {
      const file = url.pathname === path ? 'index.html' : url.pathname.slice(1);
      return route.fulfill({path: resolve(dist, file)}).catch(() => route.fulfill({status: 404}));
    }
    if (url.hostname === 'cdn.lil.org' && request.resourceType() === 'image') {
      return route.fulfill({status:200, contentType:'image/svg+xml', body:'<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="14" fill="#aaa"/></svg>'});
    }
    return route.abort('blockedbyclient');
  });
  await page.exposeFunction('dmxWalletRequest', async ({method, params}) => {
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return '0x1';
      case 'eth_getBlockByNumber': return {number: '0x1e', hash: blockHash};
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_estimateGas': return '0x30000';
      case 'eth_sendTransaction': sent.push(params[0]); return '0x' + '4'.repeat(64);
      case 'eth_getTransactionReceipt':
      case 'eth_getTransactionByHash': return null;
      default: errors.push(method); throw new Error(method);
    }
  });
  await page.addInitScript(() => { window.ethereum = {request: args => window.dmxWalletRequest(args)}; });
  const press = locator => touch ? locator.tap() : locator.click();
  const byButton = name => page.getByRole('button', {name});
  const mint = page.locator('button[form="dmx-sale-mint"]');
  const regularMint = mint.and(byButton(/^Mint\s*0\.13 ETH$/));
  const checkMintPanel = async () => {
    assert.equal(await mint.getByText('Mint', {exact: true}).isVisible(), true);
    assert.doesNotMatch(await page.locator('.mint-panel').innerText(), /discount|regular price|select \d+ at|retry|pending/i);
  };
  try {
    await page.goto(origin + path, {waitUntil: 'domcontentloaded'});
    const stock = page.getByText(`${config.remaining} left`, {exact: true});
    if (!early) await stock.waitFor();
    const lookup = page.waitForRequest(request => request.method() === 'GET' && new URL(request.url()).pathname.endsWith(DMX_DISCOUNT_PATH));
    await regularMint.press('Enter');
    if (runtime) {
      assert.equal(await stock.isVisible(), false);
      assert.equal(await mint.isDisabled(), true);
      runtime.resolve();
    }
    await lookup;
    await regularMint.waitFor();
    await checkMintPanel();
    initialQuote.resolve();
    await page.getByRole('button', {name: /Mint with discount for 0.065 ETH/, disabled: false}).waitFor();
    assert.equal(await mint.evaluate(button => button === document.activeElement), true);
    await checkMintPanel();
    await page.locator('.dmx-machine-cover').evaluate(image => image.decode());
    assert.equal(sent.length, 0);
    if (early) {
      assert.deepEqual(errors, []);
      console.log(name, 'early Mint focus passed');
      return;
    }
    await page.screenshot({path: resolve(output, name + '.png')});
    const slider = page.getByRole('slider', {name:'Mint quantity'});
    await slider.press('ArrowRight');
    await byButton(/Mint with discount for 0.18 ETH/).waitFor();
    await checkMintPanel();
    await byButton(/Checkout.*398/).waitFor();
    await page.screenshot({path: resolve(output, name + '-batch.png')});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    await slider.press('ArrowRight');
    await slider.press('ArrowRight');
    await byButton(/^Mint\s*0\.52 ETH$/).waitFor();
    await checkMintPanel();
    await slider.press('Home');
    await byButton(/Mint with discount for 0.065 ETH/).waitFor();
    quote.revision = '8';
    quote.offers.shift();
    await press(mint);
    await byButton(/Mint with discount for 0.09 ETH/).waitFor();
    assert.equal(sent.length, 0);
    unavailable = true;
    await press(mint);
    await regularMint.and(page.getByRole('button', {disabled: false})).waitFor();
    await checkMintPanel();
    assert.equal(await byButton(/Checkout.*199/).isEnabled(), true);
    assert.equal(sent.length, 0);
    unavailable = false;
    await press(regularMint);
    await byButton(/Mint with discount for 0.09 ETH/).waitFor();
    assert.equal(sent.length, 0);
    await press(byButton(/Mint with discount for 0.09 ETH/));
    await page.getByRole('dialog', {name: 'Divination Machina X vending machine'}).waitFor();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].data, encodeCall('buyDiscounted(uint256,uint256,uint256,bytes32[])',
      ['uint256', 'uint256', 'uint256', 'bytes32[]'], [1, 2, 8, []]));
    assert.equal(BigInt(sent[0].value), 90_000_000_000_000_000n);
    assert.equal(sent[0].to, controller);
    await page.reload();
    await byButton(/Mint with discount for 0.09 ETH/).waitFor();
    await checkMintPanel();
    await press(byButton(/Mint with discount for 0.09 ETH/));
    await byButton('I checked my wallet').waitFor();
    assert.equal(await mint.isDisabled(), true);
    assert.equal(sent.length, 1);
    await press(byButton(/Checkout.*199/));
    await page.getByText('Local Stripe fixture').waitFor();
    assert.equal(checkouts.length, 1);
    assert.equal(checkouts[0].body.quantity, 1);
    assert.equal(checkouts[0].headers['x-mons-dmx-unit-amount-cents'], '19900');
    assert.deepEqual(errors, []);
    console.log(name, 'passed', {width, height, mockMints: sent.length, mockCheckouts: checkouts.length});
  } catch (error) {
    console.error(name, errors, await page.locator('body').innerText().catch(() => ''));
    await page.screenshot({path:resolve(output, name + '-failure.png')}).catch(() => {});
    throw error;
  } finally {
    runtime?.resolve();
    initialQuote.resolve();
    await context.close();
  }
}

await mkdir(output, {recursive: true});
const browser = await chromium.launch({headless: true, executablePath: process.env.DMX_HEADLESS_CHROMIUM});
try {
  for (const early of [true, false]) {
    await check(browser, 'desktop', 1440, 900, early);
    await check(browser, 'mobile', 390, 844, early);
  }
} finally {
  await browser.close();
}
