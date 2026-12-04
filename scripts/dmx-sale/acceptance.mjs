import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { encodeFunctionData, formatEther, isAddress, parseAbi, zeroAddress } from 'viem';
import { assertTarotCredentialPin, loadTarotClaimLinks, TAROT_CREDENTIAL_PIN_PATH } from '../tarot/claimLinks.ts';
import { DMX_SALE_MAX_QUANTITY, dmxSalePaths, validDmxUnitPrice } from '../../shared/ethereum/dmxSale.ts';
import { save } from './credentials.mjs';
import { validatedReleaseJournal } from './release.mjs';
import { transactionGasCap } from './deployment.mjs';
import { admin, chainState, collection, confirmedBlock, ids, provider, release, root, safeFailure, sameBlock } from './sepolia.mjs';

const sepoliaPaths = dmxSalePaths(11155111);
const shop = 'https://mons.shop';
const api = 'https://api.mons.shop';
const salePath = '/divination_machina_x_testnet';
const cover = shop + '/dmx/vending.webp';
const saleAbi = parseAbi([
  'function collection() view returns (address)', 'function owner() view returns (address)',
  'function remaining() view returns (uint256)', 'function PRICE() view returns (uint256)',
  'function MAX_QUANTITY() view returns (uint256)', 'function saleOpen() view returns (bool)',
  'function buy(uint256 quantity) payable',
]);

function request(input, options = {}) {
  return fetch(input, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000), ...options });
}

