import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, devices, type Browser, type Locator, type Page } from 'playwright';
import type { Manifest } from 'vite';
import { STRIPE_CHECKOUT_OPERATION_HEADER, type StripeCheckoutSessionRequest } from '../shared/contracts.ts';
import { LITTLE_SWAG_HOODIE_CLEAN_IMAGE_URL } from '../shared/dropMediaDefaults.ts';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI } from '../shared/ethereum/dmxSale.ts';
import { DMX_STRIPE_QUOTE_HEADER, dmxStripeNetwork } from '../shared/ethereum/dmxStripe.ts';
import { resolveTarotConfig, tarotReceiptTokenId, TAROT_API_PATHS } from '../shared/ethereum/tarot.ts';
import { TOAST_VISIBLE_MS } from '../src/shop/ui/feedback.ts';

const origin = 'https://shop.invalid';
const dropId = 'drifella_shirt';
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const markerKey = 'monsStripeCheckoutMarkers:v2';
const returnSuffix = '?keep=1&stripe_checkout=success&session_id=cs_return#inventory';
const assets = new Map<string, string>();
let shopChunk: string;
let dmxChunk: string;
let miNoteShowcaseChunk: string;
let miNoteWipChunk: string;
let claimChunk: string;
let entryChunk: string;
let browser: Browser;

async function loadStorefront(): Promise<Manifest> {
  const { SHOP_HISTORY_ASSETS: directory, SHOP_HISTORY_MANIFEST: manifest } = process.env;
  if (directory !== undefined || manifest !== undefined) {
    assert.ok(directory && manifest, 'Expected both the storefront assets and their Vite manifest');
    for (const file of globSync(['index.html', 'assets/**/*.{js,css}'], { cwd: directory })) {
      assets.set('/' + file, readFileSync(join(directory, file), 'utf8'));
    }
    return JSON.parse(readFileSync(manifest, 'utf8'));
  }
  const { build } = await import('vite');
  const result = await build({ logLevel: 'error', build: { write: false, manifest: true } });
  assert.ok(!Array.isArray(result) && 'output' in result);
  for (const item of result.output) {
    if (/\.(html|js|css)$/.test(item.fileName)) {
      assets.set('/' + item.fileName, item.type === 'chunk' ? item.code : String(item.source));
    }
  }
  const output = result.output.find(item => item.fileName === '.vite/manifest.json');
  assert.ok(output?.type === 'asset');
  return JSON.parse(String(output.source));
}

