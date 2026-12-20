import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, devices, type Browser, type Locator } from 'playwright';
import { build } from 'vite';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI } from '../shared/ethereum/dmxSale.ts';
import { DMX_STRIPE_QUOTE_HEADER, dmxStripeNetwork } from '../shared/ethereum/dmxStripe.ts';
import { resolveTarotConfig, tarotReceiptTokenId, TAROT_API_PATHS } from '../shared/ethereum/tarot.ts';

const origin = 'https://shop.invalid';
const dropId = 'drifella_shirt';
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const markerKey = 'monsStripeCheckoutMarkers:v2';
const returnSuffix = '?keep=1&stripe_checkout=success&session_id=cs_return#inventory';
const assets = new Map<string, string>();
let shopChunk: string;
let claimChunk: string;
let entryChunk: string;
let browser: Browser;

before(async () => {
  const result = await build({ logLevel: 'error', build: { write: false } });
  assert.ok(!Array.isArray(result) && 'output' in result);
  for (const item of result.output) {
    if (item.type === 'chunk' && item.facadeModuleId?.endsWith('/src/ShopRoute.tsx')) shopChunk = '/' + item.fileName;
    if (item.type === 'chunk' && item.facadeModuleId?.endsWith('/components/TarotClaimRuntime.tsx')) claimChunk = '/' + item.fileName;
    if (item.type === 'chunk' && item.isEntry) entryChunk = '/' + item.fileName;
    if (/\.(html|js|css)$/.test(item.fileName)) {
      assets.set('/' + item.fileName, item.type === 'chunk' ? item.code : String(item.source));
    }
  }
  assert.ok(shopChunk);
  assert.ok(entryChunk);
  browser = await chromium.launch({ headless: true, executablePath: process.env.SHOP_HEADLESS_CHROMIUM });
});
after(async () => browser?.close());

