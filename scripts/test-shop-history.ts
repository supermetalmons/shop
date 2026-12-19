import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { build } from 'vite';
import { dmxStripeNetwork } from '../shared/ethereum/dmxStripe.ts';

const origin = 'https://shop.invalid';
const dropId = 'drifella_shirt';
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const markerKey = 'monsStripeCheckoutMarkers:v2';
const returnSuffix = '?keep=1&stripe_checkout=success&session_id=cs_return#inventory';
const assets = new Map<string, string>();
let shopChunk: string;
let browser: Browser;

before(async () => {
  const result = await build({ logLevel: 'error', build: { write: false } });
  assert.ok(!Array.isArray(result) && 'output' in result);
  for (const item of result.output) {
    if (item.type === 'chunk' && item.facadeModuleId?.endsWith('/src/ShopRoute.tsx')) shopChunk = '/' + item.fileName;
    if (/\.(html|js|css)$/.test(item.fileName)) {
      assets.set('/' + item.fileName, item.type === 'chunk' ? item.code : String(item.source));
    }
  }
  assert.ok(shopChunk);
  browser = await chromium.launch({ headless: true, executablePath: process.env.SHOP_HEADLESS_CHROMIUM });
});
after(async () => browser?.close());

async function shopPage(t: TestContext) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5_000);
  const gate = Promise.withResolvers<void>();
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  page.on('request', request => {
    if (request.url() === origin + '/api/checkout/session') errors.push(new Error('Unexpected checkout creation'));
  });
  t.after(async () => {
    gate.resolve();
    await page.close();
    assert.deepEqual(errors, []);
  });
  const session = { subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 };
  await page.addInitScript(session => localStorage.setItem('monsAnonymousSession:v1', JSON.stringify(session)), session);
  await page.routeWebSocket('**/*', socket => socket.close());
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (route.request().resourceType() === 'image') {
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' });
    }
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/auth/anonymous/session' || url.pathname === '/api/auth/dmx/session') return route.fulfill({ json: session });
    if (url.pathname === '/api/profile/state') return route.fulfill({ json: {
      responseMode: 'profile-state', sessionWallet: null, profile: null, shipments: null, nextCursor: null,
    } });
    if (url.pathname === '/api/profile/shipment-presence') return route.fulfill({ json: { stripeSessionIds: [], deliveries: [] } });
    if (url.pathname === '/api/profile/anonymous-stripe-delivery-history' || url.pathname === '/api/checkout/dmx/history') {
      return route.fulfill({ json: { orders: [], nextCursor: null } });
    }
    const file = url.pathname === '/' ? '/index.html' : url.pathname;
    const body = assets.get(file);
    if (!body) return route.abort();
    const contentType = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
    return route.fulfill({ body, contentType });
  });
  return { page, gate };
}

async function pendingReturn(t: TestContext, path: string, from = '/') {
  const { page, gate } = await shopPage(t);
  await page.addInitScript(({ path, from, dropId, markerKey, subject, returnSuffix }) => {
    localStorage.setItem(markerKey, JSON.stringify([{
      sessionId: 'cs_return', authSubject: subject, dropId, createdAt: Date.now(), status: 'started',
    }]));
    history.replaceState(null, '', from);
    history.pushState({ retained: true }, '', path + returnSuffix);
  }, { path, from, dropId, markerKey, subject, returnSuffix });
  await page.route(origin + shopChunk, async route => {
    await gate.promise;
    await route.fallback();
  });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.getByRole('status').waitFor();
  assert.equal(await page.getByRole('link').count(), 0);
  assert.equal(page.url(), origin + path + returnSuffix);
  return { page, release: gate.resolve };
}

for (const from of ['/', '/?stripe_checkout=cancel']) test(`Back to ${from} leaves the pending success untouched`, async t => {
  const { page, release } = await pendingReturn(t, '/', from);
  await page.evaluate(() => history.back());
  await page.waitForURL(origin + from, { waitUntil: 'domcontentloaded' });
  if (from === '/') await page.getByRole('link', { name: 'Drifella Shirt' }).waitFor();
  else await page.getByRole('status').waitFor();
  release();
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  await page.getByRole('link', { name: 'Drifella Shirt' }).waitFor();
  assert.equal(page.url(), origin + '/');
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!)[0].status, markerKey), 'started');
});

test('Back restores the catalog scroll position after Stripe recovery and a product visit', async t => {
  const { page, release } = await pendingReturn(t, '/');
  release();
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)!)[0].status === 'completed', markerKey);
  const tile = page.getByRole('link', { name: 'Drifella Shirt' });
  await tile.evaluate(link => link.scrollIntoView({ block: 'center' }));
  const scrollY = await page.evaluate(() => window.scrollY);
  assert.ok(scrollY > 0);
  await tile.click();
  await page.waitForURL(origin + '/' + dropId);
  await page.waitForFunction(() => window.scrollY === 0);
  await page.evaluate(() => history.back());
  await page.waitForURL(origin + '/?keep=1#inventory');
  await tile.waitFor();
  await page.waitForFunction(y => window.scrollY === y, scrollY);
});