before(async () => {
  const manifest = await loadStorefront();
  function chunk(source: string) {
    const file = '/' + manifest[source]?.file;
    assert.ok(assets.has(file), `Missing storefront chunk for ${source}`);
    return file;
  }
  entryChunk = chunk('index.html');
  assert.ok(assets.get('/index.html')?.includes(entryChunk), 'Storefront HTML does not match its manifest');
  shopChunk = chunk('src/ShopRoute.tsx');
  dmxChunk = chunk('src/ethereum/DmxSaleRuntime.tsx');
  miNoteShowcaseChunk = chunk('src/components/MiNotePackShowcase.tsx');
  miNoteWipChunk = chunk('src/MiNoteCardsWipApp.tsx');
  claimChunk = chunk('src/components/TarotClaimRuntime.tsx');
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
  const hold = async (path: string) => {
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    await page.route(new URL(path, origin).href, async route => {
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

const mainnetDmx = dmxStripeNetwork(1);
function dmxSaleConfig(unitAmountCents = mainnetDmx.unitAmountCentsDefault) {
  return {
    chainId: 1, storefrontVisible: true, collectionAddress: DMX_MAINNET_COLLECTION,
    controllerAddress: '0x' + '2'.repeat(40), priceWei: DMX_MAINNET_MINT_PRICE_WEI,
    maxQuantity: 15, remaining: 100, saleOpen: true, stripeCheckout: { enabled: true, unitAmountCents },
  };
}

for (const [input, phase] of [['touch', 'preview'], ['touch', 'price update'], ['Space', 'price update']] as const) {
  test(`holding ${input} across a DMX ${phase} requires a fresh press to start checkout`, async t => {
    const { page, hold } = await shopPage(t, input === 'touch');
    const gate = Promise.withResolvers<void>();
    const release = phase === 'preview' ? await hold(shopChunk) : gate.resolve;
    const unitAmountCents = phase === 'preview' ? mainnetDmx.unitAmountCentsDefault : 29_900;
    await page.route('**/ethereum/dmx-sale/mainnet/config', async route => {
      if (phase === 'price update') await gate.promise;
      await route.fulfill({ json: dmxSaleConfig(unitAmountCents) });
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

const stripe = 'https://checkout.invalid/';
const hoodiePreview = '.mint-panel img.mint-panel__box';

async function waitForCheckoutImage(page: Page, selector: string) {
  await page.waitForFunction(selector => {
    const img = document.querySelector<HTMLImageElement>(selector);
    return img && !img.hidden && img.naturalWidth > 0;
  }, selector);
}

async function checkoutPage(t: TestContext, dropId: string, {
  withoutNavigation, previous, delayAsset,
}: { withoutNavigation?: boolean; previous?: string; delayAsset?: string } = {}) {
  const { page, hold } = await shopPage(t);
  const releaseAsset = delayAsset ? await hold(delayAsset) : undefined;
  if (withoutNavigation) {
    await page.clock.install();
    await page.addInitScript(() => Object.defineProperty(window, 'navigation', { value: undefined }));
  }
  const attempts: { operationId: string | null; body: StripeCheckoutSessionRequest }[] = [];
  await page.route('**/ethereum/dmx-sale/mainnet/config', route => route.fulfill({ json: dmxSaleConfig() }));
  await page.route(orderUrl, route => route.fulfill({ json: { orders: [] } }));
  await page.route(origin + '/api/checkout/session', async route => {
    const operationId = await route.request().headerValue(STRIPE_CHECKOUT_OPERATION_HEADER);
    attempts.push({ operationId, body: route.request().postDataJSON() });
    const id = 'cs_live_' + attempts.findIndex(attempt => attempt.operationId === operationId);
    await route.fulfill({ json: { id, url: stripe + id, livemode: true } });
  });
  await page.route(stripe + '*', route => route.fulfill({ contentType: 'text/html', body: 'Checkout' }));
  if (previous) {
    await page.route(previous, route => route.fulfill({
      contentType: 'text/html', body: 'Previous page', headers: { 'Cache-Control': 'no-store' },
    }));
    await page.goto(previous);
  }
  const script = delayAsset?.endsWith('.js') ? page.waitForRequest(origin + delayAsset) : undefined;
  await page.goto(origin + '/' + dropId, { waitUntil: 'domcontentloaded' });
  await script;
  if (dropId.endsWith('/wip')) await page.locator('.wip-close-btn').waitFor();
  else if (dropId.includes('stripe_checkout=')) await page.getByRole('button', { name: /Checkout/ }).waitFor();
  else await page.getByRole('button', { name: 'Wallet' }).waitFor();
  const selectSize = async () => {
    if (dropId === 'little_swag_hoodies') await page.locator('.mint-panel__size').first().click();
  };
  await selectSize();
  return { page, hold, attempts, selectSize, releaseAsset, checkout: page.locator('.mint-panel__stripe') };
}

async function startHoodieRedirect(shop: Awaited<ReturnType<typeof checkoutPage>>, chunk: string) {
  const { page, hold, attempts, checkout } = shop;
  await page.locator('.drops-panel__tile[href="/little_swag_hoodies"]').click();
  await page.locator('.mint-panel__size').first().click();
  const bounds = await page.getByRole('link', { name: 'Go to mons.shop home' }).boundingBox();
  assert.ok(bounds);
  const url = stripe + 'cs_live_' + attempts.length;
  const releaseRedirect = await hold(url);
  const leaving = page.waitForRequest(url);
  await checkout.click({ noWaitAfter: true });
  const redirect = await leaving;
  const interrupted = page.waitForEvent('requestfailed', request => request.url() === origin + chunk);
  return { redirect, releaseRedirect, bounds, interrupted };
}

async function interruptHoodieRedirect(shop: Awaited<ReturnType<typeof checkoutPage>>, chunk: string) {
  const { page } = shop;
  const { redirect, releaseRedirect, bounds, interrupted } = await startHoodieRedirect(shop, chunk);
  const retry = page.waitForRequest(origin + chunk);
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  const [, retried] = await Promise.all([interrupted, retry]);
  releaseRedirect();
  assert.equal(await redirect.response(), null);
  assert.equal(page.url(), origin + '/');
  return retried;
}

for (const withoutNavigation of [false, true]) {
  const action = withoutNavigation
    ? 'Browser Stop during a hoodie redirect without the Navigation API'
    : 'Home during two hoodie redirects';
  test(`${action} recovers the interrupted DMX runtime without losing the next checkout`, async t => {
    const shop = await checkoutPage(t, mainnetDmx.dropId, { delayAsset: dmxChunk, withoutNavigation });
    const { page, attempts, checkout, releaseAsset } = shop;
    const documents: string[] = [];
    page.on('request', request => { if (request.resourceType() === 'document') documents.push(request.url()); });
    const home = page.getByRole('link', { name: 'Go to mons.shop home' });
    await home.click();
    if (withoutNavigation) {
      const { redirect, releaseRedirect, interrupted } = await startHoodieRedirect(shop, dmxChunk);
      const browserPage = await page.context().newCDPSession(page);
      await browserPage.send('Page.stopLoading');
      await interrupted;
      releaseRedirect();
      assert.equal(await redirect.response(), null);
      await page.clock.fastForward(10_000);
      await page.getByRole('button', { name: 'Stop waiting' }).click();
      await home.click();
    } else {
      await interruptHoodieRedirect(shop, dmxChunk);
      await interruptHoodieRedirect(shop, dmxChunk);
    }
    await page.locator(`.drops-panel__tile[href="/${mainnetDmx.dropId}"]`).click();
    await checkout.click();
    assert.equal(await checkout.isDisabled(), true);
    releaseAsset!();
    const drops = withoutNavigation
      ? ['little_swag_hoodies', mainnetDmx.dropId]
      : ['little_swag_hoodies', 'little_swag_hoodies', mainnetDmx.dropId];
    const redirects = drops.map((_, i) => stripe + 'cs_live_' + i);
    await page.waitForURL(redirects.at(-1)!);
    assert.deepEqual(attempts.map(attempt => attempt.body.dropId), drops);
    assert.deepEqual(documents, redirects);
  });
}

for (const wip of [false, true]) {
  test(`Home during a hoodie redirect recovers the interrupted Mi Note ${wip ? 'WIP preview' : 'showcase'}`, async t => {
    const path = wip ? 'mi_note_cards/wip' : 'mi_note_cards';
    const chunk = wip ? miNoteWipChunk : miNoteShowcaseChunk;
    assert.ok(chunk);
    const shop = await checkoutPage(t, path, { delayAsset: chunk });
    const { page, releaseAsset } = shop;
    if (wip) await page.locator('.wip-close-btn').click();
    else await page.getByRole('link', { name: 'Go to mons.shop home' }).click();
    const retry = await interruptHoodieRedirect(shop, chunk);
    const loaded = page.waitForEvent('requestfinished', request => request === retry);
    releaseAsset!();
    if (wip) {
      for (let i = 0; i < 3; i++) await page.goBack();
      await page.getByRole('button', { name: 'Close Mi Note Cards preview' }).waitFor();
    } else {
      await page.locator('.drops-panel__tile[href="/mi_note_cards"]').click();
    }
    await loaded;
    assert.ok((await retry.response())?.ok());
    assert.equal(page.url(), origin + '/' + path);
  });
}

async function revisitProduct(t: TestContext, dropId: string, delayAsset?: string) {
  const shop = await checkoutPage(t, dropId + '?utm_source=link', { delayAsset });
  const { page } = shop;
  const browserPage = await page.context().newCDPSession(page);
  const { entries, currentIndex } = await browserPage.send('Page.getNavigationHistory');
  const original = entries[currentIndex];
  await page.getByRole('link', { name: 'Go to mons.shop home' }).click();
  await page.locator(`.drops-panel__tile[href="/${dropId}"]`).click();
  if (dropId === 'little_swag_hoodies') await page.locator('.mint-panel__size').first().click();
  assert.equal(page.url(), origin + '/' + dropId);
  const redirects: string[] = [];
  page.on('request', request => { if (request.url().startsWith(stripe)) redirects.push(request.url()); });
  const backToQuery = async () => {
    await browserPage.send('Page.navigateToHistoryEntry', { entryId: original.id });
    await page.waitForURL(original.url, { waitUntil: 'commit' });
  };
  return { ...shop, backToQuery, redirects };
}

test('a fresh DMX checkout survives cleanup of the cancellation URL it started on', async t => {
  const { dropId } = mainnetDmx;
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  const path = dropId + '?keep=1&stripe_checkout=cancel&dmx_checkout=' + operationId + '#cards';
  const { page, checkout, hold, attempts, releaseAsset } = await checkoutPage(t, path, { delayAsset: dmxChunk });
  await page.evaluate(({ key, subject, dropId, operationId }) => {
    localStorage.setItem(key, JSON.stringify([{
      sessionId: 'cs_live_cancelled', authSubject: subject, dropId, operationId, createdAt: Date.now(), status: 'started',
    }]));
  }, { key: dmxMarkerKey, subject, dropId, operationId });
  const session = origin + '/api/checkout/session';
  const release = await hold(session);
  const creating = page.waitForRequest(session);
  await checkout.click();
  assert.equal(await checkout.isDisabled(), true);
  releaseAsset!();
  await creating;
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)!)[0]?.cancelledAt, dmxMarkerKey);
  assert.equal(page.url(), origin + '/' + dropId + '?keep=1#cards');
  release();
  await page.waitForURL(stripe + 'cs_live_0');
  assert.equal(attempts.length, 1);
  assert.ok(attempts[0].operationId);
  assert.notEqual(attempts[0].operationId, operationId);
});

test('Back to an earlier query discards a queued DMX checkout before the runtime loads', async t => {
  const { page, checkout, releaseAsset, attempts, backToQuery, redirects } = await revisitProduct(t, mainnetDmx.dropId, dmxChunk);
  await checkout.click();
  assert.equal(await checkout.isDisabled(), true);
  await backToQuery();
  releaseAsset!();
  await page.waitForFunction(origin => location.origin !== origin ||
    document.querySelector('.mint-panel__availability')?.textContent?.includes('100 left'), origin);
  assert.deepEqual(redirects, []);
  assert.deepEqual(attempts, []);
  assert.equal(await checkout.isEnabled(), true);
  assert.equal(await page.locator('.mint-panel__submit').isEnabled(), true);
  await checkout.click();
  await page.waitForURL(stripe + 'cs_live_0');
  assert.equal(attempts.length, 1);
});

for (const dropId of [mainnetDmx.dropId, 'little_swag_hoodies']) {
  test(`Forward to a prior ${dropId} Stripe return during session creation prevents a late redirect`, async t => {
    const { page, hold, checkout, releaseAsset } = await checkoutPage(t, dropId, {
      delayAsset: dropId === mainnetDmx.dropId ? dmxChunk : undefined,
    });
    const key = dropId === mainnetDmx.dropId ? dmxMarkerKey : markerKey;
    await page.evaluate(({ key, subject, dropId }) => {
      localStorage.setItem(key, JSON.stringify([{
        sessionId: 'cs_live_prev', authSubject: subject, dropId, createdAt: Date.now(), status: 'started',
      }]));
      history.pushState({}, '', '?stripe_checkout=success&session_id=cs_live_prev');
      history.back();
    }, { key, subject, dropId });
    await page.waitForURL(origin + '/' + dropId);
    releaseAsset?.();

    const session = origin + '/api/checkout/session';
    const release = await hold(session);
    const redirects: string[] = [];
    page.on('request', request => { if (request.url().startsWith(stripe)) redirects.push(request.url()); });
    const creating = page.waitForRequest(session);
    await checkout.click();
    assert.equal((await creating).method(), 'POST');
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!)[0].status, key), 'started');
    await page.evaluate(() => history.forward());
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)!)[0].status === 'completed', key);
    assert.equal(page.url(), origin + '/' + dropId);
    release();
    await page.waitForFunction(({ origin, key }) => location.origin !== origin ||
      JSON.parse(localStorage.getItem(key)!)[0].sessionId === 'cs_live_0', { origin, key });
    assert.deepEqual(redirects, []);
    assert.equal(page.url(), origin + '/' + dropId);
  });

  test(`Back to an earlier query during ${dropId} session creation lets a new checkout take over`, async t => {
    const { page, checkout, attempts, hold, backToQuery, redirects } = await revisitProduct(t, dropId);
    const session = origin + '/api/checkout/session';
    const releaseFirst = await hold(session);
    const first = page.waitForRequest(session);
    await checkout.click();
    assert.equal((await first).method(), 'POST');
    assert.equal(await checkout.isDisabled(), true);
    await backToQuery();
    await page.locator('.mint-panel__stripe:enabled').waitFor();
    const control = page.locator(dropId === mainnetDmx.dropId ? '.mint-panel__submit' : '.mint-panel__size').first();
    assert.equal(await control.isEnabled(), true);

    const releaseSecond = await hold(session);
    const second = page.waitForRequest(session);
    await checkout.click();
    await second;
    releaseFirst();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) ?? '[]')[0]?.sessionId === 'cs_live_0',
      dropId === mainnetDmx.dropId ? dmxMarkerKey : markerKey);
    assert.deepEqual(redirects, []);
    assert.equal(await checkout.isDisabled(), true);
    assert.equal(await control.isDisabled(), true);
    releaseSecond();
    await page.waitForURL(stripe + 'cs_live_1');
    assert.deepEqual(redirects, [stripe + 'cs_live_1']);
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[0].operationId, attempts[1].operationId);
  });

  test(`Back during the ${dropId} Stripe redirect keeps the catalog open and loads every image`, async t => {
    const { page, hold, checkout, selectSize } = await checkoutPage(t, dropId);
    await page.getByRole('link', { name: 'Go to mons.shop home' }).click();
    await page.locator(`.drops-panel__tile[href="/${dropId}"]`).click();
    await selectSize();
    const browserPage = await page.context().newCDPSession(page);
    const { entries, currentIndex } = await browserPage.send('Page.getNavigationHistory');
    const release = await hold(stripe + 'cs_live_0');
    const leaving = page.waitForRequest(stripe + '*');
    await checkout.click({ noWaitAfter: true });
    const redirect = await leaving;
    await browserPage.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
    await page.waitForURL(origin + '/', { waitUntil: 'commit' });
    release();
    assert.equal(await redirect.response(), null);
    const images = page.locator('.drops-panel__tile img');
    await images.first().waitFor({ state: 'attached' });
    for (const image of await images.all()) await image.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLImageElement>('.drops-panel__tile img'))
      .every(image => image.complete && image.naturalWidth > 0));
    await images.evaluateAll(elements => Promise.all(elements.map(image => (image as HTMLImageElement).decode())));
    assert.equal(page.url(), origin + '/');
  });

  test(`changing the fragment during ${dropId} session creation still opens the original checkout`, async t => {
    const { page, hold, checkout, attempts } = await checkoutPage(t, dropId);
    const session = origin + '/api/checkout/session';
    const release = await hold(session);
    const creating = page.waitForRequest(session);
    await checkout.click();
    await creating;
    await page.evaluate(() => { location.hash = 'inventory'; });
    assert.equal(await checkout.isDisabled(), true);
    release();
    await page.waitForURL(stripe + 'cs_live_0');
    assert.equal(attempts.length, 1);
  });
}