async function shopPage(t: TestContext, mobile = false) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    ...(mobile && { userAgent: devices['Pixel 7'].userAgent, isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  t.after(async () => {
    await context.close();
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
    if (url.pathname === '/api/checkout/session') errors.push(new Error('Unexpected checkout creation'));
    if (url.pathname === '/api/auth/anonymous/session' || url.pathname === '/api/auth/dmx/session') return route.fulfill({ json: session });
    if (url.pathname === '/api/profile/state') return route.fulfill({ json: {
      responseMode: 'profile-state', sessionWallet: null, profile: null, shipments: null, nextCursor: null,
    } });
    if (url.pathname === '/api/profile/shipment-presence') return route.fulfill({ json: { stripeSessionIds: [], deliveries: [] } });
    if (url.pathname === '/api/profile/anonymous-stripe-delivery-history' || url.pathname === '/api/checkout/dmx/history') {
      return route.fulfill({ json: { orders: [], nextCursor: null } });
    }
    const file = route.request().resourceType() === 'document' ? '/index.html' : url.pathname;
    const body = assets.get(file);
    if (!body) return route.abort();
    const contentType = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
    return route.fulfill({ body, contentType });
  });
  const hold = async (chunk: string) => {
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    await page.route(origin + chunk, async route => {
      await gate.promise;
      await route.fallback();
    });
    return gate.resolve;
  };
  return { page, hold };
}

test('the catalog works before the entry script arrives and hydrates in place while the wallet starts', async t => {
  const { page, hold } = await shopPage(t);
  const start = await hold(entryChunk);
  const loadShop = await hold(shopChunk);
  let sessions = 0;
  page.on('request', request => { if (request.url() === origin + '/api/auth/anonymous/session') sessions++; });
  await page.goto(origin, { waitUntil: 'commit' });
  const tile = page.getByRole('link', { name: 'Mi Note Cards' });
  await tile.waitFor();
  assert.equal(await page.locator('.drops-panel__tile').count(), 9);
  const brand = page.locator('.top--fixed .brand__home-link');
  assert.ok(await brand.isVisible());
  const logo = await brand.elementHandle();
  const bounds = await brand.boundingBox();
  assert.ok(await brand.evaluate(link => Boolean(link.closest('[inert]'))));
  await tile.focus();
  const original = await tile.elementHandle();
  const session = page.waitForResponse(origin + '/api/auth/anonymous/session');
  const eagerShop = page.waitForRequest(origin + shopChunk);
  start();
  await Promise.all([session, eagerShop]);
  assert.equal(await logo.evaluate(link => link.isConnected && !link.closest('[inert]')), true);
  assert.deepEqual(await brand.boundingBox(), bounds);
  assert.equal(await page.getByRole('button', { name: 'Wallet' }).count(), 0);
  loadShop();
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  assert.equal(await original.evaluate(link => link === document.activeElement && link.isConnected), true);
  assert.equal(sessions, 1);
});

for (const mobile of [false, true]) {
  test(`a ${mobile ? 'tap' : 'click'} on the logo before hydration cannot open a tile underneath`, async t => {
    const { page, hold } = await shopPage(t, mobile);
    const start = await hold(entryChunk);
    await page.goto(origin, { waitUntil: 'commit' });
    const { x, y } = await page.locator('.top--fixed .brand-icon').evaluate(icon => {
      window.scrollTo(0, 200);
      const rect = icon.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    if (mobile) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    start();
    const home = page.getByRole('link', { name: 'Go to mons.shop home' });
    await home.waitFor();
    assert.equal(page.url(), origin + '/');
    assert.equal(await page.evaluate(() => window.scrollY), 200);
    await home.click();
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  });
}

async function staticCatalog(t: TestContext) {
  const { page, hold } = await shopPage(t);
  const start = await hold(entryChunk);
  await page.goto(origin, { waitUntil: 'commit' });
  const tile = page.getByRole('link', { name: 'Drifella Shirt' });
  await tile.evaluate(link => link.scrollIntoView({ block: 'center' }));
  const scrollY = await page.evaluate(() => window.scrollY);
  assert.ok(scrollY > 0);
  return { page, start, tile, scrollY };
}

for (const via of ['header', 'Back', 'Back then Forward']) {
  test(`a native catalog click before hydration restores scroll via ${via}`, async t => {
    const { page, start, tile, scrollY } = await staticCatalog(t);
    await tile.click();
    await page.waitForURL(origin + '/' + dropId, { waitUntil: 'commit' });
    start();
    const home = page.getByRole('link', { name: 'Go to mons.shop home' });
    await home.waitFor();
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    if (via !== 'header') {
      await page.goBack();
      await tile.waitFor();
      await page.waitForFunction(y => window.scrollY === y, scrollY);
      if (via === 'Back then Forward') await page.goForward();
    }
    if (via !== 'Back') await home.click();
    await tile.waitFor();
    await page.getByRole('button', { name: 'Wallet' }).waitFor();
    await page.waitForFunction(y => window.scrollY === y, scrollY);

    await page.goto(origin + '/' + dropId);
    await home.click();
    await tile.waitFor();
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  });
}

test('reopening and reloading a product restores the most recent catalog position', async t => {
  const { page, start, tile, scrollY } = await staticCatalog(t);
  await tile.click();
  await page.waitForURL(origin + '/' + dropId, { waitUntil: 'commit' });
  start();
  const home = page.getByRole('link', { name: 'Go to mons.shop home' });
  await home.click();
  await page.waitForFunction(y => window.scrollY === y, scrollY);
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  assert.equal(await page.evaluate(() => history.state?.catalogScroll), undefined);
  await tile.hover();
  const latest = await tile.evaluate(link => {
    link.scrollIntoView({ block: 'end' });
    return window.scrollY;
  });
  assert.ok(latest > 0 && latest < scrollY);
  await tile.click();
  await page.waitForURL(origin + '/' + dropId);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await home.click();
  await tile.waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), latest);
});

test('modified clicks and targeted links leave the static catalog untouched', async t => {
  const { tile } = await staticCatalog(t);
  assert.ok(await tile.evaluate(link => {
    const before = JSON.stringify(sessionStorage);
    let native = true;
    window.addEventListener('click', event => {
      native &&= !event.defaultPrevented;
      event.preventDefault();
    });
    for (const mouse of [{ button: 1 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...mouse }));
    }
    link.setAttribute('target', '_blank');
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    link.removeAttribute('target');
    return native && JSON.stringify(sessionStorage) === before;
  }));
});

for (const selector of ['.mi-note-pack__actions', '.drif-page']) {
  test(`a failed ${selector} stylesheet recovers before the shop enables its viewers`, async t => {
    const { page } = await shopPage(t);
    const stylesheet = [...assets].find(([file, css]) => file.endsWith('.css') && css.includes(selector));
    assert.ok(stylesheet);
    let requests = 0;
    await page.route(origin + stylesheet[0], route => ++requests === 1 ? route.abort() : route.fallback());
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Wallet' }).waitFor();
    assert.equal(requests, 2);
    assert.deepEqual(await page.evaluate(() => {
      const pack = document.createElement('div');
      const card = document.createElement('div');
      pack.className = 'mi-note-pack__stage';
      card.className = 'drif-effect-card__translater';
      document.body.append(pack, card);
      const styles = [getComputedStyle(pack).position, getComputedStyle(card).display];
      pack.remove();
      card.remove();
      return styles;
    }), ['absolute', 'grid']);
  });
}

