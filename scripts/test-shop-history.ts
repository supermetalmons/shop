import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, devices, type Browser, type Locator, type Page } from 'playwright';
import type { Manifest } from 'vite';
import type { InventoryItem } from '../src/types.ts';
import { STRIPE_CHECKOUT_OPERATION_HEADER, type StripeCheckoutSessionRequest } from '../shared/contracts.ts';
import { LITTLE_SWAG_HOODIE_CLEAN_IMAGE_URL } from '../shared/dropMediaDefaults.ts';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI } from '../shared/ethereum/dmxSale.ts';
import { DMX_STRIPE_QUOTE_HEADER, dmxStripeNetwork } from '../shared/ethereum/dmxStripe.ts';
import { resolveTarotConfig, tarotReceiptTokenId, TAROT_API_PATHS } from '../shared/ethereum/tarot.ts';
import type { StripeCheckoutMarker } from '../src/lib/stripeCheckoutMarkers.ts';
import { TOAST_VISIBLE_MS } from '../src/shop/ui/feedback.ts';

const origin = 'https://shop.invalid';
const dropId = 'drifella_shirt';
const subject = 'anon:123e4567-e89b-42d3-a456-426614174000';
const markerKey = 'monsStripeCheckoutMarkers:v2';
const returnSuffix = '?keep=1&stripe_checkout=success&session_id=cs_return#inventory';
const assets = new Map<string, string>();
let shopChunk: string;
let previewChunk: string;
let dmxChunk: string;
let miNoteShowcaseChunk: string;
let miNoteWipChunk: string;
let claimChunk: string;
let nfcChunk: string;
let claimFormChunk: string;
let transferFormChunk: string;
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
  previewChunk = chunk('src/shop/ui/PendingMintPanel.tsx');
  dmxChunk = chunk('src/ethereum/DmxSaleRuntime.tsx');
  miNoteShowcaseChunk = chunk('src/components/MiNotePackShowcase.tsx');
  miNoteWipChunk = chunk('src/MiNoteCardsWipApp.tsx');
  claimChunk = chunk('src/components/TarotClaimRuntime.tsx');
  nfcChunk = chunk('src/components/NfcPage.tsx');
  claimFormChunk = chunk('src/components/ClaimForm.tsx');
  transferFormChunk = chunk('src/components/ReceiptTransferForm.tsx');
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
  const mockRequests = (target = page) => target.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (route.request().resourceType() === 'image') {
      const card = /^\/nft\/dmx\/(clean|heroes)\/\d+\.webp$/.test(url.pathname);
      return route.fulfill({ contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${card ? 1008 : 1}" height="${card ? 1600 : 1}"/>` });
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
  await mockRequests();
  const hold = async (path: string) => {
    const gate = Promise.withResolvers<void>();
    t.after(() => gate.resolve());
    await page.route(new URL(path, origin).href, async route => {
      await gate.promise;
      await route.fallback();
    });
    return gate.resolve;
  };
  return { page, hold, mockRequests };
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
  assert.equal(await page.locator(`link[rel="modulepreload"][href="${shopChunk}"]`).count(), 0);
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

function packInventory(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'pack-' + i, dropId: 'card_nft_2', name: 'Pack ' + (i + 1), boxId: String(i + 1), kind: 'box' as const,
  }));
}

async function openInventory(page: Page, items: InventoryItem[], path: string) {
  const wallet = '36VASLSKLFD2KokjXG7V28veZvXEsyHRKefLonPaAKzv';
  await page.route(origin + '/api/profile/state', route => route.fulfill({ json: {
    responseMode: 'profile-state', sessionWallet: wallet, profile: { status: 'ready', value: { wallet } },
    shipments: { status: 'ready', value: [] }, nextCursor: null,
  } }));
  await page.route('https://api.mons.shop/inventory', route => route.fulfill({ json: { ok: true, items } }));
  await page.route('https://api.mons.shop/pending-open-boxes', route => route.fulfill({ json: { ok: true, items: [] } }));
  await page.goto(origin + path);
}

async function openPackInventory(page: Page, count: number, path = '/card_nft_2') {
  const items = packInventory(count);
  await openInventory(page, items, path);
  return items;
}

test('inventory opens the selected card and pack viewers and returns each source on Escape', async t => {
  const { page } = await shopPage(t);
  await openInventory(page, [
    { id: 'card', kind: 'dude', dropId: 'mi_note_cards', dudeId: 1430, name: 'Mi Note card' },
    { id: 'pack', kind: 'box', dropId: 'clear_cards', boxId: '1', name: 'Clear pack' },
  ], '/');
  for (const [id, selector] of [['card', '.poncho-card-viewer-overlay'], ['pack', '.clear-card-reveal-overlay']]) {
    const tile = page.locator(`[data-inventory-id="${id}"]`);
    await tile.click();
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.locator(selector + '.reveal-overlay--active.reveal-overlay--viewer').waitFor();
    assert.equal(await tile.evaluate(element => getComputedStyle(element).visibility), 'hidden');
    await page.keyboard.press('Escape');
    await page.locator('.reveal-overlay').waitFor({ state: 'detached' });
    await tile.waitFor({ state: 'visible' });
  }
});