for (const [dropId, interruption] of [
  [mainnetDmx.dropId, 'browser stop'], ['little_swag_hoodies', 'browser stop'],
  [mainnetDmx.dropId, 'silent abort'], ['little_swag_hoodies', 'silent abort'],
  ['little_swag_hoodies', 'browser stop without the Navigation API'],
  ['little_swag_hoodies', 'browser stop after a hash change'],
] as const) {
  test(`${dropId} locks checkout during a slow redirect and reuses the session after a ${interruption}`, async t => {
    const changeHash = interruption === 'browser stop after a hash change';
    const { page, attempts, checkout, releaseAsset: releaseImage } = await checkoutPage(t, dropId, {
      withoutNavigation: interruption === 'silent abort' || interruption === 'browser stop without the Navigation API',
      delayAsset: dropId === 'little_swag_hoodies' ? LITTLE_SWAG_HOODIE_CLEAN_IMAGE_URL : undefined,
    });
    if (changeHash) await page.clock.install();
    await page.route(stripe + '*', route => {
      if (interruption === 'silent abort') return route.abort('aborted');
    }, { times: 1 });
    await checkout.evaluate((button, changeHash) => {
      window.addEventListener('beforeunload', () => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (changeHash) location.hash = 'inventory';
          (button as HTMLButtonElement).click();
          console.debug('checkout disabled: ' + button.matches(':disabled'));
        }));
      }, { once: true });
    }, changeHash);
    const checked = page.waitForEvent('console', message => message.text().startsWith('checkout disabled: '));
    const leaving = page.waitForRequest(stripe + '*');
    await checkout.click({ noWaitAfter: true });
    const [result, first] = await Promise.all([checked, leaving]);
    assert.equal(result.text(), 'checkout disabled: true');
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0].operationId);
    assert.equal(attempts[0].body.dropId, dropId);

    if (interruption !== 'silent abort') {
      const browserPage = await page.context().newCDPSession(page);
      await browserPage.send('Page.stopLoading');
    }
    if (interruption !== 'browser stop') {
      await page.clock.fastForward(10_000);
      const stop = page.getByRole('button', {name: 'Stop waiting'});
      await stop.waitFor();
      assert.equal(await page.locator('.mint-panel__submit').isDisabled(), true);
      await stop.click();
    }
    await page.locator('.mint-panel__stripe:enabled').filter({hasText: 'Checkout'}).waitFor();
    if (releaseImage) {
      releaseImage();
      await waitForCheckoutImage(page, hoodiePreview);
    }
    assert.equal(attempts.length, 1);
    assert.equal(page.url(), origin + '/' + dropId + (changeHash ? '#inventory' : ''));
    await checkout.click();
    await page.waitForURL(stripe + '*');
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.equal(page.url(), first.url());
  });
}