test('a guest resolved during the first home render restores completed Stripe orders', async t => {
  const { page } = await shopPage(t);
  await page.addInitScript(({ markerKey, dropId }) => {
    const subject = 'anon:123e4567-e89b-42d3-a456-426614174001';
    localStorage.setItem(markerKey, JSON.stringify([{
      sessionId: 'cs_home', authSubject: subject, dropId,
      createdAt: Date.now(), completedAt: Date.now(), status: 'completed',
    }]));
    const session = Promise.withResolvers<Response>();
    const fetch = window.fetch;
    window.fetch = (...args) => args[0] === '/api/auth/anonymous/session' ? session.promise : fetch(...args);
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === markerKey) {
        Storage.prototype.getItem = getItem;
        session.resolve(Response.json({ subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000 }));
      }
      return getItem.call(this, key);
    };
  }, { markerKey, dropId });
  let profiles = 0;
  page.on('request', request => { if (request.url() === origin + '/api/profile/state') profiles++; });
  await page.route(origin + '/api/profile/anonymous-stripe-delivery-history', route => route.fulfill({ json: {
    orders: [{ dropId, deliveryId: 1, stripeCheckoutSessionId: 'cs_home', status: 'processing', items: [] }],
    nextCursor: null,
  } }));
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('.delivery-list').getByText('Drifella Shirt').waitFor();
  assert.equal(profiles, 1);
});

test('a guest change in another tab during startup restores the new guest’s Stripe history', async t => {
  const { page, hold } = await shopPage(t);
  const loadShop = await hold(shopChunk);
  const key = 'monsAnonymousSession:v1';
  const original = { subject, refreshedAt: Date.now() - 60_000, expiresAt: Date.now() + 3_600_000 };
  const replacement = { ...original, subject: 'anon:123e4567-e89b-42d3-a456-426614174001' };
  let sessions = 0;
  await page.route(origin + '/api/auth/anonymous/session', route =>
    route.fulfill({ json: ++sessions === 1 ? original : replacement }));
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(({ key, original }) =>
    JSON.parse(localStorage.getItem(key)!).refreshedAt === original.refreshedAt, { key, original });

  const other = await page.context().newPage();
  await other.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await other.goto(origin);
  await other.evaluate(({ key, replacement, markerKey, dropId }) => {
    localStorage.setItem(key, JSON.stringify(replacement));
    localStorage.setItem(markerKey, JSON.stringify([{
      sessionId: 'cs_other', authSubject: replacement.subject, dropId,
      createdAt: Date.now(), completedAt: Date.now(), status: 'completed',
    }]));
  }, { key, replacement, markerKey, dropId });
  await other.close();
  const history = page.waitForResponse(origin + '/api/profile/anonymous-stripe-delivery-history');
  loadShop();
  await history;
  assert.equal(sessions, 2);
});

for (const [path, name, mobile] of [
  ['/mi_note_cards', 'Mi Note Cards', false],
  ['/divination_machina_x', 'Divination Machina X', true],
  ['/little_swag_hoodies', 'Little Swag Hoodies', true],
  ['/card_nft_2', 'Card NFT 2', true],
  ['/little_swag_boxes', 'Little Swag Boxes', false],
  ['/poncho_drifella', 'Poncho Drifella', false],
] as const) {
  test(`${path} looks the same before the wallet loads and accepts no early input`, async t => {
    const { page, hold } = await shopPage(t, mobile);
    const loadShop = await hold(shopChunk);
    await page.route('**/ethereum/dmx-sale/mainnet/config', () => {});
    await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
    const panel = page.locator('.mint-panel');
    await panel.waitFor();
    assert.equal(await panel.locator('.mint-panel__drop-name').textContent(), name);
    assert.equal(await page.locator('.drops-panel').count(), 0);
    const preview = panel.locator('.mint-panel__preview img').first();
    const image = await preview.getAttribute('src');
    assert.ok(image);
    assert.equal(await page.locator('link[rel="preload"][as="image"]').first().getAttribute('href'), image);
    const controls = panel.locator('button, input, a');
    const appearance = () => controls.evaluateAll(nodes => nodes.map(node => {
      const style = getComputedStyle(node);
      return {
        label: node.getAttribute('aria-label'), text: node.textContent, disabled: node.matches(':disabled'),
        bounds: node.getBoundingClientRect().toJSON(), color: style.color, background: style.backgroundColor,
        opacity: style.opacity, border: style.border, font: style.font,
      };
    }));
    assert.ok(await controls.count() > 0);
    assert.equal(await controls.evaluateAll(nodes => nodes.every(node => {
      (node as HTMLElement).focus();
      const rect = node.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return document.activeElement !== node && !node.contains(hit);
    })), true);
    const initial = await appearance();
    const bounds = await preview.boundingBox();
    loadShop();
    await page.getByRole('button', { name: 'Wallet' }).waitFor();
    assert.equal(await panel.evaluate(node => node.closest('[inert]') === null), true);
    assert.deepEqual(await appearance(), initial);
    assert.equal(await preview.getAttribute('src'), image);
    assert.deepEqual(await preview.boundingBox(), bounds);
    assert.ok(await controls.evaluateAll(nodes => nodes.some(node => {
      (node as HTMLElement).focus();
      return document.activeElement === node;
    })));
  });
}

