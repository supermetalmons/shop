import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {chmod, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {formatEther, parseEther} from 'viem';
import {DMX_DISCOUNT_PATH, dmxDiscountLeaf} from '../../shared/ethereum/dmxDiscounts.ts';
import {DMX_MAINNET_MINT_PRICE_WEI, dmxSalePaths} from '../../shared/ethereum/dmxSale.ts';
import {DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS} from '../../shared/ethereum/dmxStripe.ts';
import {writeOwnershipFile} from '../shared/ownershipFile.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {replacementJournal} from './replacement.mjs';
import {MainnetClosedRelease} from './mainnet-release.mjs';
import {closedMainnetIdentity, closedStripePublicConfig} from './mainnet-acceptance.mjs';
import {mainnetApiDeploymentReader, sameMainnetApiDeployment} from './mainnet-api-deployment.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {mainnetDirectory, root, unitPriceWei} from './mainnet-state.mjs';

const shop = 'https://mons.shop';
const salePath = '/divination_machina_x';
const cover = shop + '/dmx/vending.webp';
const configUrls = new Set(['https://api.mons.shop/ethereum/dmx-sale/mainnet/config',
  'https://mons.shop/api/ethereum/dmx-sale/mainnet/config']);
const guestBootstrapUrl = shop + '/api/auth/anonymous/session';
const dmxGuestBootstrapUrl = shop + '/api/auth/dmx/session';
const profileStateUrl = shop + '/api/profile/state';
const dmxHistoryUrl = shop + '/api/checkout/dmx/history';
const dmxOrdersUrl = shop + '/api/checkout/dmx/orders';
const allowedPostUrls = new Set([guestBootstrapUrl, dmxGuestBootstrapUrl, profileStateUrl, dmxHistoryUrl, dmxOrdersUrl]);
const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
export const mainnetBrowserViewports = Object.freeze([
  Object.freeze({name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false}),
  Object.freeze({name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true}),
]);

export function mainnetBrowserRequestPolicy(method, value, body) {
  const url = new URL(value);
  if (method === 'POST' && allowedPostUrls.has(url.href) && typeof body === 'string' && body.length <= 256) {
    let payload;
    try {payload = JSON.parse(body);} catch {}
    const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (record(payload)) {
      if ((url.href === guestBootstrapUrl || url.href === dmxGuestBootstrapUrl) && Object.keys(payload).length === 0) return 'allow-guest-bootstrap';
      if (url.href === profileStateUrl && Object.keys(payload).length === 1 && record(payload.shipmentsPage) &&
        Object.keys(payload.shipmentsPage).length === 1 && payload.shipmentsPage.limit === 50) return 'allow-profile-read';
      if (url.href === dmxHistoryUrl && Object.keys(payload).length === 2 && payload.chainId === 1 && record(payload.shipmentsPage) &&
        (Object.keys(payload.shipmentsPage).length === 0 || Object.keys(payload.shipmentsPage).length === 1 && payload.shipmentsPage.limit === 50)) return 'allow-profile-read';
      if (url.href === dmxOrdersUrl && Object.keys(payload).length === 2 && payload.chainId === 1 &&
        Array.isArray(payload.sessionIds) && payload.sessionIds.length === 1 && payload.sessionIds[0] === 'cs_live_staged_browser') return 'allow-profile-read';
    }
  }
  const path = url.pathname.replace(/^\/api(?=\/)/, '');
  if (url.hostname === 'checkout.stripe.com' || /^\/checkout\/session(?:\/|$)/.test(path) ||
    /^\/notifications\/subscribe(?:\/|$)/.test(path) || /^\/ethereum\/tarot\/(?:claim|prepare|confirm)(?:\/|$)/.test(path) ||
    /^\/(?:staff\/auth|ethereum\/auth)(?:\/|$)/.test(path) || /^\/auth\/(?!anonymous\/session$|dmx\/session$)/.test(path)) {
    return 'block-sensitive-action';
  }
  return readMethods.has(method) ? 'allow-read' : 'block-read-only-guard';
}

export function validateMainnetBrowserConfig(value, expected) {
  if (expected.stage && expected.stage !== 'closed') {
    assert.ok(value?.chainId === 1 && value.collectionAddress === expected.collection && value.controllerAddress === null &&
      value.priceWei === '0' && value.maxQuantity === 15 && value.remaining === 0 && value.saleOpen === false &&
      value.storefrontVisible === false && value.hasPurchases === undefined && value.stripeCheckout === undefined,
    'The hidden mainnet storefront exposed sale or checkout state');
    return {chainId: 1, storefrontVisible: false, saleOpen: false, stripeEnabled: false, apiVersionId: expected.apiVersionId};
  }
  assert.ok(value?.chainId === 1 && value.collectionAddress === expected.collection && value.controllerAddress === expected.controller &&
    value.priceWei === unitPriceWei && value.maxQuantity === 15 && value.remaining === 499 && value.saleOpen === false &&
    (value.hasPurchases === undefined || value.hasPurchases === false) && closedStripePublicConfig(value.stripeCheckout), 'Browser received a mainnet configuration that is not the expected closed V2 sale');
  return {chainId: 1, collection: expected.collection, controller: expected.controller, unitPriceWei,
    remaining: 499, saleOpen: false, stripeEnabled: false, stripeUnitAmountCents: 20000, hasPurchases: false,
    apiVersionId: expected.apiVersionId, stripePriceVerifiedFrom: expected.stripePriceVerifiedFrom};
}

export async function readStagedMainnetState(expected, request = fetch) {
  assert.ok(['prepared', 'prepared-enabled', 'open', 'unfunded'].includes(expected.stage), 'Invalid staging phase');
  const response = await request(shop + '/api/ethereum/dmx-sale/mainnet/state', {cache: 'no-store', redirect: 'error',
    signal: AbortSignal.timeout(30_000)});
  assert.equal(response.status, 200, 'Mainnet operating state was unavailable');
  const value = await response.json();
  const open = expected.stage === 'open' || expected.stage === 'unfunded';
  assert.ok(value?.chainId === 1 && value.collectionAddress === expected.collection && value.controllerAddress === expected.controller &&
    value.priceWei === DMX_MAINNET_MINT_PRICE_WEI && value.maxQuantity === 15 && Number.isInteger(value.remaining) &&
    value.remaining >= 0 && value.remaining <= 499 && value.saleOpen === open &&
    (open ? value.stripeCheckout?.enabled === true && value.stripeCheckout.unitAmountCents === DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS
      : closedStripePublicConfig(value.stripeCheckout, DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS)),
  'Mainnet operating state does not match the staging phase');
  return value;
}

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

export function frozenIdentity(directory) {
  privateDirectory(directory, root, 'existing');
  const journal = replacementJournal(directory);
  const {source} = new MainnetClosedRelease({client: null, journal}).source();
  return closedMainnetIdentity(source, journal.record('closed-complete'));
}

async function repoPlaywright() {
  return process.env.DMX_PLAYWRIGHT_MODULE ? import(process.env.DMX_PLAYWRIGHT_MODULE) : import('playwright');
}

async function assertUnavailableMint(page, status = 'Mint unavailable') {
  await page.getByText(status, {exact: true}).waitFor({state: 'visible'});
  const mint = page.locator('button[form="dmx-sale-mint"]');
  assert.equal(await mint.isVisible(), true);
  if (status === 'Minting is paused') {
    assert.equal(await mint.and(page.getByRole('button', {name: 'Connect wallet', exact: true})).count(), 1);
  } else {
    assert.equal(await mint.isEnabled(), false);
  }
  assert.equal(await page.getByRole('button', {name: /^Mint\b/i, disabled: false}).count(), 0);
  assert.equal(await page.getByText('Soon', {exact: true}).count(), 0);
  assert.equal(await page.getByRole('button', {name: 'Notify Me', exact: true}).count(), 0);
  assert.equal(await page.getByRole('button', {name: /Checkout/}).count(), 0);
  const slider = page.getByRole('slider', {name: 'Mint quantity'});
  if (await slider.count()) assert.equal(await slider.isEnabled(), false);
}

export function mainnetRehearsalFixtures(sale = mainnetSaleRelease()) {
  const v3 = sale.contractName === 'DMXSaleControllerV3';
  assert.ok(v3 || sale.contractName === 'DMXSaleControllerV2', 'Unknown DMX rehearsal controller');
  const hidden = {chainId: 1, collectionAddress: sale.collection, controllerAddress: null, priceWei: '0',
    saleOpen: false, remaining: 0, maxQuantity: 15, storefrontVisible: false};
  const open = {...hidden, controllerAddress: sale.controller, priceWei: DMX_MAINNET_MINT_PRICE_WEI, saleOpen: true,
    ...(v3 ? {v3: true, remaining: sale.initialCount} : {remaining: 487, hasPurchases: true}), storefrontVisible: true,
    stripeCheckout: {enabled: true, unitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS}};
  if (!v3) return {hidden, open};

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
        if (quote && request.method() === 'GET' && url.searchParams.get('wallet') === quote.wallet) {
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
    if (quote) {
      await page.exposeFunction('dmxRehearsalRequest', method => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [quote.wallet];
        if (method === 'eth_chainId') return '0x1';
        unexpectedActions.push(method);
        throw new Error('The rehearsal wallet only supports account and chain reads.');
      });
      await page.addInitScript(() => { window.ethereum = {request: ({method}) => window.dmxRehearsalRequest(method)}; });
    }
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
    if (quote) {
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
    }
    await page.getByRole('button', {name: 'Highlight mint and checkout options'}).waitFor();
    config = hidden;
    await assertUnavailableMint(page);
    assert.deepEqual(unexpectedActions, [], 'The isolated transition attempted a purchase or external action');
    return {mockedStorefrontResponses: true, bundleVerified: true, initialControlsEnabled: true, hiddenVisibleHidden: true,
      displayedTotals, checkoutRequests: 0, transactionsSent: 0};
  } finally {initialConfig.resolve(); await context.close();}
}