for (const [dropId, change, withoutNavigation = false] of [
  ['little_swag_hoodies', 'replaceState'], ['little_swag_hoodies', 'hash'],
  ['little_swag_hoodies', 'hash', true], ['little_swag_hoodies', 'hash then Back', true],
  ['little_swag_hoodies', 'hash then Back'], [mainnetDmx.dropId, 'hash then Back'],
] as const) {
  const fallback = withoutNavigation ? ' without the Navigation API' : '';
  test(`${dropId} keeps the same Stripe checkout through ${change}${fallback}`, async t => {
    const { page, hold, checkout, attempts } = await checkoutPage(t, dropId, { withoutNavigation });
    const release = await hold(stripe + 'cs_live_0');
    await checkout.evaluate((button, change) => {
      window.addEventListener('beforeunload', () => {
        setTimeout(() => {
          if (change === 'replaceState') history.replaceState(history.state, '');
          else location.hash = 'inventory';
          setTimeout(() => requestAnimationFrame(() => {
            console.debug('checkout disabled: ' + button.matches(':disabled'));
          }), 0);
        }, 0);
      }, { once: true });
    }, change);
    const checked = page.waitForEvent('console', message => message.text().startsWith('checkout disabled: '));
    const leaving = page.waitForRequest(stripe + '*');
    await checkout.click({ noWaitAfter: true });
    const [result, redirect] = await Promise.all([checked, leaving]);
    assert.equal(result.text(), 'checkout disabled: true');
    assert.equal(attempts.length, 1);
    if (change === 'hash then Back') {
      const browserPage = await page.context().newCDPSession(page);
      const { entries, currentIndex } = await browserPage.send('Page.getNavigationHistory');
      await browserPage.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
      await page.waitForURL(origin + '/' + dropId, { waitUntil: 'commit' });
      release();
      assert.equal(await redirect.response(), null);
      if (withoutNavigation) {
        assert.equal(await checkout.isDisabled(), true);
        await page.clock.fastForward(10_000);
        await page.getByRole('button', { name: 'Stop waiting' }).click();
      }
      await checkout.click();
      await page.waitForURL(stripe + '*');
      assert.equal(page.url(), redirect.url());
      assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    } else {
      release();
      await page.waitForURL(redirect.url());
      assert.equal(attempts.length, 1);
    }
  });
}

