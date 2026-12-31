import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {formatEther, parseEther} from 'viem';
import {DMX_DISCOUNT_PATH, dmxDiscountLeaf} from '../../shared/ethereum/dmxDiscounts.ts';
import {DMX_MAINNET_MINT_PRICE_WEI, dmxSalePaths} from '../../shared/ethereum/dmxSale.ts';
import {DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS} from '../../shared/ethereum/dmxStripe.ts';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {root} from './mainnet-state.mjs';

const shop = 'https://mons.shop';
const salePath = '/divination_machina_x';
const cover = shop + '/dmx/vending.webp';
const configUrls = new Set(['https://api.mons.shop/ethereum/dmx-sale/mainnet/config',
  'https://mons.shop/api/ethereum/dmx-sale/mainnet/config']);
const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
export function browserEntry(html) {
  const path = html.match(/<script\b[^>]*\btype="module"[^>]*\bsrc="(\/assets\/[A-Za-z0-9._-]+\.js)"/i)?.[1];
  assert.ok(path, 'The tested storefront entry bundle is missing');
  return path;
}

function safeUrl(value) {
  try {const url = new URL(value); return url.origin + url.pathname;}
  catch {return '[invalid URL]';}
}

export function browserDiagnostic(value) {
  return String(value ?? '').replace(/https?:\/\/[^\s<>"')]+/g, safeUrl)
    .replace(/mons_(?:anon|dmx)_v1\.[A-Za-z0-9._-]+/g, '[private session]')
    .slice(0, 1000);
}

async function testedBundle(dist = resolve(root, 'dist')) {
  const bundle = browserEntry(await readFile(resolve(dist, 'index.html'), 'utf8'));
  const bytes = await readFile(resolve(dist, bundle.slice(1)));
  return {bundle, sha256: createHash('sha256').update(bytes).digest('hex')};
}

async function repoPlaywright() {
  return process.env.DMX_PLAYWRIGHT_MODULE ? import(process.env.DMX_PLAYWRIGHT_MODULE) : import('playwright');
}

async function assertUnavailableMint(page) {
  await page.getByText('Mint unavailable', {exact: true}).waitFor({state: 'visible'});
  const mint = page.locator('button[form="dmx-sale-mint"]');
  assert.equal(await mint.isVisible(), true);
  assert.equal(await mint.isEnabled(), false);
  assert.equal(await page.getByRole('button', {name: /^Mint\b/i, disabled: false}).count(), 0);
  assert.equal(await page.getByText('Soon', {exact: true}).count(), 0);
  assert.equal(await page.getByRole('button', {name: 'Notify Me', exact: true}).count(), 0);
  assert.equal(await page.getByRole('button', {name: /Checkout/}).count(), 0);
  const slider = page.getByRole('slider', {name: 'Mint quantity'});
  if (await slider.count()) assert.equal(await slider.isEnabled(), false);
}

export function mainnetRehearsalFixtures(sale = mainnetSaleRelease()) {
  assert.equal(sale.contractName, 'DMXSaleControllerV3', 'Expected DMX V3 rehearsal controller');
  const hidden = {chainId: 1, collectionAddress: sale.collection, controllerAddress: null, priceWei: '0',
    saleOpen: false, remaining: 0, maxQuantity: 15, storefrontVisible: false};
  const open = {...hidden, controllerAddress: sale.controller, priceWei: DMX_MAINNET_MINT_PRICE_WEI, saleOpen: true,
    v3: true, remaining: sale.initialCount, storefrontVisible: true,
    stripeCheckout: {enabled: true, unitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS}};

  const wallet = '0x' + '11'.repeat(20);
  const offers = ['0.08', '0.10'].map((price, tierId) => ({
    tierId, unitPriceWei: String(parseEther(price)), maxQuantity: tierId + 1, tierRemaining: tierId + 1,
    proof: [], root: dmxDiscountLeaf(1, sale.controller, tierId, wallet),
  }));
  const quote = {chainId: 1, controllerAddress: sale.controller, wallet, blockNumber: sale.initializationBlock + 1,
    blockHash: '0x' + 'ab'.repeat(32), revision: '2', allowance: 2, used: 0, globalRemaining: 3,
    remaining: open.remaining, priceWei: open.priceWei, offers};
  return {hidden, open, quote};
}

async function rehearseMainnetVisibility(browser, {hidden, open, quote}, bundle, dist = resolve(root, 'dist')) {
  const context = await browser.newContext({serviceWorkers: 'block'});
  let config = hidden;
  const initialConfig = Promise.withResolvers();
  const unexpectedActions = [];
  const subject = 'anon:1c792bc4-ffad-4e1f-8c41-e128dba0f3e9';
  try {
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const headers = {'Access-Control-Allow-Origin': shop, 'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': request.headers()['access-control-request-headers'] ?? 'Content-Type,X-Mons-CSRF'};
      const respond = value => route.fulfill({status: 200, headers, json: value});
      if (configUrls.has(url.href)) return initialConfig.promise.then(() => respond(config));
      if (url.origin === shop && url.pathname.startsWith('/api/') || url.hostname === 'api.mons.shop') {
        const path = url.pathname.replace(/^\/api(?=\/)/, '');
        if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers});
        if (request.method() === 'GET' && url.searchParams.get('wallet') === quote.wallet) {
          if (path === DMX_DISCOUNT_PATH) return respond(quote);
          if (path === dmxSalePaths(1).inventory) return respond({items: [], nextCursor: null,
            observedBlock: quote.blockNumber, observedBlockHash: quote.blockHash});
        }
        if (path === '/auth/anonymous/session' || path === '/auth/dmx/session') return respond({subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3600000});
        if (path === '/profile/state') return respond({responseMode: 'profile-state', sessionWallet: null, profile: null, shipments: null, nextCursor: null});
        if (path === '/checkout/dmx/history' || path === '/checkout/dmx/orders') return respond({orders: [], nextCursor: null});
        if (path === '/profile/reconcile') return respond({mergedStripeDeliveryOrders: 0});
        if (/^\/(?:checkout\/session|ethereum\/.*(?:confirm|prepare)|notifications\/subscribe)(?:\/|$)/.test(path)) unexpectedActions.push(path);
        return route.fulfill({status: 404, headers, json: {error: {code: 'not-found'}}});
      }
      if (readMethods.has(request.method()) && (url.origin === shop || url.href === cover)) {
        const path = url.href === cover ? '/dmx/vending.webp' : url.pathname === salePath ? '/index.html' : url.pathname;
        if (/^\/[A-Za-z0-9_./-]+$/.test(path) && !path.includes('..')) {
          return route.fulfill({path: resolve(dist, path.slice(1))}).catch(() => route.fulfill({status: 404}));
        }
      }
      if (url.hostname === 'checkout.stripe.com' || request.method() === 'POST') unexpectedActions.push(url.hostname);
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    await page.exposeFunction('dmxRehearsalRequest', method => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [quote.wallet];
      if (method === 'eth_chainId') return '0x1';
      unexpectedActions.push(method);
      throw new Error('The rehearsal wallet only supports account and chain reads.');
    });
    await page.addInitScript(() => { window.ethereum = {request: ({method}) => window.dmxRehearsalRequest(method)}; });
    page.setDefaultTimeout(35_000);
    const loaded = page.waitForResponse(response => response.url() === shop + bundle.bundle);
    await page.goto(shop + salePath, {waitUntil: 'domcontentloaded'});
    assert.equal(createHash('sha256').update(await (await loaded).body()).digest('hex'), bundle.sha256);
    const mint = page.locator('button[form="dmx-sale-mint"]');
    const checkout = page.getByRole('button', {name: /Checkout/});
    const slider = page.getByRole('slider', {name: 'Mint quantity'});
    await mint.getByText('0.13 ETH', {exact: true}).waitFor();
    await checkout.getByText('$199.00', {exact: true}).waitFor();
    assert.equal(await mint.isEnabled(), true);
    assert.equal(await checkout.isEnabled(), true);
    assert.equal(await slider.isEnabled(), true);
    initialConfig.resolve();
    await assertUnavailableMint(page);
    config = open;
    await page.getByText(`${open.remaining} left`, {exact: true}).waitFor({state: 'visible'});
    await checkout.waitFor({state: 'visible'});
    assert.equal(await mint.isEnabled(), true);
    assert.equal(await checkout.isEnabled(), true);
    const displayedTotals = [];
    for (const quantity of [1, 2]) {
      if (quantity === 2) await slider.press('ArrowRight');
      assert.equal(await slider.inputValue(), String(quantity));
      const eth = formatEther(BigInt(DMX_MAINNET_MINT_PRICE_WEI) * BigInt(quantity)) + ' ETH';
      const usd = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'}).format(DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS * quantity / 100);
      await mint.getByText(eth, {exact: true}).waitFor();
      await checkout.getByText(usd, {exact: true}).waitFor();
      displayedTotals.push({quantity, eth, usd});
    }
    await slider.press('ArrowLeft');
    await mint.getByText(displayedTotals[0].eth, {exact: true}).waitFor();
    await mint.getByText('Mint', {exact: true}).click();
    for (const row of displayedTotals) {
      if (row.quantity === 2) await slider.press('ArrowRight');
      assert.equal(await slider.inputValue(), String(row.quantity));
      const tier = quote.offers[row.quantity - 1];
      row.discountedEth = formatEther(BigInt(tier.unitPriceWei) * BigInt(row.quantity)) + ' ETH';
      await mint.and(page.getByRole('button', {
        name: `Mint with discount for ${row.discountedEth}. Regular price ${row.eth}.`, exact: true, disabled: false,
      })).waitFor();
      await checkout.getByText(row.usd, {exact: true}).waitFor();
      assert.equal(await checkout.isEnabled(), true);
    }
    await page.getByRole('button', {name: 'Highlight mint and checkout options'}).waitFor();
    config = hidden;
    await assertUnavailableMint(page);
    assert.deepEqual(unexpectedActions, [], 'The isolated transition attempted a purchase or external action');
    return {mockedStorefrontResponses: true, bundleVerified: true, initialControlsEnabled: true, hiddenVisibleHidden: true,
      displayedTotals, checkoutRequests: 0, transactionsSent: 0};
  } finally {initialConfig.resolve(); await context.close();}
}

async function runMainnetBrowserSmoke(buildDirectory) {
  const fixtures = mainnetRehearsalFixtures();
  const bundle = await testedBundle(buildDirectory);
  const {chromium} = await repoPlaywright();
  const browser = await chromium.launch({headless: true, executablePath: process.env.DMX_HEADLESS_CHROMIUM});
  try { return {bundle, transition: await rehearseMainnetVisibility(browser, fixtures, bundle, buildDirectory)}; }
  finally {await browser.close();}
}

if (import.meta.main) {
  try {
    const {values} = parseArgs({options: {'build-dir': {type: 'string', default: 'dist'}, stage: {type: 'string', default: 'rehearsal'}}});
    assert.equal(values.stage, 'rehearsal', 'Only the isolated rehearsal is available');
    const result = await runMainnetBrowserSmoke(resolve(values['build-dir']));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {console.error(browserDiagnostic(error.message)); process.exitCode = 1;}
}