test('a cold NFC scan keeps its artwork and unsaved code through a failed claim download', async t => {
  const { page, hold } = await shopPage(t, true);
  assert.ok(claimChunk);
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('mons.shop.tarot.claim:')) throw new DOMException('Storage unavailable', 'QuotaExceededError');
      setItem.call(this, key, value);
    };
  });
  let attempts = 0;
  await page.route(origin + claimChunk, route => ++attempts === 1 ? route.abort() : route.fallback());
  const loadClaim = await hold(claimChunk);
  const config = resolveTarotConfig({ testnet: true, enabled: true, contractAddress: '0x' + '2'.repeat(40) });
  await page.route(origin + '/api' + TAROT_API_PATHS.status, route => route.fulfill({ json: {
    config, tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), claimed: false,
    observedBlock: 10, observedTimestamp: 1, blockHash: '0x' + 'b'.repeat(64),
  } }));
  await page.goto(origin + '/nfc?code=00000000-0000-4000-8000-000000000001&tokenId=1&testnet=true', { waitUntil: 'domcontentloaded' });
  const artwork = page.getByRole('img', { name: 'Mutating Card' });
  await artwork.waitFor();
  assert.equal(page.url(), origin + '/nfc?tokenId=1&testnet=true');
  const original = await artwork.elementHandle();
  const claim = page.getByRole('button', { name: 'Claim', exact: true });
  assert.equal(await claim.count(), 0);
  loadClaim();
  await claim.waitFor();
  assert.equal(attempts, 2);
  assert.ok(await artwork.evaluate((image, initial) => image === initial, original));
});