test('a revalidated buyer cannot take over a stopped hoodie checkout', async t => {
  const { page, checkout, attempts } = await checkoutPage(t, 'little_swag_hoodies', { withoutNavigation: true });
  await page.route(stripe + '*', route => route.abort('aborted'), { times: 1 });
  const interrupted = page.waitForEvent('requestfailed', request => request.url().startsWith(stripe));
  await checkout.click({ noWaitAfter: true });
  await interrupted;
  await page.clock.fastForward(10_000);
  await page.getByRole('button', { name: 'Stop waiting' }).click();

  const replacement = await page.evaluate(() => {
    const key = 'monsAnonymousSession:v1';
    const session = JSON.parse(localStorage.getItem(key)!);
    session.refreshedAt++;
    const newValue = JSON.stringify(session);
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    return { ...session, subject: 'anon:123e4567-e89b-42d3-a456-426614174001' };
  });
  await page.route(origin + '/api/auth/anonymous/session', route => route.fulfill({ json: replacement }));
  await checkout.click();
  await page.waitForFunction(() => location.origin === 'https://checkout.invalid' || !!document.querySelector('.toast'));
  assert.equal(attempts.length, 1);
  await page.getByText('Your checkout session changed. Choose Checkout again.').waitFor();

  await checkout.click();
  await page.waitForURL(stripe + 'cs_live_1');
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[1].operationId, attempts[0].operationId);
});