test('keyboard navigation continues from the focused pack when a refresh starts windowing', async t => {
  const { page } = await shopPage(t);
  const items = await openPackInventory(page, 60);
  const tiles = page.locator('.inventory-section [data-inventory-id]');
  const focused = await tiles.nth(40).elementHandle();
  const gridTop = () => page.locator('.inventory-section .inventory')
    .evaluate(grid => grid.getBoundingClientRect().top + window.scrollY);
  const initialTop = await gridTop();
  const nextId = await tiles.nth(41).getAttribute('data-inventory-id');
  await focused.focus();
  items.push(...packInventory(120).slice(items.length));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await tiles.nth(59).waitFor({ state: 'detached' });
  assert.ok(Math.abs(await gridTop() - initialTop) < 1);
  assert.ok(await focused.evaluate(tile => tile === document.activeElement));
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-inventory-id')), nextId);
});

test('keyboard users can expose every pack to assistive technology and return to windowed inventory', async t => {
  const { page } = await shopPage(t);
  await openPackInventory(page, 300);
  const grid = page.locator('.inventory-section .inventory');
  const show = page.getByRole('button', { name: 'Show all 300 items', exact: true });
  const hide = page.getByRole('button', { name: 'Show fewer items', exact: true });
  await show.press('Space');
  assert.ok(await hide.evaluate(button => button instanceof HTMLButtonElement && button === document.activeElement));
  assert.equal(await hide.getAttribute('aria-expanded'), 'true');
  assert.equal(await hide.getAttribute('aria-controls'), await grid.evaluate(element => element.id));
  assert.equal((await grid.ariaSnapshot()).match(/button "Pack \d+"/g)?.length, 300);
  await page.keyboard.press('Tab');
  assert.ok(await grid.getByRole('button', { name: 'Pack 1', exact: true }).evaluate(pack => pack === document.activeElement));
  const middle = grid.getByRole('button', { name: 'Pack 151', exact: true });
  await middle.press('Space');
  assert.equal(await middle.getAttribute('aria-pressed'), 'true');
  await hide.press('Enter');
  assert.equal(await show.getAttribute('aria-expanded'), 'false');
  assert.ok(await show.evaluate(button => button === document.activeElement));
  assert.ok(await grid.getByRole('button').count() < 80);
  assert.equal(await middle.getAttribute('aria-pressed'), 'true');
});

async function visiblePack(page: Page, position = 0) {
  const id = await page.waitForFunction(index => {
    const headerBottom = document.querySelector('header.top--fixed')!.getBoundingClientRect().bottom;
    return Array.from(document.querySelectorAll<HTMLElement>('.inventory-section [data-inventory-id]')).filter(element => {
      const { top, bottom } = element.getBoundingClientRect();
      return top > headerBottom && bottom < innerHeight - 100;
    })[index]?.dataset.inventoryId;
  }, position);
  return page.locator(`[data-inventory-id="${await id.jsonValue()}"]`);
}

async function middlePack(page: Page, grid: Locator) {
  await grid.evaluate(grid => {
    const { top, height } = grid.getBoundingClientRect();
    window.scrollBy(0, top + height / 2);
  });
  return visiblePack(page);
}