async function beginTouch(control: Locator) {
  const point = await control.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  const page = control.page();
  const input = await page.context().newCDPSession(page);
  await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  return () => input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('a touch that begins on a preview cannot select a size when the live panel loads', async t => {
  const { page, hold } = await shopPage(t, true);
  const loadShop = await hold(shopChunk);
  await page.goto(origin + '/little_swag_hoodies', { waitUntil: 'domcontentloaded' });
  const size = page.locator('.mint-panel__size').first();
  const endTouch = await beginTouch(size);
  loadShop();
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  await endTouch();
  assert.equal(await size.getAttribute('aria-checked'), 'false');
  await size.tap();
  assert.equal(await size.getAttribute('aria-checked'), 'true');
});

for (const [input, phase] of [['touch', 'preview'], ['touch', 'price update'], ['Space', 'price update']] as const) {
  test(`holding ${input} across a DMX ${phase} requires a fresh press to start checkout`, async t => {
    const { page, hold } = await shopPage(t, input === 'touch');
    const gate = Promise.withResolvers<void>();
    const release = phase === 'preview' ? await hold(shopChunk) : gate.resolve;
    const unitAmountCents = phase === 'preview' ? dmxStripeNetwork(1).unitAmountCentsDefault : 29_900;
    await page.route('**/ethereum/dmx-sale/mainnet/config', async route => {
      if (phase === 'price update') await gate.promise;
      await route.fulfill({ json: {
        chainId: 1, storefrontVisible: true, collectionAddress: DMX_MAINNET_COLLECTION,
        controllerAddress: '0x' + '2'.repeat(40), priceWei: DMX_MAINNET_MINT_PRICE_WEI,
        maxQuantity: 15, remaining: 100, saleOpen: true, stripeCheckout: { enabled: true, unitAmountCents },
      } });
    });
    await page.goto(origin + '/divination_machina_x', { waitUntil: 'domcontentloaded' });
    const checkout = page.locator('.mint-panel__stripe');
    if (phase === 'price update') await page.getByRole('button', { name: 'Wallet' }).waitFor();
    assert.equal(await checkout.evaluate(button => Boolean(button.closest('[inert]'))), phase === 'preview');
    const price = await checkout.textContent();
    const endTouch = input === 'touch' ? await beginTouch(checkout) : null;
    if (!endTouch) {
      await checkout.focus();
      await page.keyboard.down('Space');
    }
    release();
    await page.getByRole('button', { name: 'Wallet' }).waitFor();
    if (phase === 'price update') await checkout.filter({ hasText: '$299.00' }).waitFor();
    else assert.equal(await checkout.textContent(), price);
    if (endTouch) await endTouch();
    else await page.keyboard.up('Space');
    assert.equal(await checkout.isEnabled(), true);

    const url = origin + '/api/checkout/session';
    await page.route(url, () => {});
    const request = page.waitForRequest(url);
    if (input === 'touch') await checkout.tap();
    else await checkout.press('Space');
    assert.equal(await (await request).headerValue(DMX_STRIPE_QUOTE_HEADER), String(unitAmountCents));
  });
}

async function pendingReturn(t: TestContext, path: string, from = '/') {
  const { page, hold } = await shopPage(t);
  await page.addInitScript(({ path, from, dropId, markerKey, subject, returnSuffix }) => {
    if (localStorage.getItem(markerKey)) return;
    localStorage.setItem(markerKey, JSON.stringify([{
      sessionId: 'cs_return', authSubject: subject, dropId, createdAt: Date.now(), status: 'started',
    }]));
    history.replaceState(null, '', from);
    history.pushState({ retained: true }, '', path + returnSuffix);
  }, { path, from, dropId, markerKey, subject, returnSuffix });
  const release = await hold(shopChunk);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const expectPending = async () => {
    await page.getByRole('status').waitFor();
    assert.equal(await page.getByRole('link').count(), 0);
    assert.equal(page.url(), origin + path + returnSuffix);
  };
  const expectRecovered = async () => {
    await page.waitForURL(origin + path + '?keep=1#inventory', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)!)[0].status === 'completed', markerKey);
    await page.getByRole('link', { name: 'Go to mons.shop home' }).waitFor();
    assert.deepEqual(await page.evaluate(() => history.state), { retained: true });
  };
  await expectPending();
  return { page, hold, release, expectPending, expectRecovered };
}

for (const path of ['/', '/' + dropId]) {
  test(`Forward to a Stripe return on ${path} at DOMContentLoaded blocks an immediate catalog click`, async t => {
    const { page, release, expectPending, expectRecovered } = await pendingReturn(t, path);
    await page.evaluate(() => history.back());
    await page.getByRole('link', { name: 'Mi Note Cards' }).waitFor();
    await page.addInitScript(() => {
      window.addEventListener('DOMContentLoaded', () => history.forward(), { once: true });
      window.addEventListener('popstate', () => {
        void scheduler.postTask(() => {
          const tile = document.querySelector<HTMLAnchorElement>('.drops-panel__tile');
          sessionStorage.setItem('catalogVisible', String(Boolean(tile?.checkVisibility())));
          tile?.click();
        }, { priority: 'user-blocking' });
      }, { once: true });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => sessionStorage.getItem('catalogVisible') !== null);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('catalogVisible')), 'false');
    await expectPending();
    release();
    await expectRecovered();
  });

  test(`Forward to a Stripe return on ${path} hides the static catalog before React loads`, async t => {
    const { page, hold, release, expectPending, expectRecovered } = await pendingReturn(t, path);
    const tile = page.getByRole('link', { name: 'Mi Note Cards' });
    await page.evaluate(() => history.back());
    await tile.waitFor();
    const start = await hold(entryChunk);
    await page.reload({ waitUntil: 'commit' });
    await tile.waitFor();
    await page.goForward({ waitUntil: 'commit' });
    assert.equal(page.url(), origin + path + returnSuffix);
    assert.equal(await page.getByRole('link').count(), 0);
    await page.goBack({ waitUntil: 'commit' });
    await tile.waitFor();
    await page.goForward({ waitUntil: 'commit' });
    assert.equal(await page.getByRole('link').count(), 0);
    start();
    await expectPending();
    release();
    await expectRecovered();
  });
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
  const { page, release, expectRecovered } = await pendingReturn(t, path, from);
  await page.evaluate(() => history.back());
  await page.waitForURL(origin + from, { waitUntil: 'domcontentloaded' });
  const dmxReady = from === '/' ? null : page.waitForResponse(origin + '/api/auth/dmx/session');
  release();
  await dmxReady;
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  await page.evaluate(() => history.forward());
  await expectRecovered();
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
    const { page } = await shopPage(t);
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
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