for (const [dropId, phase] of [
  [mainnetDmx.dropId, 'redirect'], ['little_swag_hoodies', 'redirect'], ['little_swag_hoodies', 'session request'],
] as const) {
  test(`Home during the ${dropId} Stripe ${phase} prevents a late redirect and ends the operation`, async t => {
    const { page, hold, attempts, selectSize, checkout } = await checkoutPage(t, dropId);
    const url = phase === 'redirect' ? stripe + 'cs_live_0' : origin + '/api/checkout/session';
    const release = await hold(url);
    const home = await page.getByRole('link', { name: 'Go to mons.shop home' }).boundingBox();
    assert.ok(home);
    const pending = page.waitForRequest(url);
    await checkout.click({ noWaitAfter: true });
    const first = await pending;
    await page.mouse.click(home.x + home.width / 2, home.y + home.height / 2);
    await page.waitForURL(origin + '/', { waitUntil: 'commit' });
    release();
    if (phase === 'redirect') {
      assert.ok(!(await first.response()), 'The previous Stripe navigation was still live after Home');
    } else {
      await page.waitForFunction(({ origin, markerKey }) => location.origin !== origin ||
        JSON.parse(localStorage.getItem(markerKey) ?? '[]')[0]?.sessionId === 'cs_live_0', { origin, markerKey });
    }
    assert.equal(page.url(), origin + '/');
    await page.locator(`.drops-panel__tile[href="/${dropId}"]`).click();
    await selectSize();
    await checkout.click();
    await page.waitForURL(stripe + '*');
    assert.equal(attempts.length, 2);
    for (const { body, operationId } of attempts) {
      assert.ok(operationId);
      assert.equal(body.dropId, dropId);
      assert.equal(body.quantity, 1);
      assert.equal(body.variantKey, attempts[0].body.variantKey);
    }
    assert.notEqual(attempts[1].operationId, attempts[0].operationId);
    assert.equal(page.url(), stripe + 'cs_live_1');
  });
}

for (const [nextDrop, outcome, delayImage] of [
  ['little_swag_hoodies', 'Home during redirect', 'https://cdn.lil.org/mons/shop/favicon/logo.webp'],
  ['little_swag_hoodies', 'Stop waiting during redirect', LITTLE_SWAG_HOODIE_CLEAN_IMAGE_URL],
  [mainnetDmx.dropId, 'Stop waiting'],
  ['little_swag_hoodies', 'buyer change'],
] as const) {
  const recovery = delayImage ? ' and recover the delayed image' : '';
  test(`overlapping checkouts on ${nextDrop} preserve both sessions${recovery} after ${outcome}`, async t => {
    const stopRedirect = outcome === 'Stop waiting during redirect';
    const { page, checkout, attempts, selectSize, hold, releaseAsset: releaseImage } = await checkoutPage(t, 'little_swag_hoodies', {
      withoutNavigation: outcome === 'Stop waiting' || stopRedirect, delayAsset: delayImage,
    });
    const url = origin + '/api/checkout/session';
    const first = Promise.withResolvers<void>();
    t.after(() => first.resolve());
    await page.route(url, async route => {
      await first.promise;
      await route.fallback();
    }, { times: 1 });
    const redirects: string[] = [];
    const releaseRedirect = await hold(stripe + 'cs_live_0');
    page.on('request', request => { if (request.url().startsWith(stripe)) redirects.push(request.url()); });
    const pending = page.waitForRequest(url);
    await checkout.click();
    const original = await pending;
    const home = page.getByRole('link', { name: 'Go to mons.shop home' });
    await home.click();
    await page.locator(`.drops-panel__tile[href="/${nextDrop}"]`).click();
    if (nextDrop === 'little_swag_hoodies') await selectSize();
    await checkout.click({ noWaitAfter: true });
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) ?? '[]')[0]?.sessionId === 'cs_live_0',
      nextDrop === mainnetDmx.dropId ? dmxMarkerKey : markerKey);
    assert.deepEqual(redirects, []);
    if (outcome === 'Stop waiting') {
      await page.clock.fastForward(10_000);
      await page.getByRole('button', { name: 'Stop waiting' }).click();
      await page.locator('.mint-panel__stripe:enabled').filter({ hasText: 'Checkout' }).waitFor();
      first.resolve();
    } else if (outcome === 'buyer change') {
      const key = 'monsAnonymousSession:v1';
      const session = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), key);
      const replacement = { ...session, subject: 'anon:123e4567-e89b-42d3-a456-426614174001' };
      await page.route(origin + '/api/auth/anonymous/session', route => route.fulfill({ json: replacement }));
      await page.evaluate(({ key, newValue }) => {
        localStorage.setItem(key, newValue);
        window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
      }, { key, newValue: JSON.stringify(replacement) });
      first.resolve();
      await page.getByText('Your checkout session changed. Choose Checkout again.').waitFor();
    } else {
      assert.ok(releaseImage);
      const image = stopRedirect ? hoodiePreview : '.top--fixed .brand-icon';
      assert.equal(await page.locator(image).evaluate(el => (el as HTMLImageElement).complete), false);
      if (stopRedirect) await page.clock.fastForward(10_000);
      const action = stopRedirect ? page.getByRole('button', { name: 'Stop waiting' }) : home;
      const bounds = await action.boundingBox();
      assert.ok(bounds);
      const leaving = page.waitForRequest(stripe + '*');
      first.resolve();
      const redirect = await leaving;
      await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      releaseRedirect();
      releaseImage();
      assert.equal(await redirect.response(), null);
      await waitForCheckoutImage(page, image);
      assert.equal(page.url(), origin + (stopRedirect ? '/' + nextDrop : '/'));
    }
    assert.ok((await original.response())?.ok());
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) ?? '[]')
      .some((item: { sessionId: string }) => item.sessionId === 'cs_live_1'), markerKey);
    assert.deepEqual(redirects, delayImage ? [stripe + 'cs_live_0'] : []);
    assert.equal(attempts.length, 2);
    const saved = await page.evaluate(keys => keys.flatMap(key => JSON.parse(localStorage.getItem(key) ?? '[]'))
      .map(item => item.sessionId).sort(), [markerKey, dmxMarkerKey]);
    assert.deepEqual(saved, ['cs_live_0', 'cs_live_1']);
  });
}