for (const mobile of [false, true]) {
  test(`keyboard navigation from a scrolled inventory opens the product at the top on ${mobile ? 'mobile' : 'desktop'}`, async t => {
    const { page } = await shopPage(t, mobile);
    await openPackInventory(page, 300, '/');
    const grid = page.locator('.inventory-section .inventory');
    await grid.locator('[data-inventory-id]').first().waitFor();
    const link = page.locator('.drops-panel__tile[href="/card_nft_2"]');
    await link.focus();
    await middlePack(page, grid);
    assert.ok(await link.evaluate(tile => tile === document.activeElement));
    await page.keyboard.press('Enter');
    await page.locator('.mint-panel__drop-name').filter({ hasText: 'Card NFT 2' }).waitFor();
    const top = await page.evaluate(() => new Promise<number>(resolve => requestAnimationFrame(() => resolve(window.scrollY))));
    assert.equal(top, 0);
  });

  test(`inventory refresh keeps an unfocused pack in place after prepends on ${mobile ? 'mobile' : 'desktop'}`, async t => {
    const { page } = await shopPage(t, mobile);
    const items = await openPackInventory(page, 300);
    const grid = page.locator('.inventory-section .inventory');
    await grid.locator('[data-inventory-id]').first().waitFor();
    const pack = await middlePack(page, grid);
    const top = () => pack.evaluate(tile => tile.getBoundingClientRect().top);
    const before = await top();
    assert.equal(await grid.locator(':focus').count(), 0);
    items.unshift(...packInventory(360).slice(300));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await grid.locator('[data-inventory-id="pack-300"]').waitFor();
    assert.ok(Math.abs(await top() - before) <= 1);
  });

  test(`inventory refresh keeps second-row focus when the grid starts behind the fixed header on ${mobile ? 'mobile' : 'desktop'}`, async t => {
    const { page } = await shopPage(t, mobile);
    const items = await openPackInventory(page, 300);
    const grid = page.locator('.inventory-section .inventory');
    await grid.evaluate(element => element.scrollIntoView({ block: 'start' }));
    const pack = await visiblePack(page);
    await pack.focus();
    assert.equal(await grid.evaluate(element => element.getBoundingClientRect().top), 0);
    const top = () => pack.evaluate(tile => tile.getBoundingClientRect().top);
    const before = await top();
    items.unshift(...packInventory(360).slice(300));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await grid.locator('[data-inventory-id="pack-300"]').waitFor();
    assert.ok(await pack.evaluate(tile => tile === document.activeElement));
    assert.ok(Math.abs(await top() - before) <= 1);
  });

  test(`inventory refresh ignores focus behind the fixed header when a pack moves to the end on ${mobile ? 'mobile' : 'desktop'}`, async t => {
    const { page } = await shopPage(t, mobile);
    const items = await openPackInventory(page, 300);
    const grid = page.locator('.inventory-section .inventory');
    const moved = await middlePack(page, grid);
    await moved.focus();
    const headerBottom = await page.locator('header.top--fixed').evaluate(header => header.getBoundingClientRect().bottom);
    await moved.evaluate((tile, edge) => window.scrollBy(0, tile.getBoundingClientRect().bottom - edge / 2), headerBottom);
    const bottom = await moved.evaluate(tile => tile.getBoundingClientRect().bottom);
    assert.ok(bottom > 0 && bottom < headerBottom);
    assert.ok(await moved.evaluate(tile => tile === document.activeElement));
    const neighbor = await visiblePack(page, 1);
    const top = () => neighbor.evaluate(tile => tile.getBoundingClientRect().top);
    const before = await top();
    const id = await moved.getAttribute('data-inventory-id');
    items.push(...items.splice(items.findIndex(item => item.id === id), 1));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await grid.locator(`[data-inventory-id="${id}"]:last-child`).waitFor();
    assert.equal(await neighbor.count(), 1);
    assert.ok(Math.abs(await top() - before) <= 1);
  });

  for (const focused of [false, true]) {
    test(`inventory refresh keeps the ${focused ? 'focused' : 'unfocused'} neighbor in view when a pack moves to the end on ${mobile ? 'mobile' : 'desktop'}`, async t => {
      const { page } = await shopPage(t, mobile);
      const items = await openPackInventory(page, 300);
      const grid = page.locator('.inventory-section .inventory');
      await grid.locator('[data-inventory-id]').first().waitFor();
      const moved = await middlePack(page, grid);
      await moved.evaluate(tile => window.scrollBy(0, tile.getBoundingClientRect().top - 72));
      const id = await moved.getAttribute('data-inventory-id');
      const index = items.findIndex(item => item.id === id);
      const columns = await grid.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length);
      const neighbor = grid.locator(`[data-inventory-id="${items[index + (focused ? columns : 1)].id}"]`);
      if (focused) {
        await moved.focus();
        for (let i = 0; i < columns; i++) await page.keyboard.press('Tab');
      }
      const top = () => neighbor.evaluate(tile => tile.getBoundingClientRect().top);
      const before = await top();
      assert.equal(await neighbor.evaluate(tile => tile === document.activeElement), focused);
      items.push(...items.splice(index, 1));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await grid.locator(`[data-inventory-id="${id}"]:last-child`).waitFor();
      assert.equal(await neighbor.count(), 1);
      assert.ok(Math.abs(await top() - before) <= 1);
      assert.equal(await neighbor.evaluate(tile => tile === document.activeElement), focused);
    });
  }

  test(`large inventory preserves scroll height and selection on ${mobile ? 'mobile' : 'desktop'}`, async t => {
    const { page } = await shopPage(t, mobile);
    await openPackInventory(page, 300);
    const grid = page.locator('.inventory-section .inventory');
    const tiles = grid.locator('[data-inventory-id]');
    await tiles.first().waitFor();
    const height = await grid.evaluate(grid => {
      const style = getComputedStyle(grid);
      const widths = style.gridTemplateColumns.split(' ').map(parseFloat);
      const gap = parseFloat(style.rowGap);
      return Math.ceil(300 / widths.length) * (Math.max(...widths) + gap) - gap;
    });
    assert.ok(Math.abs(await grid.evaluate(grid => grid.getBoundingClientRect().height) - height) < 1);
    assert.ok(await tiles.count() < 80);
    const tile = await middlePack(page, grid);
    if (mobile) await tile.tap();
    else await tile.click();
    await page.locator('.selection-panel--inventory').waitFor();
    await grid.evaluate(grid => grid.scrollIntoView({ block: 'end' }));
    await visiblePack(page);
    assert.ok(await tiles.count() < 80);
    assert.equal(await tile.getAttribute('aria-pressed'), 'true');
    assert.ok(Math.abs(await grid.evaluate(grid => grid.getBoundingClientRect().height) - height) < 1);
  });

  test(`Solana inventory keeps one selection bar across product navigation on ${mobile ? 'mobile' : 'desktop'}`, async t => {
    const { page } = await shopPage(t, mobile);
    const items = await openPackInventory(page, 6);
    const bar = page.locator('.selection-panel--inventory');
    const activate = (tile: Locator) => mobile ? tile.tap() : tile.click();
    const pack = (id: string) => page.locator(`[data-inventory-id="${id}"]`);
    const assertSelection = async () => {
      assert.equal(await bar.count(), 1);
      const selected = page.locator('[data-inventory-id][aria-pressed="true"]');
      const ids = await selected.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-inventory-id')));
      assert.deepEqual(ids.sort(), items.map(item => item.id).sort());
    };
    await pack(items[0].id).waitFor();
    assert.equal(await bar.count(), 0);
    await activate(pack(items[0].id));
    await bar.waitFor();
    assert.deepEqual(await bar.getByRole('button').allTextContents(), ['Cancel', 'Open', 'Send']);
    for (const item of items.slice(1)) await activate(pack(item.id));
    assert.deepEqual(await bar.getByRole('button').allTextContents(), ['Cancel', 'Send']);
    assert.equal(await bar.locator('.selection-panel__thumb').count(), mobile ? 3 : 5);
    assert.equal(await bar.locator('.selection-panel__more').textContent(), mobile ? '+3' : '+1');
    await activate(page.getByRole('link', { name: 'Go to mons.shop home' }));
    await page.waitForURL(origin + '/');
    await page.locator('.drops-panel__tile[href="/card_nft_2"]').waitFor();
    await assertSelection();
    await page.goBack();
    await page.waitForURL(origin + '/card_nft_2');
    await page.locator('.mint-panel__drop-name').filter({ hasText: 'Card NFT 2' }).waitFor();
    await assertSelection();
    if (mobile) await bar.getByRole('button', { name: 'Cancel' }).tap();
    else await page.keyboard.press('Escape');
    await bar.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.inventory__item--selected').count(), 0);
  });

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