const visits = [['/', '/'], ['/', '/' + dropId], ['/divination_machina_x', '/' + dropId]];
for (const [from, path] of visits) test(`Forward from ${from} recovers an unconsumed Stripe return on ${path}`, async t => {
  const { page, release } = await pendingReturn(t, path, from);
  await page.evaluate(() => history.back());
  await page.waitForURL(origin + from, { waitUntil: 'domcontentloaded' });
  const dmxReady = from === '/' ? null : page.waitForResponse(origin + '/api/auth/dmx/session');
  release();
  await dmxReady;
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  await page.evaluate(() => history.forward());
  await page.waitForURL(origin + path + '?keep=1#inventory', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)!)[0].status === 'completed', markerKey);
  await page.getByRole('link', { name: 'Go to mons.shop home' }).waitFor();
  assert.deepEqual(await page.evaluate(() => history.state), { retained: true });
});

const dmxMarkerKey = 'dmx:' + markerKey;
const orderUrl = origin + '/api/checkout/dmx/orders';
const guestUrl = origin + '/api/auth/dmx/session';

for (const chainId of [1, 11155111] as const) {
  const { dropId, stripeMode } = dmxStripeNetwork(chainId);
  const payment = 'cs_' + stripeMode + '_paid';
  const cancelled = 'cs_' + stripeMode + '_cancelled';
  const operationId = '123e4567-e89b-42d3-a456-426614174010';

  async function dmxPage(t: TestContext, delayGuest: boolean) {
    const { page, gate } = await shopPage(t);
    await page.addInitScript(({ dropId, subject, dmxMarkerKey, payment, cancelled, operationId, delayGuest }) => {
      const marker = { dropId, authSubject: subject, createdAt: Date.now(), status: 'started', quantity: 2 };
      const markers = [{ ...marker, sessionId: payment },
        ...(delayGuest ? [{ ...marker, sessionId: cancelled, operationId }] : [])];
      localStorage.setItem(dmxMarkerKey, JSON.stringify(markers));
      const path = '/' + dropId;
      history.replaceState(null, '', path + '?step=1&stripe_checkout=success&session_id=' + payment);
      if (delayGuest) history.pushState(null, '', path + '?step=2&stripe_checkout=cancel&dmx_checkout=' + operationId);
      history.pushState(null, '', path);
    }, { dropId, subject, dmxMarkerKey, payment, cancelled, operationId, delayGuest });
    if (delayGuest) await page.route(guestUrl, async route => {
      await gate.promise;
      await route.fallback();
    });
    let reads = 0;
    await page.route(orderUrl, async route => {
      const lookup = ++reads;
      if (lookup === 2) await gate.promise;
      const provisionalCardIds = lookup === 1 ? [17, 18] : [19, 20];
      await route.fulfill({ json: { orders: [{ sessionId: payment, quantity: 2, state: 'allocating', provisionalCardIds }] } });
    });
    const guest = page.waitForRequest(guestUrl);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await guest;
    const back = async (step: number) => {
      await page.evaluate(() => history.back());
      await page.waitForURL(origin + '/' + dropId + '?step=' + step, { waitUntil: 'domcontentloaded' });
    };
    return { page, back, release: gate.resolve, reads: () => reads };
  }

  test(`Back to a ${dropId} payment hides provisional cards until a fresh lookup finishes`, async t => {
    const { page, back, release, reads } = await dmxPage(t, false);
    const listedCards = page.locator('.shipments-section img.dmx-card--listed');
    await listedCards.and(page.getByAltText('Card #17')).waitFor({ state: 'attached' });
    const lookup = page.waitForRequest(orderUrl);
    await back(1);
    await lookup;
    await page.getByRole('dialog').waitFor();
    assert.equal(await listedCards.count(), 0);
    release();
    await listedCards.and(page.getByAltText('Card #19')).waitFor({ state: 'attached' });
    assert.deepEqual(await listedCards.evaluateAll(items => items.map(item => item.getAttribute('alt'))), ['Card #19', 'Card #20']);
    assert.equal(reads(), 2);
  });

  test(`Back through two ${dropId} returns retains both while guest authentication is pending`, async t => {
    const { page, back, release } = await dmxPage(t, true);
    await back(2);
    await back(1);
    const markers = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)!), dmxMarkerKey);
    const [beforePayment, beforeCancel] = await markers();
    assert.equal(beforePayment.status, 'started');
    assert.equal(beforeCancel.cancelledAt, undefined);
    release();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)!)[0].status === 'completed', dmxMarkerKey);
    const [paid, other] = await markers();
    assert.equal(paid.sessionId, payment);
    assert.equal(other.sessionId, cancelled);
    assert.ok(other.cancelledAt);
  });
}