for (const previous of [origin + '/previous', 'https://referrer.invalid/previous']) {
  test(`Back to ${previous} discards a queued DMX checkout before the runtime loads`, async t => {
    const { page, hold, checkout, attempts, releaseAsset } = await checkoutPage(t, mainnetDmx.dropId, { previous, delayAsset: dmxChunk });
    const releaseDocument = await hold(previous);
    await checkout.click();
    assert.equal(await checkout.isDisabled(), true);
    await checkout.evaluate(button => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('.mint-panel__availability')?.textContent?.includes('100 left')) return;
        observer.disconnect();
        console.debug('DMX loaded, checkout enabled: ' + button.matches(':enabled'));
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    const loaded = page.waitForEvent('console', message => message.text().startsWith('DMX loaded')).then(message => {
      releaseDocument();
      return message.text();
    });
    const backRequest = page.waitForRequest(previous).then(() => releaseAsset!());
    const [response, status] = await Promise.all([page.goBack(), loaded, backRequest]);
    assert.equal(status, 'DMX loaded, checkout enabled: true');
    assert.equal(response?.url(), previous);
    assert.deepEqual(attempts, []);
  });

  for (const dropId of [mainnetDmx.dropId, 'little_swag_hoodies']) {
    test(`Back to ${previous} during ${dropId} session creation saves the session without opening Stripe`, async t => {
      const { page, hold, checkout } = await checkoutPage(t, dropId, { previous });
      const sessionUrl = origin + '/api/checkout/session';
      const releaseSession = await hold(sessionUrl);
      const releaseDocument = await hold(previous);
      const redirects: string[] = [];
      page.on('request', request => {
        if (request.url().startsWith(stripe)) redirects.push(request.url());
      });
      const request = page.waitForRequest(sessionUrl);
      await checkout.click();
      assert.equal((await request).method(), 'POST');

      const browserPage = await page.context().newCDPSession(page);
      await browserPage.send('DOMStorage.enable');
      const expectedKey = dropId === mainnetDmx.dropId ? dmxMarkerKey : markerKey;
      let saved = '';
      browserPage.on('DOMStorage.domStorageItemAdded', ({ storageId, key, newValue }) => {
        if (!storageId.isLocalStorage || key !== expectedKey) return;
        saved = newValue;
        releaseDocument();
      });
      const backRequest = page.waitForRequest(previous).then(() => releaseSession());
      const [response] = await Promise.all([page.goBack(), backRequest]);
      assert.deepEqual(redirects, []);
      assert.equal(response?.url(), previous);
      assert.equal(page.url(), previous);
      const [marker] = JSON.parse(saved);
      assert.equal(marker.sessionId, 'cs_live_0');
      assert.equal(marker.dropId, dropId);
    });
  }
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

async function pendingGuestOrder(t: TestContext, from = '/') {
  const { page, hold, release, expectRecovered } = await pendingReturn(t, '/', from);
  const presence = origin + '/api/profile/shipment-presence';
  await page.route(presence, route => route.fulfill({ json: { stripeSessionIds: ['cs_return'], deliveries: [] } }));
  await page.route(origin + '/api/profile/anonymous-stripe-delivery-history', route => route.fulfill({ json: {
    orders: [{ dropId, deliveryId: 1, stripeCheckoutSessionId: 'cs_return', status: 'processing', items: [] }],
    nextCursor: null,
  } }));
  const respond = await hold(presence);
  const lookup = page.waitForRequest(presence);
  release();
  await expectRecovered();
  assert.deepEqual((await lookup).postDataJSON(), { scope: 'anonymous', stripeSessionIds: ['cs_return'], deliveries: [] });
  const confirm = async () => {
    respond();
    await page.locator('.delivery-list').getByText('Drifella Shirt').waitFor();
  };
  return { page, confirm };
}

test('a guest can navigate while the shop verifies a Stripe return and sees success only after the match', async t => {
  const { page, confirm } = await pendingGuestOrder(t);
  assert.equal(await page.locator('.success-hud').count(), 0);
  await confirm();
  await page.locator('.success-hud').waitFor();
});

async function openWalletPicker(page: Page, network: 'Solana' | 'Ethereum') {
  if (network === 'Ethereum') {
    await page.evaluate(() => {
      for (const name of ['First', 'Second']) {
        window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: {
          info: { uuid: crypto.randomUUID(), name, rdns: `test.${name}`, icon: '' },
          provider: { async request() { return []; } },
        } }));
      }
    });
  }
  await page.getByRole('button', { name: 'Wallet', exact: true }).click();
  await page.getByRole('button', { name: `Connect ${network}` }).click();
  const picker = network === 'Solana'
    ? page.locator('.wallet-adapter-modal[role="dialog"]')
    : page.getByRole('dialog', { name: 'Connect wallet' });
  await picker.waitFor();
  return picker;
}