test('a direct DMX visit prioritizes the preview and then loads the shop and mint runtime in parallel', async t => {
  const { page, hold } = await shopPage(t);
  const start = await hold(entryChunk);
  const loadShop = await hold(shopChunk);
  const loadDmx = await hold(dmxChunk);
  await page.route('**/ethereum/dmx-sale/mainnet/config', route => route.fulfill({ json: dmxSaleConfig() }));
  await page.goto(origin + '/divination_machina_x/', { waitUntil: 'commit' });
  await page.locator(`link[rel="modulepreload"][href="${previewChunk}"]`).waitFor({ state: 'attached' });
  const downloads = [shopChunk, dmxChunk].map(file => page.waitForRequest(origin + file));
  start();
  await Promise.all(downloads);
  await page.locator('[inert] .mint-panel').waitFor();
  loadShop();
  loadDmx();
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  await announceWallets(page);
  await page.locator('.mint-panel__submit').click();
  await page.getByRole('dialog', { name: 'Connect wallet' }).waitFor();
});

test('Mi Note mint and wallet controls work without loading NFC or receipt forms', async t => {
  const { page, hold } = await shopPage(t);
  const deferred = [nfcChunk, claimChunk, claimFormChunk, transferFormChunk];
  const downloads: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (deferred.includes(path)) downloads.push(path);
  });
  await hold(miNoteShowcaseChunk);
  await page.goto(origin + '/mi_note_cards', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  await page.locator('.mint-panel__submit').click();
  const picker = page.locator('.wallet-adapter-modal[role="dialog"]');
  await picker.waitFor();
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  await openWalletPicker(page, 'Ethereum');
  await page.keyboard.press('Escape');
  assert.deepEqual(downloads, []);
  const loadForm = await hold(claimFormChunk);
  const request = page.waitForRequest(origin + claimFormChunk);
  const enter = page.getByRole('button', { name: 'Enter code' });
  await enter.focus();
  await request;
  await enter.click();
  await page.getByRole('dialog', { name: 'Secret Code' }).waitFor();
  loadForm();
  await page.getByPlaceholder('Code', { exact: true }).waitFor();
  assert.deepEqual(downloads, [claimFormChunk]);
});

test('an artwork link skips the shop until Home and keeps the shop mounted across Back', async t => {
  const { page, hold } = await shopPage(t, true);
  const start = await hold(entryChunk);
  const loadArtwork = await hold(nfcChunk);
  const loadShop = await hold(shopChunk);
  const eagerArtwork = page.waitForRequest(origin + nfcChunk);
  const requests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === shopChunk || path === claimChunk || path.startsWith('/api/')) requests.push(path);
  });
  await page.goto(origin + '/nfc/?tokenId=777', { waitUntil: 'commit' });
  await eagerArtwork;
  const address = '0x' + '1'.repeat(40);
  const provider = await page.evaluateHandle(address => {
    localStorage.setItem('mons.shop.mi-note.ethereum-wallet', JSON.stringify({ type: 'legacy' }));
    const calls = { methods: [] as string[], accountListeners: 0, removals: 0 };
    Object.assign(window, { ethereum: {
      async request({ method }: { method: string }) {
        calls.methods.push(method);
        return method === 'eth_accounts' ? [address] : [];
      },
      on(event: string) { if (event === 'accountsChanged') calls.accountListeners++; },
      removeListener() { calls.removals++; },
    } });
    return calls;
  }, address);
  start();
  await page.getByRole('status').waitFor();
  loadArtwork();
  const artwork = page.getByRole('img', { name: 'Mutating Card' });
  await artwork.waitFor();
  assert.equal(await artwork.getAttribute('src'), 'https://cdn.lil.org/nft/dmx/clean/777.webp');
  await page.getByRole('link', { name: 'mons.shop on X' }).waitFor();
  const home = page.getByRole('link', { name: 'Go to mons.shop home' });
  const logo = await home.elementHandle();
  assert.equal(requests.length, 0);
  assert.deepEqual(await provider.jsonValue(), { methods: [], accountListeners: 0, removals: 0 });
  const loadingShop = page.waitForRequest(origin + shopChunk);
  await home.click();
  await loadingShop;
  await page.getByRole('link', { name: 'Mi Note Cards' }).waitFor();
  await page.goBack({ waitUntil: 'commit' });
  await artwork.waitFor();
  await page.goForward({ waitUntil: 'commit' });
  loadShop();
  const wallet = page.getByRole('button', { name: 'Wallet' });
  const connected = page.getByLabel(`Ethereum wallet ${address}`);
  const restored = { methods: ['eth_accounts'], accountListeners: 1, removals: 0 };
  await wallet.click();
  await connected.waitFor();
  assert.deepEqual(await provider.jsonValue(), restored);
  await page.keyboard.press('Escape');
  await page.goBack();
  await artwork.waitFor();
  assert.equal(await wallet.count(), 0);
  assert.deepEqual(await provider.jsonValue(), restored);
  await page.goForward();
  await wallet.click();
  await connected.waitFor();
  assert.deepEqual(await provider.jsonValue(), restored);
  assert.ok(await logo.evaluate(link => link.isConnected));
  assert.equal(requests.filter(path => path === shopChunk).length, 1);
  assert.equal(requests.filter(path => path === '/api/auth/anonymous/session').length, 1);
  assert.ok(!requests.includes(claimChunk));
});