export async function checkCredentials(credentialRoot, fetchStatus = request) {
  const directory = resolve(credentialRoot, '.operations/dmx-sepolia-v3');
  const manifest = loadTarotClaimLinks(directory, credentialRoot);
  const pin = JSON.parse(readFileSync(resolve(root, TAROT_CREDENTIAL_PIN_PATH), 'utf8'));
  assertTarotCredentialPin(manifest, pin);
  const selected = new Set(ids);
  const probe = async (reserved, path = 'status') => {
    const link = manifest.links.find(row => selected.has(row.tokenId) === reserved);
    const response = await fetchStatus(shop + '/api/ethereum/tarot/' + path, {
      method: 'POST', headers: { Origin: shop, 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' },
      body: JSON.stringify({ testnet: true, tokenId: link.tokenId, code: link.code, ...(path === 'prepare' ? {wallet: admin} : {}) }),
    });
    const value = await response.json();
    if (reserved) {
      assert.ok(response.status === 401 && value.error?.code === 'unauthenticated', 'Reserved NFC ' + path + ' did not reject the verified credential');
    } else {
      assert.ok(response.status === 200 && value.config?.enabled === true && value.config.testnet === true &&
        value.config.chainId === 11155111 && value.config.contractAddress === collection &&
        value.tokenId === link.tokenId && value.receiptTokenId === 999_999 + link.tokenId,
      'Unaffected NFC status did not validate the verified Sepolia credential');
    }
    return response.status;
  };
  const [reservedCredentialStatus, unaffectedCredentialStatus] = await Promise.all([probe(true), probe(false)]);
  const reservedPrepareStatus = await probe(true, 'prepare');
  return { reservedCredentialStatus, unaffectedCredentialStatus, reservedPrepareStatus };
}

function storefrontEntry(html) {
  const entry = html.match(/<script\b[^>]*\btype="module"[^>]*\bsrc="(\/assets\/[A-Za-z0-9._-]+\.js)"/i)?.[1];
  assert.ok(entry, 'Storefront entry bundle missing');
  return entry;
}

function testedStorefront() {
  const bundle = storefrontEntry(readFileSync(resolve(root, 'dist/index.html'), 'utf8'));
  const bytes = readFileSync(resolve(root, 'dist', bundle.slice(1)));
  return {bundle, sha256: createHash('sha256').update(bytes).digest('hex')};
}

export async function checkFrontend(expected, fetchPage = request) {
  const response = await fetchPage(shop + salePath, {headers: {Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate'}});
  assert.ok(response.ok && /text\/html/i.test(response.headers.get('content-type')), 'Sale navigation failed');
  const entry = storefrontEntry(await response.text());
  assert.equal(entry, expected.bundle, 'Live page references a different storefront build');
  const bundle = await fetchPage(shop + entry);
  assert.ok(bundle.ok, 'Storefront entry bundle unavailable');
  const sha256 = createHash('sha256').update(Buffer.from(await bundle.arrayBuffer())).digest('hex');
  assert.equal(sha256, expected.sha256, 'Live storefront bundle differs from the tested build');
  return {routeStatus: response.status, bundle: entry, expectedSha256: expected.sha256, sha256};
}

export async function checkPurchaseControls(page, available, priceWei) {
  assert.ok(Number.isInteger(available) && available >= 0 && available <= ids.length, 'Invalid browser configuration supply');
  const status = page.locator('.mint-panel__remaining').filter({hasText: /^(?:\d+ left|Sold out)$/});
  await status.waitFor();
  const stock = (await status.innerText()).trim();
  assert.equal(stock, available === 0 ? 'Sold out' : `${String(available).padStart(3, '0')} left`, 'Displayed stock differs from the configuration received by the page');
  const maximum = Math.min(available, DMX_SALE_MAX_QUANTITY);
  const button = page.locator('button[form="dmx-sale-mint"]');
  const checkPrice = quantity => button.getByText(formatEther(BigInt(priceWei) * BigInt(quantity)) + ' ETH', {exact: true}).waitFor();
  if (available > 0) {
    assert.ok(validDmxUnitPrice(priceWei, true), 'Invalid open sale unit price');
    await checkPrice(1);
  } else {
    await button.filter({hasText: /Connect wallet/}).waitFor();
  }
  assert.ok(await button.isEnabled(), 'Expected a purchase or inventory connection action');
  if (maximum > 1) {
    const slider = page.getByRole('slider', {name: 'Mint quantity'});
    assert.equal(await slider.getAttribute('max'), String(maximum));
    await slider.press('End');
    assert.equal(await slider.inputValue(), String(maximum));
    await checkPrice(maximum);
  }
  if (available === 0) {
    await button.click();
    await page.getByRole('status').filter({hasText: /No Ethereum wallet found/}).waitFor();
  }
  return {maximumSelectable: maximum, displayedPriceVerified: available > 0, inventoryConnectActionVerified: available === 0};
}

async function checkBrowser(controller, expected) {
  const {chromium} = process.env.DMX_PLAYWRIGHT_MODULE
    ? await import(process.env.DMX_PLAYWRIGHT_MODULE) : await import('playwright');
  const browser = await chromium.launch({headless: true, executablePath: process.env.DMX_HEADLESS_CHROMIUM});
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    await context.route('**/*', route => ['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())
      ? route.continue() : route.abort('blockedbyclient'));
    const page = await context.newPage();
    const [configResponse, bundle, response] = await Promise.all([
      page.waitForResponse(res => res.url() === api + sepoliaPaths.config && res.request().method() === 'GET' && res.ok()),
      page.waitForResponse(res => res.url() === shop + expected.bundle && res.request().resourceType() === 'script'),
      page.goto(shop + salePath, {waitUntil: 'domcontentloaded'}),
    ]);
    assert.equal(response?.status(), 200, 'Live sale route failed in Chromium');
    assert.ok(bundle.ok(), 'Browser could not load the expected storefront bundle');
    assert.equal(createHash('sha256').update(await bundle.body()).digest('hex'), expected.sha256, 'Browser received a different storefront build');
    const config = await configResponse.json();
    assert.ok(config.chainId === 11155111 && config.collectionAddress === collection &&
      config.controllerAddress === controller && config.saleOpen === true, 'Browser received an unexpected sale configuration');
    const controls = await checkPurchaseControls(page, config.remaining, config.priceWei);
    await page.waitForFunction(url => [...document.images].some(image => image.currentSrc === url &&
      image.complete && image.naturalWidth > 0 && image.getBoundingClientRect().width > 0), cover);
    assert.ok(await page.locator('.inventory-section').isVisible(), 'Existing inventory section missing');
    assert.ok(await page.evaluate(() => window.ethereum === undefined), 'Unexpected wallet in the isolated browser');
    return { routeStatus: response.status(), coverLoaded: true, displayedRemaining: config.remaining, ...controls, walletConnected: false };
  } finally { await browser.close(); }
}

async function readConfig() {
  const response = await request(api + sepoliaPaths.config, {headers: {Origin: shop, Accept: 'application/json'}});
  assert.ok(response.ok, 'Production sale configuration unavailable');
  return response.json();
}

async function simulateBuy(client, controller, block, quantity, unitPrice) {
  const data = encodeFunctionData({abi: saleAbi, functionName: 'buy', args: [BigInt(quantity)]});
  const transaction = { account: admin, to: controller, data, value: unitPrice * BigInt(quantity), blockNumber: block.number };
  const estimate = await client.estimateGas({ ...transaction, gas: transactionGasCap });
  assert.ok(estimate > 21_000n && estimate <= transactionGasCap, 'Unexpected Sepolia purchase gas estimate');
  const padded = estimate + estimate / 4n + 100_000n;
  const gas = padded < transactionGasCap ? padded : transactionGasCap;
  await client.call({ ...transaction, gas });
  return { quantity, gasEstimate: Number(estimate), simulatedGasLimit: Number(gas) };
}

async function checkSale(controller) {
  const client = provider();
  const {signed, proofs} = await validatedReleaseJournal();
  assert.equal(signed.at(-1), 'open', 'Expected a complete signed sale release');
  const opening = proofs.open;
  assert.ok(opening?.open === true && opening.owner === controller, 'Expected a verified controller opening in the release journal');
  const block = await confirmedBlock(client);
  const read = functionName => ({ address: controller, abi: saleAbi, functionName });
  const [state, values, openingBlock, openingReceipt] = await Promise.all([
    chainState(client, ids, block),
    client.multicall({blockNumber: block.number, allowFailure: false,
      contracts: ['owner', 'collection', 'remaining', 'PRICE', 'MAX_QUANTITY', 'saleOpen'].map(read)}),
    client.getBlock({blockNumber: BigInt(opening.block)}), client.getTransactionReceipt({hash: opening.hash}),
  ]);
  assert.ok(block.number >= openingBlock.number && openingBlock.hash === opening.blockHash &&
    openingReceipt.status === 'success' && openingReceipt.blockHash === openingBlock.hash &&
    openingReceipt.to?.toLowerCase() === controller, 'Opening transaction is not canonically confirmed');
  const [openingRemaining, openingPrice] = await Promise.all(['remaining', 'PRICE'].map(name =>
    client.readContract({...read(name), blockNumber: openingBlock.number})));
  assert.equal(Number(openingRemaining), opening.remaining, 'Opening supply changed');
  const [owner, boundCollection, remaining, price, cap, open] = values;
  assert.ok(state.owner === controller && state.pendingOwner === zeroAddress && !state.mintingPaused &&
    state.signer === release.quoteSigner && state.redemptionsPaused, 'Unexpected confirmed collection controls');
  assert.ok(owner.toLowerCase() === admin && boundCollection.toLowerCase() === collection && open &&
    validDmxUnitPrice(price.toString(), true) && Number(cap) === DMX_SALE_MAX_QUANTITY, 'Unexpected confirmed controller settings');
  assert.equal(Number(remaining), ids.length - state.issuedIds.length, 'Controller supply disagrees with confirmed unissued cards');
  const quantities = [...new Set([1, Math.min(opening.remaining, DMX_SALE_MAX_QUANTITY)])].filter(q => q > 0 && q <= opening.remaining);
  const cacheLookback = block.number - 3n > openingBlock.number ? block.number - 3n : openingBlock.number;
  const [purchases, config, priorRemaining] = await Promise.all([
    Promise.all(quantities.map(quantity => simulateBuy(client, controller, openingBlock, quantity, openingPrice))),
    readConfig(), client.readContract({...read('remaining'), blockNumber: cacheLookback}),
  ]);
  const [currentRemaining, currentPrice] = await Promise.all(['remaining', 'PRICE'].map(name => client.readContract(read(name))));
  assert.ok(config.chainId === 11155111 && config.collectionAddress === collection && config.controllerAddress === controller &&
    config.saleOpen === true && config.priceWei === currentPrice.toString() && config.maxQuantity === DMX_SALE_MAX_QUANTITY &&
    Number.isInteger(config.remaining) && BigInt(config.remaining) >= currentRemaining && BigInt(config.remaining) <= priorRemaining,
  'Production configuration disagrees with the active controller');
  await Promise.all([sameBlock(client, openingBlock), sameBlock(client, block)]);
  return { chainId: 11155111, collection, controller, confirmedBlock: Number(block.number), blockHash: block.hash,
    openingBlock: Number(openingBlock.number), openingBlockHash: openingBlock.hash, openingRemaining: opening.remaining,
    reserved: ids.length, confirmedRemaining: Number(remaining), apiRemaining: config.remaining, latestRemaining: Number(currentRemaining),
    collectionOwnedByController: true, controllerOwnedByAdmin: true, saleOpen: true, signerPreserved: true,
    openingPriceWei: openingPrice.toString(), priceWei: price.toString(), apiPriceWei: config.priceWei, maxQuantity: Number(cap), purchases };
}

if (import.meta.main) {
  try {
    const {values} = parseArgs({options: {controller: {type: 'string'}, 'credential-root': {type: 'string', default: root}, 'nfc-only': {type: 'boolean'}}});
    const credentialRoot = resolve(values['credential-root']);
    if (values['nfc-only']) {
      console.log(JSON.stringify(await checkCredentials(credentialRoot)));
    } else {
      assert.ok(isAddress(values.controller ?? '') && values.controller.toLowerCase() !== zeroAddress, 'Provide --controller with the confirmed Sepolia sale controller');
      const expected = testedStorefront();
      const [sale, storefront, browser, claims] = await Promise.all([
        checkSale(values.controller.toLowerCase()), checkFrontend(expected), checkBrowser(values.controller.toLowerCase(), expected), checkCredentials(credentialRoot),
      ]);
      const result = { checkedAt: new Date().toISOString(), ...sale, storefront, browser, claims, broadcasts: 0 };
      save('acceptance-' + Date.now(), result);
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) { console.error(safeFailure(error)); process.exitCode = 1; }
}