for (const network of ['Solana', 'Ethereum'] as const) {
  test(`a verified guest checkout waits for the ${network} wallet picker to close before announcing success`, async t => {
    const { page, confirm } = await pendingGuestOrder(t);
    const picker = await openWalletPicker(page, network);
    await confirm();
    const hud = page.locator('.success-hud');
    const announcement = page.locator('.success-announcer', { hasText: 'Stripe checkout completed.' });
    assert.equal(await picker.isVisible(), true);
    assert.equal(await hud.count(), 0);
    assert.equal(await announcement.count(), 0);
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    await hud.waitFor();
    await announcement.waitFor({ state: 'attached' });
  });
}

test('a pending Stripe return gets its full warning interval after the Ethereum wallet picker closes', async t => {
  const { page, release, expectRecovered } = await pendingReturn(t, '/');
  await page.clock.install();
  release();
  await expectRecovered();
  const picker = await openWalletPicker(page, 'Ethereum');
  const warning = page.locator('.toast:not(.toast--hidden)', { hasText: 'Order confirmation is still pending.' });
  await page.clock.pauseAt(new Date(Date.now() + 120_000));
  assert.ok(await picker.isVisible());
  assert.equal(await warning.count(), 0);
  await page.clock.fastForward(TOAST_VISIBLE_MS);
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  await warning.waitFor();
  await page.clock.fastForward(TOAST_VISIBLE_MS - 1);
  assert.ok(await warning.isVisible());
  await page.clock.fastForward(1);
  await warning.waitFor({ state: 'hidden' });
});

test('Back to a Stripe cancellation recovers an earlier order without announcing checkout success', async t => {
  const cancellation = '/?keep=cancelled&stripe_checkout=cancel&session_id=cs_other';
  const { page, confirm } = await pendingGuestOrder(t, cancellation);
  await page.evaluate(() => history.back());
  await page.waitForURL(origin + '/?keep=cancelled');
  await confirm();
  assert.equal(await page.locator('.success-hud').count(), 0);
});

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

test('a touch buyer can dismiss a failed vending reveal and read the checkout notice', async t => {
  const { page } = await shopPage(t, true);
  const { dropId, stripeMode } = dmxStripeNetwork(11155111);
  const sessionId = 'cs_' + stripeMode + '_expired';
  await page.addInitScript(({ dmxMarkerKey, dropId, sessionId, subject }) => {
    localStorage.setItem(dmxMarkerKey, JSON.stringify([{
      dropId, sessionId, authSubject: subject, createdAt: Date.now(), status: 'started', quantity: 2,
    }]));
  }, { dmxMarkerKey, dropId, sessionId, subject });
  await page.route(orderUrl, route => route.fulfill({ json: { orders: [{ sessionId, quantity: 2, state: 'expired' }] } }));
  await page.goto(origin + '/' + dropId + '?stripe_checkout=success&session_id=' + sessionId);
  const dialog = page.getByRole('dialog', { name: 'Divination Machina X vending machine' });
  const message = 'This checkout expired before payment.';
  const error = dialog.getByRole('status').filter({ hasText: message });
  await error.waitFor();
  assert.ok(await error.evaluate(element => {
    const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
    return width > 1 && height > 1 && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight &&
      document.elementFromPoint(left + width / 2, top + height / 2) === element;
  }));
  await dialog.getByRole('button', { name: 'Close vending machine' }).tap();
  await dialog.waitFor({ state: 'detached' });
  await page.locator('.toast:not(.toast--hidden)').filter({ hasText: message }).waitFor();
});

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