test('a Stripe return on the same NFC artwork path starts checkout recovery', async t => {
  const { page, hold } = await shopPage(t);
  const release = await hold(shopChunk);
  await page.goto(origin + '/nfc?tokenId=777', { waitUntil: 'domcontentloaded' });
  const artwork = page.getByRole('img', { name: 'Mutating Card' });
  await artwork.waitFor();
  await page.evaluate(() => {
    history.pushState(null, '', '?tokenId=777&stripe_checkout=success&session_id=cs_return');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByRole('status').waitFor();
  assert.equal(await page.getByRole('link').count(), 0);
  const lookup = page.waitForRequest(origin + '/api/profile/shipment-presence');
  release();
  assert.deepEqual((await lookup).postDataJSON().stripeSessionIds, ['cs_return']);
  await artwork.waitFor();
  assert.equal(page.url(), origin + '/nfc?tokenId=777');
});

test('Back restores cached NFC artwork offline after the shop download fails on Home', async t => {
  const { page, hold, mockRequests } = await shopPage(t, true);
  await page.route(origin + shopChunk, route => route.abort());
  const fail = await hold(shopChunk);
  await page.goto(origin + '/nfc?tokenId=777', { waitUntil: 'domcontentloaded' });
  const checkArtwork = async () => {
    for (const image of [page.getByRole('img', { name: 'Mutating Card' }), page.locator('img.nfc-tarot-hero')]) {
      await image.waitFor();
      const dimensions = await image.evaluate(async (img: HTMLImageElement) => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      });
      assert.deepEqual(dimensions, [1008, 1600]);
    }
  };
  await checkArtwork();
  const root = await page.locator('#root').elementHandle();
  const releaseStyles = await hold('/assets/*.css');
  await page.getByRole('link', { name: 'Go to mons.shop home' }).click();
  await page.getByRole('link', { name: 'Mi Note Cards' }).waitFor();
  const preloadFailed = page.waitForEvent('requestfailed', request => request.url() === origin + shopChunk);
  await page.context().setOffline(true);
  fail();
  await preloadFailed;
  releaseStyles();
  await page.waitForFunction(() => sessionStorage.getItem('mons.shop.route-reload-at') !== null);
  await page.unrouteAll({ behavior: 'wait' });
  await page.goBack({ waitUntil: 'commit' });
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  await checkArtwork();
  assert.ok(await root.evaluate(node => node.isConnected));
  await mockRequests();
  await page.context().setOffline(false);
  await page.goForward({ waitUntil: 'commit' });
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  assert.ok(await root.evaluate(node => node.isConnected));
});

test('a saved NFC scan still loads claim controls when its URL only contains the token', async t => {
  const { page } = await shopPage(t);
  await page.addInitScript(() => localStorage.setItem('mons.shop.tarot.claim:mainnet:1', '00000000-0000-4000-8000-000000000001'));
  const config = resolveTarotConfig({ testnet: false, enabled: true, contractAddress: '0x' + '2'.repeat(40) });
  await page.route(origin + '/api' + TAROT_API_PATHS.status, route => route.fulfill({ json: {
    config, tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), claimed: false,
    observedBlock: 10, observedTimestamp: 1, blockHash: '0x' + 'b'.repeat(64),
  } }));
  await page.goto(origin + '/nfc?tokenId=1', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Claim', exact: true }).waitFor();
});

const scanPath = '/nfc?code=00000000-0000-4000-8000-000000000001&tokenId=1&testnet=true';

async function prepareMemoryOnlyScan(page: Page) {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('mons.shop.tarot.claim:')) throw new DOMException('Storage unavailable', 'QuotaExceededError');
      setItem.call(this, key, value);
    };
  });
  const config = resolveTarotConfig({ testnet: true, enabled: true, contractAddress: '0x' + '2'.repeat(40) });
  await page.route(origin + '/api' + TAROT_API_PATHS.status, route => route.fulfill({ json: {
    config, tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), claimed: false,
    observedBlock: 10, observedTimestamp: 1, blockHash: '0x' + 'b'.repeat(64),
  } }));
}

async function openMemoryOnlyScan(page: Page) {
  await prepareMemoryOnlyScan(page);
  await page.goto(origin + scanPath, { waitUntil: 'domcontentloaded' });
  assert.equal(page.url(), origin + '/nfc?tokenId=1&testnet=true');
  return {
    artwork: page.getByRole('img', { name: 'Mutating Card' }),
    claim: page.getByRole('button', { name: 'Claim', exact: true }),
  };
}

