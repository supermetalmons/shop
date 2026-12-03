import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { exerciseVending, installMockWallet, vendingDialog } from './vending-browser-checks.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const localMedia = process.argv.includes('--local-media');
const output = resolve(root, '.cache/dmx-stripe-browser-smoke', localMedia ? 'local-media' : '.');
const dropId = 'divination_machina_x_testnet';
const path = `/${dropId}`;
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const sessionId = 'cs_test_local_browser_smoke';
const mockCheckoutUrl = 'https://dmx-checkout-smoke.invalid/';
const cardIds = [2, 41, 777];
const config = {chainId: 11155111, collectionAddress: `0x${'11'.repeat(20)}`,
  controllerAddress: `0x${'22'.repeat(20)}`, remaining: 100, saleOpen: true,
  priceWei: '1000000000000000', maxQuantity: 15, stripeCheckout: {enabled: true, unitAmountCents: 100}};

await mkdir(output, {recursive: true});
const server = await createServer({root, configFile: resolve(root, 'vite.config.ts'), logLevel: 'error',
  server: {host: '127.0.0.1', hmr: false}});
let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({headless: true, executablePath: process.env.DMX_HEADLESS_CHROMIUM});
  const results = [];
  for (const [name, viewport] of [['desktop', {width: 1280, height: 960}], ['mobile', {width: 390, height: 844}]]) {
    const context = await browser.newContext({viewport, isMobile: name === 'mobile', hasTouch: name === 'mobile',
      deviceScaleFactor: 1, serviceWorkers: 'block'});
    let phase = 'empty';
    const allocation = Promise.withResolvers();
    const allowCabinetRetry = Promise.withResolvers();
    let cabinetFailed = false;
    let walletCards = [];
    const checkoutRequests = [];
    const unknownApiRequests = [];
    const pageErrors = [];
    const delivery = {dropId, deliveryId: 42, stripeCheckoutSessionId: sessionId, status: 'ready_to_ship',
      fulfillmentStatus: 'Preparing', createdAt: 1796200000000, items: cardIds.map(refId => ({kind: 'dude', refId}))};
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const local = url.origin === origin;
      const api = url.hostname === 'api.mons.shop' || local && url.pathname.startsWith('/api/');
      const headers = {'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true',
        'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'Content-Type,X-Mons-CSRF,X-Mons-Checkout-Operation-Id,X-Mons-DMX-Guest-Subject,X-Mons-DMX-Unit-Amount-Cents'};
      const respond = value => route.fulfill({status: 200, contentType: 'application/json', headers, body: JSON.stringify(value)});
      if (api) {
        if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers});
        const endpoint = url.pathname.replace(/^\/api(?=\/)/, '');
        if (endpoint === '/ethereum/dmx-sale/config') return respond(config);
        if (endpoint === '/ethereum/dmx-sale/inventory') return respond({items: walletCards.map(tokenId => ({tokenId})),
          nextCursor: null, observedBlock: 33, observedBlockHash: '0x' + '55'.repeat(32)});
        if (endpoint === '/auth/anonymous/session' || endpoint === '/auth/dmx/session') return respond({subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});
        if (endpoint === '/profile/state') return respond({responseMode: 'profile-state', sessionWallet: null, profile: null, shipments: null, nextCursor: null});
        if (endpoint === '/profile/reconcile') return respond({mergedStripeDeliveryOrders: 0});
        if (endpoint === '/checkout/dmx/history') return respond({orders: phase === 'ready' ? [delivery] : [], nextCursor: null});
        if (endpoint === '/checkout/dmx/orders') {
          if (phase === 'allocating') await allocation.promise;
          return respond({orders: phase === 'empty' ? [] : [{sessionId, quantity: 3,
            state: phase === 'ready' ? 'ready_to_ship' : 'allocating', ...(phase === 'ready' ? {delivery} : {provisionalCardIds: cardIds})}]});
        }
        if (endpoint === '/checkout/session') {
          checkoutRequests.push({body: request.postDataJSON(), headers: request.headers()});
          return respond({id: sessionId, url: mockCheckoutUrl, livemode: false});
        }
        unknownApiRequests.push(`${request.method()} ${endpoint}`);
        return route.fulfill({status: 404, contentType: 'application/json', headers,
          body: JSON.stringify({ok: false, error: {code: 'not-found', message: 'Unmocked local smoke endpoint'}})});
      }
      if (url.href === mockCheckoutUrl) return route.fulfill({status: 200,
        contentType: 'text/html', body: '<!doctype html><title>Mock Stripe checkout</title><p>Local checkout interception only.</p>'});
      if (local && url.pathname === '/dmx/vending.webp') {
        if (!cabinetFailed) {
          cabinetFailed = true;
          return route.abort('failed');
        }
        if (url.searchParams.has('retry')) await allowCabinetRetry.promise;
      }
      if (local && ['GET', 'HEAD'].includes(request.method())) return route.continue();
      if (['cdn.lil.org', 'cdn.mons.shop'].includes(url.hostname) && ['GET', 'HEAD'].includes(request.method())) {
        if (localMedia) {
          const [width, height] = /^\/nft\/dmx\/cards\/\d+\.webp$/.test(url.pathname) ? [1065, 1690] : [20, 30];
          return route.fulfill({contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#ccc"/></svg>`});
        }
        return route.continue();
      }
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(30_000);
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      await page.goto(origin + path, {waitUntil: 'domcontentloaded'});
      const checkout = page.getByRole('button', {name: /Checkout/});
      await checkout.waitFor({state: 'visible', timeout: 60_000});
      assert.equal(await page.evaluate(() => window.ethereum === undefined), true);
      const mint = page.locator('button[form="dmx-sale-mint"]');
      assert.equal(await mint.isVisible(), true);
      const slider = page.getByRole('slider', {name: 'Mint quantity'});
      const preview = page.getByRole('button', {name: 'Highlight mint and checkout options'});
      const pressPreview = target => name === 'mobile' ? target.tap() : target.click();
      const coins = preview.locator('.dmx-coin');
      const coinPositions = () => coins.evaluateAll(images => images.map(image => {
        const {x, y, width, height} = image.getBoundingClientRect();
        return {x, y, width, height};
      }));
      await slider.press('End');
      const stack = await coinPositions();
      const rowSize = stack.findIndex(coin => coin.y < stack[0].y - stack[0].height / 2);
      assert.ok(rowSize > 0 && rowSize <= 5);
      if (name === 'desktop') assert.equal(rowSize, 5);
      await slider.fill(String(rowSize));
      const bottomRow = await coinPositions();
      await slider.fill(String(rowSize + 1));
      const twoRows = await coinPositions();
      assert.deepEqual(twoRows.slice(0, rowSize), bottomRow);
      assert.ok(twoRows[rowSize].y < bottomRow[0].y - bottomRow[0].height / 2);
      await page.waitForFunction(() => {
        const cabinet = document.querySelector('.dmx-machine-cover');
        return cabinet && !cabinet.naturalWidth && (cabinet.complete || cabinet.src.includes('?retry='));
      });
      const flash = '.mint-panel__action-attention';
      const pauseFlash = await page.addStyleTag({content: `${flash} { animation-play-state: paused !important; }`});
      await pressPreview(preview);
      await mint.locator(flash).waitFor();
      const previousFlash = await checkout.locator(flash).elementHandle();
      await pressPreview(coins.last());
      await previousFlash.waitForElementState('hidden');
      await checkout.locator(flash).waitFor();
      assert.equal(await page.locator(flash).count(), 2);
      assert.equal(await previousFlash.evaluate(element => element.isConnected), false);
      assert.equal(checkoutRequests.length, 0);
      assert.equal(await vendingDialog(page).count(), 0);
      await pauseFlash.evaluate(style => style.remove());
      allowCabinetRetry.resolve();
      await page.locator(flash).first().waitFor({state: 'detached'});
      await slider.press('Home');
      await slider.press('ArrowRight');
      await slider.press('ArrowRight');
      assert.equal(await slider.inputValue(), '3');
      await checkout.getByText('$3.00', {exact: true}).waitFor();
      await mint.getByText('0.003 ETH', {exact: true}).waitFor();
      assert.equal(await checkout.isEnabled(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
      await page.waitForFunction(() => {
        const cabinet = document.querySelector('.dmx-machine-cover');
        return cabinet?.currentSrc.includes('/dmx/vending.webp?retry=') && cabinet.complete && cabinet.naturalWidth > 0;
      }, undefined, {timeout: 30_000});
      await page.screenshot({path: resolve(output, `${name}-mint.png`), fullPage: true});
      console.log(JSON.stringify({viewport: name, stage: 'mint-controls-verified'}));
      await checkout.click();
      await page.waitForURL(mockCheckoutUrl);
      assert.equal(checkoutRequests.length, 1);
      const operationId = checkoutRequests[0].headers['x-mons-checkout-operation-id'];
      assert.match(operationId ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      const returnUrl = `${origin}${path}?dmx_checkout=${operationId}`;
      assert.deepEqual(checkoutRequests[0].body, {dropId, quantity: 3, returnUrl});
      assert.equal(checkoutRequests[0].headers.authorization, undefined);
      assert.equal(checkoutRequests[0].headers['x-mons-dmx-guest-subject'], subject);
      assert.equal(checkoutRequests[0].headers['x-mons-dmx-unit-amount-cents'], '100');
      phase = 'allocating';
      await page.goto(`${returnUrl}&stripe_checkout=success&session_id=${sessionId}`, {waitUntil: 'domcontentloaded'});
      await exerciseVending(page, cardIds, 1, allocation.resolve);
      const shipments = page.getByRole('region', {name: 'Shipments', exact: true});
      const inspectShipmentCard = async (status, id) => {
        await shipments.getByText(status, {exact: true}).waitFor();
        const card = shipments.getByRole('img', {name: `Card #${id}`, exact: true});
        const origin = await card.boundingBox();
        assert.ok(origin);
        const checkoutCount = checkoutRequests.length;
        const previousUrl = page.url();
        const quantity = await slider.inputValue();
        await pressPreview(card);
        const viewer = page.getByRole('dialog', {name: `Card #${id} viewer`, exact: true});
        await viewer.waitFor();
        assert.equal(await viewer.evaluate(element => element.classList.contains('receipt-viewer-overlay--shipment-figure')), true);
        const closeup = viewer.getByRole('img', {name: `Card #${id}`, exact: true});
        await closeup.waitFor();
        assert.equal(await closeup.getAttribute('src'), `https://cdn.lil.org/nft/dmx/cards/${id}.webp`);
        assert.equal(await closeup.evaluate(element => element.classList.contains('dmx-card--closeup')), true);
        await page.waitForFunction(({id, width}) => {
          const image = document.querySelector(`img.dmx-card--closeup[alt="Card #${id}"]`);
          return image?.complete && image.naturalWidth > 0 && image.getBoundingClientRect().width > width * 2;
        }, {id, width: origin.width});
        assert.equal(await page.getByRole('dialog').count(), 1);
        await page.screenshot({path: resolve(output, `${name}-${status.toLowerCase()}-preview.png`)});
        await pressPreview(closeup);
        await viewer.waitFor({state: 'detached'});
        assert.equal(await page.getByRole('dialog').count(), 0);
        assert.equal(await page.evaluate(() => window.ethereum === undefined), true);
        assert.equal(checkoutRequests.length, checkoutCount);
        assert.equal(page.url(), previousUrl);
        assert.equal(await slider.inputValue(), quantity);
        await card.waitFor();
      };
      await shipments.getByText('Processing', {exact: true}).waitFor();
      assert.equal(await shipments.count(), 1);
      assert.equal(await shipments.locator('.delivery-row').count(), 1);
      assert.equal(await shipments.locator('.delivery-row__title').textContent(), 'Divination Machina X');
      for (const id of cardIds) await shipments.getByRole('img', {name: `Card #${id}`, exact: true}).waitFor();
      assert.equal(await shipments.getByRole('img').count(), cardIds.length);
      assert.equal(await shipments.getByText('Preparing', {exact: true}).count(), 0);
      assert.equal(new URL(page.url()).search, '');
      await inspectShipmentCard('Processing', cardIds[0]);
      phase = 'ready';
      await page.goto(`${returnUrl}&stripe_checkout=success&session_id=${sessionId}`, {waitUntil: 'domcontentloaded'});
      await vendingDialog(page).waitFor();
      await page.reload({waitUntil: 'domcontentloaded'});
      await shipments.getByText('Preparing', {exact: true}).waitFor();
      assert.equal(await vendingDialog(page).count(), 0);
      assert.equal(await shipments.count(), 1);
      assert.equal(await shipments.locator('.delivery-row').count(), 1);
      assert.equal(await shipments.locator('.delivery-row__title').textContent(), 'Divination Machina X');
      assert.equal(await shipments.getByText('Processing', {exact: true}).count(), 0);
      for (const id of cardIds) await shipments.getByRole('img', {name: `Card #${id}`, exact: true}).waitFor();
      assert.equal(await shipments.getByRole('img').count(), cardIds.length);
      await inspectShipmentCard('Preparing', cardIds.at(-1));
      assert.equal(await page.getByRole('button', {name: /claim|secret/i}).count(), 0);
      assert.equal(await page.locator('a[href*="/nfc"], a[href*="/claim"]').count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
      await page.waitForFunction(ids => ids.every(id => [...document.images].some(image =>
        image.currentSrc.endsWith(`/dmx/cards/${id}.webp`) && image.complete && image.naturalWidth > 0)), cardIds, {timeout: 30_000});
      await page.screenshot({path: resolve(output, `${name}-orders.png`), fullPage: true});
      const nativeIds = [63, 27];
      const wallet = await installMockWallet(page, config, nativeIds);
      await page.reload({waitUntil: 'domcontentloaded'});
      await slider.press('Home');
      await slider.press('ArrowRight');
      await mint.click();
      await exerciseVending(page, nativeIds, nativeIds.length, () => { walletCards = nativeIds; wallet.mine(); });
      assert.equal(wallet.sent.length, 1);
      assert.deepEqual(unknownApiRequests, []);
      assert.deepEqual(pageErrors, []);
      results.push({viewport: name, width: viewport.width, walletProvider: false, mockWalletMints: wallet.sent.length, quantity: 3,
        stripeTotal: '$3.00', nativeTotal: '0.003 ETH', mockCheckouts: checkoutRequests.length,
        originalCardIds: cardIds, walletMintCardIds: nativeIds, duplicateOrders: false, claimControls: false,
        shipmentPreviews: ['Processing', 'Preparing'],
        screenshots: [`${name}-mint.png`, `${name}-orders.png`, `${name}-processing-preview.png`, `${name}-preparing-preview.png`]});
    } catch (error) {
      await page.screenshot({path: resolve(output, `${name}-failure.png`), fullPage: true}).catch(() => {});
      console.error(JSON.stringify({viewport: name, unknownApiRequests, pageErrors}));
      throw error;
    } finally {
      allowCabinetRetry.resolve();
      await context.close();
    }
  }
  const evidence = {checkedAt: new Date().toISOString(), mode: 'local-vite-mocked-api', media: localMedia ? 'fixture' : 'cdn', liveMutations: 0, results};
  await writeFile(resolve(output, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({output, ...evidence}, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