async function inspectViewport(browser, viewport, expected, bundle, directory, screenshots, traffic) {
  const context = await browser.newContext({viewport: {width: viewport.width, height: viewport.height},
    screen: {width: viewport.width, height: viewport.height}, isMobile: viewport.isMobile, hasTouch: viewport.hasTouch,
    deviceScaleFactor: 1, serviceWorkers: 'block'});
  assert.equal((await context.cookies()).length, 0, 'The browser smoke must start without reused authentication');
  const blocked = [];
  const allowedPosts = [];
  let guestSessionRequestsForwarded = 0;
  let readOnlyProfileRequestsForwarded = 0;
  const failures = [];
  const httpErrors = [];
  const consoleErrors = [];
  const pageErrors = [];
  const configResponses = [];
  const diagnostics = {allowedPostRequests: allowedPosts, blockedRequests: blocked, resourceFailures: failures, httpErrors, consoleErrors, pageErrors};
  await context.route('**/*', route => {
    const request = route.request();
    const policy = mainnetBrowserRequestPolicy(request.method(), request.url(),
      allowedPostUrls.has(request.url()) ? request.postData() : undefined);
    if (policy === 'allow-guest-bootstrap') {
      ++guestSessionRequestsForwarded; ++traffic.guestSessionRequestsForwarded;
    } else if (policy === 'allow-profile-read') {
      ++readOnlyProfileRequestsForwarded; ++traffic.readOnlyProfileRequestsForwarded;
    }
    if (policy.startsWith('allow-')) {
      if (request.method() === 'POST') allowedPosts.push({method: 'POST', url: safeUrl(request.url()), policy});
      return route.continue();
    }
    blocked.push({method: request.method(), url: safeUrl(request.url()), policy});
    return route.abort('blockedbyclient');
  });
  const stripeReturn = expected.stage !== 'closed' && viewport.isMobile;
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(30_000);
  page.on('pageerror', error => pageErrors.push(browserDiagnostic(error.message)));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    consoleErrors.push({message: browserDiagnostic(message.text()), location: safeUrl(message.location().url),
      expectedReadOnlyGuard: /ERR_BLOCKED_BY_CLIENT/.test(message.text())});
  });
  page.on('requestfailed', request => {
    const expectedReadOnlyGuard = !mainnetBrowserRequestPolicy(request.method(), request.url(),
      allowedPostUrls.has(request.url()) ? request.postData() : undefined).startsWith('allow-');
    failures.push({method: request.method(), url: safeUrl(request.url()), resourceType: request.resourceType(),
      error: browserDiagnostic(request.failure()?.errorText), expectedReadOnlyGuard});
  });
  page.on('response', response => {
    if (configUrls.has(response.url()) && response.request().method() === 'GET') configResponses.push(response);
    if (response.status() >= 400) httpErrors.push({status: response.status(), url: safeUrl(response.url()),
      resourceType: response.request().resourceType()});
  });
  const screenshot = async suffix => {
    const path = resolve(directory, `${viewport.name}-${suffix}.png`);
    await page.screenshot({path, fullPage: true});
    await chmod(path, 0o600);
    return path;
  };
  try {
    const configWait = page.waitForResponse(response => configUrls.has(response.url()) && response.request().method() === 'GET');
    const bundleWait = page.waitForResponse(response => response.url() === shop + bundle.bundle && response.request().resourceType() === 'script');
    const guestWait = page.waitForResponse(response => response.url() === guestBootstrapUrl && response.request().method() === 'POST');
    const profileWait = page.waitForResponse(response => response.url() === profileStateUrl && response.request().method() === 'POST');
    const visitUrl = shop + salePath + (stripeReturn ? '?stripe_checkout=success&session_id=cs_live_staged_browser' : '');
    const [response, configResponse, bundleResponse, guestResponse, profileResponse] = await Promise.all([
      page.goto(visitUrl, {waitUntil: 'domcontentloaded'}), configWait, bundleWait, guestWait, profileWait,
    ]);
    assert.ok(guestResponse.status() === 200 || guestResponse.status() === 201, 'Ordinary anonymous session bootstrap failed');
    assert.equal(profileResponse.status(), 200, 'The normal read-only profile request failed');
    const profile = await profileResponse.json();
    assert.equal(profile.responseMode, 'profile-state');
    assert.equal(profile.sessionWallet, null, 'The fresh smoke browser unexpectedly acquired a wallet session');
    assert.equal(response?.status(), 200, 'The live mainnet storefront navigation failed');
    assert.equal(safeUrl(page.url()), shop + salePath, 'The mainnet storefront navigated to an unexpected location');
    assert.equal(configResponse.status(), 200, 'The canonical mainnet configuration was not available to the page');
    const configValue = await configResponse.json();
    const config = validateMainnetBrowserConfig(configValue, expected);
    assert.equal(bundleResponse.status(), 200, 'The tested storefront bundle was unavailable');
    assert.equal(createHash('sha256').update(await bundleResponse.body()).digest('hex'), bundle.sha256,
      'The browser loaded a different frontend build');
    const unavailableStatus = configValue.storefrontVisible === true ? 'Minting is paused' : 'Mint unavailable';
    await assertUnavailableMint(page, unavailableStatus);
    await page.waitForFunction(url => [...document.images].some(image => image.currentSrc === url && image.complete &&
      image.naturalWidth > 0 && image.getBoundingClientRect().width > 0), cover);
    const actualViewport = await page.evaluate(() => ({width: window.innerWidth, height: window.innerHeight,
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      walletProviderPresent: window.ethereum !== undefined}));
    assert.equal(actualViewport.width, viewport.width, 'The page did not use the requested viewport width');
    assert.equal(actualViewport.height, viewport.height, 'The page did not use the requested viewport height');
    assert.equal(actualViewport.noHorizontalOverflow, true, 'The mainnet mint page overflows horizontally');
    assert.equal(actualViewport.walletProviderPresent, false, 'The fresh smoke context contains an injected wallet');
    await page.waitForTimeout(500);
    assert.equal(await page.getByText(/Failed to fetch|Unable to refresh profile|Could(?: not|n[’']t) load (?:your )?(?:inventory|profile|cards)/i).count(), 0,
      'The visible mainnet page contains an inventory or profile loading error');
    assert.equal(await page.locator('.error:visible').count(), 0, 'The mainnet page contains a visible error after session bootstrap');
    for (const observed of configResponses) {
      assert.equal(observed.status(), 200, 'A mainnet configuration refresh failed');
      validateMainnetBrowserConfig(await observed.json(), expected);
    }
    assert.equal(blocked.filter(request => request.policy === 'block-sensitive-action').length, 0,
      'The closed page attempted a checkout, claim, login, or notification submission');
    assert.equal(pageErrors.length, 0, 'The browser reported an uncaught page error');
    assert.equal(consoleErrors.filter(error => !error.expectedReadOnlyGuard).length, 0,
      'The browser reported a console error after ordinary session bootstrap');
    const critical = item => ['document', 'script', 'stylesheet'].includes(item.resourceType) ||
      configUrls.has(item.url) || allowedPostUrls.has(item.url) || item.url === cover;
    assert.equal(failures.filter(item => !item.expectedReadOnlyGuard && critical(item)).length, 0,
      'A required storefront resource failed');
    assert.equal(httpErrors.filter(critical).length, 0, 'A required storefront resource returned an HTTP error');
    const image = screenshots ? await screenshot('mint-unavailable') : null;
    await writeOwnershipFile(resolve(directory, `${viewport.name}-diagnostics.json`), diagnostics);
    return {viewport: viewport.name, width: viewport.width, height: viewport.height, isMobile: viewport.isMobile,
      hasTouch: viewport.hasTouch, freshContext: true, stripeReturn, routeStatus: response.status(), canonicalConfigResponses: configResponses.length,
      config, testedBundleSha256: bundle.sha256, mintPageVisible: true, soonVisible: false, notifyMeVisible: false,
      notificationSubmitted: false, mintEnabled: false, checkoutVisible: false, coverLoaded: true, ...actualViewport,
      guestSessionRequestsForwarded, readOnlyProfileRequestsForwarded,
      nonReadRequestsForwarded: guestSessionRequestsForwarded + readOnlyProfileRequestsForwarded,
      otherNonReadRequestsForwarded: 0, ordinarySessionReady: true, visibleInventoryError: false,
      expectedBlockedBackgroundRequests: blocked.length,
      unexpectedConsoleErrors: consoleErrors.filter(error => !error.expectedReadOnlyGuard).length,
      noncriticalResourceFailures: failures.filter(item => !item.expectedReadOnlyGuard).length + httpErrors.length,
      ...(image ? {screenshot: image} : {}), diagnostics: resolve(directory, `${viewport.name}-diagnostics.json`)};
  } catch (error) {
    if (screenshots) await screenshot('failure').catch(() => {});
    await writeOwnershipFile(resolve(directory, `${viewport.name}-diagnostics.json`), diagnostics);
    throw new Error(`${viewport.name} closed-mainnet smoke failed: ${browserDiagnostic(error.message)}`);
  } finally {await context.close();}
}

export async function runMainnetBrowserSmoke({stage = 'closed', directory, buildDirectory, screenshots = true, browserType, readApiDeployment} = {}) {
  assert.ok(!buildDirectory || stage === 'rehearsal', 'A separate build directory applies only to isolated rehearsals');
  if (stage === 'rehearsal') {
    const fixtures = mainnetRehearsalFixtures();
    const bundle = await testedBundle(buildDirectory);
    const chromium = browserType ?? (await repoPlaywright()).chromium;
    const browser = await chromium.launch({headless: true, executablePath: process.env.DMX_HEADLESS_CHROMIUM});
    try { return {bundle, transition: await rehearseMainnetVisibility(browser, fixtures, bundle, buildDirectory)}; }
    finally {await browser.close();}
  }
  assert.ok(['closed', 'prepared', 'prepared-enabled', 'open', 'unfunded'].includes(stage),
    'Choose closed, prepared, prepared-enabled, open or unfunded');
  directory ??= stage === 'closed' ? mainnetDirectory : resolve(root, '.operations/dmx-sale-mainnet-opening-v1');
  const identity = {...frozenIdentity(stage === 'closed' ? directory : mainnetDirectory), stage};
  const readDeployment = readApiDeployment ?? mainnetApiDeploymentReader(identity, directory);
  const before = await readDeployment();
  const expected = {...identity, ...before};
  const operatingBefore = stage === 'closed' ? undefined : await readStagedMainnetState(expected);
  const bundle = await testedBundle();
  const output = resolve(directory, 'browser', `check-${Date.now()}-${randomUUID().slice(0, 8)}`);
  privateDirectory(output, root);
  const chromium = browserType ?? (await repoPlaywright()).chromium;
  const browser = await chromium.launch({headless: true, executablePath: process.env.DMX_HEADLESS_CHROMIUM});
  const results = [];
  const traffic = {guestSessionRequestsForwarded: 0, readOnlyProfileRequestsForwarded: 0};
  try {
    for (const viewport of mainnetBrowserViewports) results.push(await inspectViewport(browser, viewport, expected, bundle, output, screenshots, traffic));
    const transition = stage === 'closed' ? undefined : await rehearseMainnetVisibility(browser,
      mainnetRehearsalFixtures({...expected, contractName: 'DMXSaleControllerV2'}), bundle);
    const operatingAfter = stage === 'closed' ? undefined : await readStagedMainnetState(expected);
    const after = await readDeployment();
    sameMainnetApiDeployment(before, after);
    const evidence = {apiDeploymentStable: true, apiVerifiedAfter: after.apiObservedAt, checkedAt: new Date().toISOString(), mode: `headless-live-${stage}-mainnet-browser`, complete: true,
      route: shop + salePath, ...expected, testedBundle: bundle, ...traffic,
      ...(transition && {transition, operatingBefore, operatingAfter}),
      nonReadRequestsForwarded: traffic.guestSessionRequestsForwarded + traffic.readOnlyProfileRequestsForwarded,
      otherNonReadRequestsForwarded: 0,
      checkoutRequestsForwarded: 0, claimRequestsForwarded: 0, emailSubmissions: 0, results};
    await writeOwnershipFile(resolve(output, 'evidence.json'), evidence);
    return {output, ...evidence};
  } catch (error) {
    await writeOwnershipFile(resolve(output, 'failure.json'), {checkedAt: new Date().toISOString(), complete: false,
      error: browserDiagnostic(error.message), ...expected, results, ...traffic,
      nonReadRequestsForwarded: traffic.guestSessionRequestsForwarded + traffic.readOnlyProfileRequestsForwarded,
      otherNonReadRequestsForwarded: 0});
    throw new Error(`${browserDiagnostic(error.message)}; private evidence: ${output}`);
  } finally {await browser.close();}
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({options: {directory: {type: 'string'}, 'build-dir': {type: 'string'}, stage: {type: 'string', default: 'closed'},
      'skip-screenshots': {type: 'boolean', default: false}}});
    assert.equal(positionals.length, 0, 'Use the closed mainnet browser smoke without positional commands');
    const result = await runMainnetBrowserSmoke({stage: values.stage, buildDirectory: values['build-dir'] && resolve(values['build-dir']),
      directory: values.directory && resolve(values.directory), screenshots: !values['skip-screenshots']});
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {console.error(browserDiagnostic(error.message)); process.exitCode = 1;}
}