for (const first of ['artwork', 'scan'] as const) {
  test(`switching NFC links clears a failed ${first} page download without losing the scan`, async t => {
    const { page } = await shopPage(t, true);
    await prepareMemoryOnlyScan(page);
    await page.clock.install();
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Wallet' }).waitFor();
    const root = await page.locator('#root').elementHandle();
    const publicPath = '/nfc?tokenId=777';
    const paths = first === 'artwork' ? [scanPath, publicPath] : [publicPath, scanPath];
    await page.route(origin + nfcChunk, route => route.abort());
    await page.evaluate(paths => {
      for (const path of paths) history.pushState(null, '', path);
      dispatchEvent(new PopStateEvent('popstate'));
    }, paths);
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    await page.unroute(origin + nfcChunk);
    const loaded = page.waitForResponse(origin + nfcChunk);
    await page.goBack({ waitUntil: 'commit' });
    assert.ok((await loaded).ok());
    const checkLink = async (scan: boolean) => {
      const id = scan ? 1 : 777;
      await page.locator(`img.nfc-tarot-card[src$="/clean/${id}.webp"]`).waitFor();
      await page.getByRole('button', { name: 'Claim', exact: true }).waitFor({ state: scan ? 'visible' : 'detached' });
      assert.equal(await retry.count(), 0);
      assert.ok(await root.evaluate(node => node.isConnected));
    };
    await page.clock.fastForward(2_000);
    await checkLink(first === 'artwork');
    await page.goForward({ waitUntil: 'commit' });
    await checkLink(first === 'scan');
  });
}

test('a second NFC page failure on public artwork preserves the previous unsaved scan', async t => {
  const { page } = await shopPage(t, true);
  await page.clock.install();
  await page.route(origin + nfcChunk, route => route.abort());
  const { claim } = await openMemoryOnlyScan(page);
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  const failed = page.waitForEvent('requestfailed', request => request.url() === origin + nfcChunk);
  await page.evaluate(() => {
    history.pushState(null, '', '/nfc?tokenId=777');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await failed;
  await retry.waitFor();
  await page.clock.fastForward(2_000);
  await page.unroute(origin + nfcChunk);
  await page.goBack({ waitUntil: 'commit' });
  await claim.waitFor();
});

for (const [width, height] of [[1366, 768], [844, 390], [360, 640]] as const) {
  test(`NFC claim recovery stays fully in view at ${width}×${height}`, async t => {
    const { page } = await shopPage(t, width < 1000);
    await page.setViewportSize({ width, height });
    await page.route(origin + claimChunk, route => route.abort());
    const { artwork, claim } = await openMemoryOnlyScan(page);
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    await artwork.waitFor();
    const card = await artwork.boundingBox();
    assert.ok(card && Math.abs(card.width - card.height * 1008 / 1600) < 1);
    for (const control of [page.getByRole('alert'), retry]) {
      const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height,
        `Recovery control outside the viewport: ${JSON.stringify(box)}`);
    }
    assert.equal(await page.evaluate(() => scrollY), 0);
    await page.unroute(origin + claimChunk);
    await retry.click();
    await claim.waitFor();
  });
}

test('a cold NFC scan keeps its artwork and unsaved code through a failed claim download', async t => {
  const { page, hold } = await shopPage(t, true);
  assert.ok(claimChunk);
  let attempts = 0;
  await page.route(origin + claimChunk, route => ++attempts === 1 ? route.abort() : route.fallback());
  const loadClaim = await hold(claimChunk);
  const { artwork, claim } = await openMemoryOnlyScan(page);
  await artwork.waitFor();
  const original = await artwork.elementHandle();
  assert.equal(await claim.count(), 0);
  loadClaim();
  await claim.waitFor();
  assert.equal(attempts, 2);
  assert.ok(await artwork.evaluate((image, initial) => image === initial, original));
});

for (const part of ['artwork', 'claim'] as const) {
  test(`a slow shop reuses the failed NFC ${part} preload until Retry`, async t => {
    const { page, hold } = await shopPage(t, true);
    const start = await hold(entryChunk);
    const loadShop = await hold(shopChunk);
    const url = origin + (part === 'artwork' ? nfcChunk : claimChunk);
    let failures = 0;
    await page.route(url, route => {
      failures++;
      return route.abort();
    });
    const htmlPreload = part === 'artwork' ? page.waitForEvent('requestfailed', request => request.url() === url) : null;
    const scan = openMemoryOnlyScan(page);
    if (htmlPreload) {
      await htmlPreload;
      assert.equal(failures, 1);
      failures = 0;
    }
    const retryFailed = page.waitForEvent('requestfailed', request => request.url() === url && failures === 2);
    start();
    const [{ claim }] = await Promise.all([scan, retryFailed]);
    loadShop();
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    assert.equal(failures, 2);
    await page.unroute(url);
    await retry.click();
    await claim.waitFor();
  });
}

for (const first of ['shop', 'artwork'] as const) {
  test(`one Retry on the ${first} recovers all failed NFC downloads`, async t => {
    const { page, hold } = await shopPage(t, true);
    const blocked = [nfcChunk, claimChunk];
    if (first === 'shop') blocked.push(shopChunk);
    let offline = true;
    for (const file of blocked) {
      await page.route(origin + file, route => offline ? route.abort() : route.fallback());
    }
    const releaseShop = await hold(shopChunk);
    let failures = 0;
    const claimFailed = page.waitForEvent('requestfailed', request =>
      request.url() === origin + claimChunk && ++failures === 2);
    let validations = 0;
    page.on('request', request => {
      if (request.url() === origin + '/api' + TAROT_API_PATHS.status) validations++;
    });
    const { claim } = await openMemoryOnlyScan(page);
    const root = await page.locator('#root').elementHandle();
    await claimFailed;
    releaseShop();
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    assert.match(await page.getByRole('alert').innerText(), first === 'shop' ? /shop/ : /card/);
    offline = false;
    await retry.click();
    await claim.waitFor();
    assert.equal(await retry.count(), 0);
    assert.equal(validations, 1);
    assert.ok(await root.evaluate(node => node.isConnected));
  });
}

test('Back shares a queued claim retry when the earlier download fails after returning to the card', async t => {
  const { page } = await shopPage(t, true);
  const pending = Promise.withResolvers<void>();
  t.after(() => pending.resolve());
  let attempts = 0;
  let validations = 0;
  page.on('request', request => {
    if (request.url() === origin + '/api' + TAROT_API_PATHS.status) validations++;
  });
  await page.route(origin + nfcChunk, route => route.abort());
  await page.route(origin + claimChunk, async route => {
    if (++attempts === 1) return route.abort();
    if (attempts > 2) return route.fallback();
    await pending.promise;
    return route.abort();
  });
  const { artwork, claim } = await openMemoryOnlyScan(page);
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  await page.unroute(origin + nfcChunk);
  await retry.click();
  await artwork.waitFor();
  const root = await page.locator('#root').elementHandle();
  await page.getByRole('link', { name: 'Go to mons.shop home' }).click();
  await page.getByRole('button', { name: 'Wallet' }).waitFor();
  await page.goBack({ waitUntil: 'commit' });
  await artwork.waitFor();
  assert.equal(attempts, 2);
  pending.resolve();
  await claim.waitFor();
  assert.equal(attempts, 3);
  assert.equal(validations, 1);
  assert.equal(await retry.count(), 0);
  assert.ok(await root.evaluate(node => node.isConnected));
});

for (const part of ['shop', 'artwork', 'claim'] as const) {
  test(`a memory-only NFC scan can retry repeated ${part} download failures in place`, async t => {
    const { page } = await shopPage(t, true);
    const url = origin + (part === 'shop' ? shopChunk : part === 'artwork' ? nfcChunk : claimChunk);
    let failures = 0;
    await page.route(url, route => {
      failures++;
      return route.abort();
    });
    const { artwork, claim } = await openMemoryOnlyScan(page);
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    assert.ok(failures >= 2);
    const original = part === 'shop' ? null : await (part === 'claim' ? artwork : page.getByRole('banner')).elementHandle();
    await page.unroute(url);
    await retry.click();
    await claim.waitFor();
    if (original) assert.ok(await original.evaluate(element => element.isConnected));
  });

  test(`Back recovers a memory-only NFC scan when its ${part} download failed on Home`, async t => {
    const { page, hold } = await shopPage(t, true);
    const chunk = part === 'shop' ? shopChunk : part === 'artwork' ? nfcChunk : claimChunk;
    await page.route(origin + chunk, route => route.abort());
    const fail = await hold(chunk);
    if (part === 'shop') await page.clock.install();
    const { artwork, claim } = await openMemoryOnlyScan(page);
    if (part !== 'shop') await page.getByRole('link', { name: 'mons.shop on X' }).waitFor();
    if (part === 'claim') await artwork.waitFor();
    await page.getByRole('link', { name: 'Go to mons.shop home' }).click();
    await page.getByRole('link', { name: 'Mi Note Cards' }).waitFor();
    const failed = page.waitForEvent('requestfailed', request => request.url() === origin + chunk);
    fail();
    await failed;
    if (part === 'shop') {
      await page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
      await page.clock.fastForward(2_000);
    }
    await page.unroute(origin + chunk);
    const recovered = page.waitForResponse(origin + chunk);
    await page.goBack({ waitUntil: 'commit' });
    assert.ok((await recovered).ok());
    await claim.waitFor();
  });
}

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

async function announceWallets(page: Page) {
  await page.evaluate(() => {
    for (const name of ['First', 'Second']) {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: {
        info: { uuid: crypto.randomUUID(), name, rdns: `test.${name}`, icon: '' },
        provider: { async request() { return []; } },
      } }));
    }
  });
}

