import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {chmod, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {writeOwnershipFile} from '../shared/ownershipFile.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {replacementJournal} from './replacement.mjs';
import {MainnetClosedRelease} from './mainnet-release.mjs';
import {closedMainnetIdentity, closedStripePublicConfig} from './mainnet-acceptance.mjs';
import {mainnetApiDeploymentReader, sameMainnetApiDeployment} from './mainnet-api-deployment.mjs';
import {mainnetDirectory, root, unitPriceWei} from './mainnet-state.mjs';

const shop = 'https://mons.shop';
const salePath = '/divination_machina_x';
const cover = 'https://cdn.lil.org/nft/dmx/vending.webp';
const configUrls = new Set(['https://api.mons.shop/ethereum/dmx-sale/mainnet/config',
  'https://mons.shop/api/ethereum/dmx-sale/mainnet/config']);
const guestBootstrapUrl = shop + '/api/auth/anonymous/session';
const profileStateUrl = shop + '/api/profile/state';
const allowedPostUrls = new Set([guestBootstrapUrl, profileStateUrl]);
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
      if (url.href === guestBootstrapUrl && Object.keys(payload).length === 0) return 'allow-guest-bootstrap';
      if (url.href === profileStateUrl && Object.keys(payload).length === 1 && record(payload.shipmentsPage) &&
        Object.keys(payload.shipmentsPage).length === 1 && payload.shipmentsPage.limit === 50) return 'allow-profile-read';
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
  assert.ok(value?.chainId === 1 && value.collectionAddress === expected.collection && value.controllerAddress === expected.controller &&
    value.priceWei === unitPriceWei && value.maxQuantity === 15 && value.remaining === 499 && value.saleOpen === false &&
    (value.hasPurchases === undefined || value.hasPurchases === false) && closedStripePublicConfig(value.stripeCheckout), 'Browser received a mainnet configuration that is not the expected closed V2 sale');
  return {chainId: 1, collection: expected.collection, controller: expected.controller, unitPriceWei,
    remaining: 499, saleOpen: false, stripeEnabled: false, stripeUnitAmountCents: 20000, hasPurchases: false,
    apiVersionId: expected.apiVersionId, stripePriceVerifiedFrom: expected.stripePriceVerifiedFrom};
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

async function testedBundle() {
  const bundle = browserEntry(await readFile(resolve(root, 'dist/index.html'), 'utf8'));
  const bytes = await readFile(resolve(root, 'dist', bundle.slice(1)));
  return {bundle, sha256: createHash('sha256').update(bytes).digest('hex')};
}

function frozenIdentity(directory) {
  privateDirectory(directory, root, 'existing');
  const journal = replacementJournal(directory);
  const {source} = new MainnetClosedRelease({client: null, journal}).source();
  return closedMainnetIdentity(source, journal.record('closed-complete'));
}

async function repoPlaywright() {
  return process.env.DMX_PLAYWRIGHT_MODULE ? import(process.env.DMX_PLAYWRIGHT_MODULE) : import('playwright');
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
    const [response, configResponse, bundleResponse, guestResponse, profileResponse] = await Promise.all([
      page.goto(shop + salePath, {waitUntil: 'domcontentloaded'}), configWait, bundleWait, guestWait, profileWait,
    ]);
    assert.ok(guestResponse.status() === 200 || guestResponse.status() === 201, 'Ordinary anonymous session bootstrap failed');
    assert.equal(profileResponse.status(), 200, 'The normal read-only profile request failed');
    const profile = await profileResponse.json();
    assert.equal(profile.responseMode, 'profile-state');
    assert.equal(profile.sessionWallet, null, 'The fresh smoke browser unexpectedly acquired a wallet session');
    assert.equal(response?.status(), 200, 'The live mainnet storefront navigation failed');
    assert.equal(page.url(), shop + salePath, 'The mainnet storefront navigated to an unexpected location');
    assert.equal(configResponse.status(), 200, 'The canonical mainnet configuration was not available to the page');
    const config = validateMainnetBrowserConfig(await configResponse.json(), expected);
    assert.equal(bundleResponse.status(), 200, 'The tested storefront bundle was unavailable');
    assert.equal(createHash('sha256').update(await bundleResponse.body()).digest('hex'), bundle.sha256,
      'The browser loaded a different frontend build');
    const soon = page.getByText('Soon', {exact: true});
    const notify = page.getByRole('button', {name: 'Notify Me', exact: true});
    await soon.waitFor({state: 'visible'});
    await notify.waitFor({state: 'visible'});
    assert.equal(await notify.isEnabled(), true);
    const noPurchaseControls = async () => {
      assert.equal(await page.locator('#dmx-sale-mint').count(), 0, 'Public mint form is visible before opening');
      assert.equal(await page.getByRole('button', {name: /^(?:Checkout|Mint)(?:\b|$)/i}).count(), 0,
        'Public purchase controls are visible before opening');
      assert.equal(await page.getByRole('slider', {name: 'Mint quantity'}).count(), 0);
      assert.equal(await page.getByRole('region', {name: 'DMX card orders'}).count(), 0);
    };
    await noPurchaseControls();
    await page.waitForFunction(url => [...document.images].some(image => image.currentSrc === url && image.complete &&
      image.naturalWidth > 0 && image.getBoundingClientRect().width > 0), cover);
    const actualViewport = await page.evaluate(() => ({width: window.innerWidth, height: window.innerHeight,
      noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      walletProviderPresent: window.ethereum !== undefined}));
    assert.equal(actualViewport.width, viewport.width, 'The page did not use the requested viewport width');
    assert.equal(actualViewport.height, viewport.height, 'The page did not use the requested viewport height');
    assert.equal(actualViewport.noHorizontalOverflow, true, 'The mainnet Soon page overflows horizontally');
    assert.equal(actualViewport.walletProviderPresent, false, 'The fresh smoke context contains an injected wallet');
    await notify.click();
    const dialog = page.getByRole('dialog', {name: 'Notify me', exact: true});
    await dialog.waitFor({state: 'visible'});
    assert.equal(await dialog.getByRole('textbox', {name: 'Email', exact: true}).inputValue(), '',
      'The notification form was not empty');
    await dialog.getByRole('button', {name: 'Cancel', exact: true}).click();
    await dialog.waitFor({state: 'hidden'});
    await soon.waitFor({state: 'visible'});
    await noPurchaseControls();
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
    const image = screenshots ? await screenshot('soon') : null;
    await writeOwnershipFile(resolve(directory, `${viewport.name}-diagnostics.json`), diagnostics);
    return {viewport: viewport.name, width: viewport.width, height: viewport.height, isMobile: viewport.isMobile,
      hasTouch: viewport.hasTouch, freshContext: true, routeStatus: response.status(), canonicalConfigResponses: configResponses.length,
      config, testedBundleSha256: bundle.sha256, soonVisible: true, notifyMeVisible: true, emptyNotifyFormOpenedAndClosed: true,
      notificationSubmitted: false, publicPurchaseControls: false, coverLoaded: true, ...actualViewport,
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

export async function runMainnetBrowserSmoke({directory = mainnetDirectory, screenshots = true, browserType, readApiDeployment} = {}) {
  const identity = frozenIdentity(directory);
  const readDeployment = readApiDeployment ?? mainnetApiDeploymentReader(identity, directory);
  const before = await readDeployment();
  const expected = {...identity, ...before};
  const bundle = await testedBundle();
  const output = resolve(directory, 'browser', `check-${Date.now()}-${randomUUID().slice(0, 8)}`);
  privateDirectory(output, root);
  const chromium = browserType ?? (await repoPlaywright()).chromium;
  const browser = await chromium.launch({headless: true, executablePath: process.env.DMX_HEADLESS_CHROMIUM});
  const results = [];
  const traffic = {guestSessionRequestsForwarded: 0, readOnlyProfileRequestsForwarded: 0};
  try {
    for (const viewport of mainnetBrowserViewports) results.push(await inspectViewport(browser, viewport, expected, bundle, output, screenshots, traffic));
    const after = await readDeployment();
    sameMainnetApiDeployment(before, after);
    const evidence = {apiDeploymentStable: true, apiVerifiedAfter: after.apiObservedAt, checkedAt: new Date().toISOString(), mode: 'headless-live-closed-mainnet-browser', complete: true,
      route: shop + salePath, ...expected, testedBundle: bundle, ...traffic,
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
    const {values, positionals} = parseArgs({options: {directory: {type: 'string', default: mainnetDirectory},
      'skip-screenshots': {type: 'boolean', default: false}}});
    assert.equal(positionals.length, 0, 'Use the closed mainnet browser smoke without positional commands');
    const result = await runMainnetBrowserSmoke({directory: resolve(values.directory), screenshots: !values['skip-screenshots']});
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {console.error(browserDiagnostic(error.message)); process.exitCode = 1;}
}