async function openWalletPicker(page: Page, network: 'Solana' | 'Ethereum') {
  if (network === 'Ethereum') await announceWallets(page);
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

async function holdDmxMarkers(page: Page) {
  const holder = await page.context().newPage();
  await holder.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await holder.goto(origin);
  await holder.evaluate(key => new Promise<void>(held => {
    void navigator.locks.request(key, () => new Promise(() => held()));
  }), dmxMarkerKey);
  return holder;
}

async function waitForDmxWriters(holder: Page, count: number) {
  await holder.evaluate(async ({ key, count }) => {
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      const { pending = [] } = await navigator.locks.query();
      if (new Set(pending.filter(lock => lock.name === key).map(lock => lock.clientId)).size === count) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Expected ${count} tabs to queue their recovery on the DMX marker lock.`);
  }, { key: dmxMarkerKey, count });
}

async function fillStorage(page: Page, area: 'sessionStorage' | 'localStorage') {
  await page.evaluate(area => {
    const storage = window[area];
    storage.setItem('quota', 'x'.repeat(1 << 20));
    for (let step = 1 << 22; step; step >>= 1) {
      try { storage.setItem(String(step), 'x'.repeat(step)); }
      catch (error) { if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error; }
    }
  }, area);
}

test('DMX retries the same checkout after a lock timeout with full tab storage', async t => {
  const { page, checkout, attempts } = await checkoutPage(t, mainnetDmx.dropId);
  const holder = await holdDmxMarkers(page);
  await fillStorage(page, 'sessionStorage');
  await checkout.click();
  await waitForDmxWriters(holder, 1);
  await page.getByText('Could not save your checkout.', { exact: false }).waitFor();
  assert.equal(page.url(), origin + '/' + mainnetDmx.dropId);
  assert.equal(await page.evaluate(key => localStorage.getItem(key), dmxMarkerKey), null);
  await holder.close();
  await checkout.click();
  await page.waitForURL(stripe + 'cs_live_0');
  assert.equal(attempts.length, 2);
  const { operationId } = attempts[0];
  assert.ok(operationId);
  assert.equal(attempts[1].operationId, operationId);
  await page.goto(origin + '/' + mainnetDmx.dropId);
  const [saved] = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), dmxMarkerKey);
  assert.equal(saved.operationId, operationId);
  assert.equal(saved.sessionId, 'cs_live_0');
});

for (const status of ['success', 'cancel']) for (const full of [false, true]) {
  test(`DMX preserves a ${status} return across reload while locked (${full ? 'full' : 'available'} tab storage)`, async t => {
    const { page } = await shopPage(t);
    const holder = await holdDmxMarkers(page);
    const { dropId } = mainnetDmx;
    if (full) {
      await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
      await page.goto(origin);
      await fillStorage(page, 'sessionStorage');
    }
    await page.addInitScript(() => {
      if (location.search) history.replaceState({ retained: true }, '');
    });
    const operationId = '123e4567-e89b-42d3-a456-426614174010';
    const sessionId = 'cs_live_return';
    const marker = { sessionId, authSubject: subject, dropId, operationId, createdAt: Date.now(), status: 'started',
      ...(status === 'success' ? { cancelledAt: Date.now() } : {}) };
    await holder.evaluate(({ key, marker }) => localStorage.setItem(key, JSON.stringify([marker])), { key: dmxMarkerKey, marker });
    await page.route(orderUrl, route => route.fulfill({ json: { orders: [] } }));
    await page.goto(origin + '/' + dropId + '?stripe_checkout=' + status + '&session_id=' + sessionId + '&dmx_checkout=' + operationId);
    await waitForDmxWriters(holder, 1);
    assert.equal(page.url(), origin + '/' + dropId);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await holder.close();
    await page.waitForFunction(({ key, status }) => {
      const [saved] = JSON.parse(localStorage.getItem(key)!);
      return status === 'success' ? saved.status === 'completed' && saved.completedAt && !saved.cancelledAt : saved.cancelledAt;
    }, { key: dmxMarkerKey, status });
    assert.equal(page.url(), origin + '/' + dropId);
    assert.deepEqual(await page.evaluate(() => history.state), { retained: true });
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('dmxPending:'))), false);
  });
}

for (const sameCheckout of [true, false]) {
  test(`simultaneous DMX recovery preserves ${sameCheckout ? 'payment over cancellation' : 'both networks’ checkouts'}`, async t => {
    const { page, mockRequests } = await shopPage(t);
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await page.goto(origin);
    const network = sameCheckout ? mainnetDmx : dmxStripeNetwork(11155111);
    const operationId = '123e4567-e89b-42d3-a456-426614174010';
    const started = { authSubject: subject, createdAt: Date.now(), status: 'started', quantity: 1 };
    const payment = { ...started, dropId: mainnetDmx.dropId, sessionId: 'cs_live_paid', operationId };
    const markers = sameCheckout ? [payment] : [payment, { ...started, dropId: network.dropId, sessionId: 'cs_test_other' }];
    await page.evaluate(({ key, markers }) => localStorage.setItem(key, JSON.stringify(markers)), { key: dmxMarkerKey, markers });
    await fillStorage(page, 'localStorage');

    const returns = [
      { network: mainnetDmx, status: 'success', query: 'session_id=' + payment.sessionId },
      sameCheckout ? { network, status: 'cancel', query: 'dmx_checkout=' + operationId }
        : { network, status: 'success', query: 'session_id=cs_test_other' },
    ];
    const tabs = await Promise.all(returns.map(async ({ network: { chainId, dropId }, status, query }) => {
      const tab = await page.context().newPage();
      tab.setDefaultTimeout(5_000);
      await tab.routeWebSocket('**/*', socket => socket.close());
      await mockRequests(tab);
      await tab.route(orderUrl, route => route.fulfill({ json: { orders: [] } }));
      await tab.goto(origin + '/' + dropId + '?stripe_checkout=' + status + '&' + query);
      const key = `dmxPending:${chainId}:${markerKey}`;
      await tab.waitForFunction(({ key, status, subject }) => {
        const [queued] = JSON.parse(sessionStorage.getItem(key) ?? '[]');
        return queued?.status === status && queued.subject === subject;
      }, { key, status, subject });
      return { tab, key };
    }));

    const holder = await holdDmxMarkers(page);
    await page.evaluate(() => localStorage.removeItem('quota'));
    await waitForDmxWriters(holder, 2);
    await holder.close();
    await Promise.all(tabs.map(({ tab, key }) => tab.waitForFunction(key => !sessionStorage.getItem(key), key)));
    const saved: StripeCheckoutMarker[] = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), dmxMarkerKey);
    assert.deepEqual(saved.map(row => row.sessionId).sort(), markers.map(row => row.sessionId).sort());
    assert.ok(saved.every(row => row.status === 'completed' && row.completedAt && !row.cancelledAt), JSON.stringify(saved));
  });
}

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
