import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createPublicClient, custom, http, parseAbi } from 'viem';
import { mainnet, sepolia } from 'viem/chains';
import { admin, root } from '../dmx-sale/sepolia.mjs';
import { writeTarotJsonOnce } from '../tarot/claimLinks.ts';
import { tarotReceiptTokenId } from '../../shared/ethereum/tarot.ts';
import { localFixture } from './local-fixture.mjs';
import { acceptanceApproval, acceptanceOperations, acceptanceScan, checkAcceptanceSubmission, observeAdmittedMint, recordedTransferState, waitForAcceptanceSubmission, withAcceptanceJournal } from './acceptance-journal.mjs';
import { queryRemoteOpsD1 } from '../shared/opsD1Maintenance.ts';
import { sqlString } from '../shared/commerceD1Maintenance.ts';
import { writeDurableFile } from '../shared/durableFile.ts';
import { finalizedNfcTransfer, observeSubmittedTransfer, verifiedTransferReceipt } from './finalized-transfer.mjs';
import { authenticatorKeychain } from './authenticator-keychain.mjs';

const origin = 'https://mons.shop';
const nft = parseAbi([
  'function ownerOf(uint256) view returns (address)',
  'function claimed(uint256) view returns (bool)'
]);
const args = parseArgs({ options: { 'live-card': { type: 'string' }, manifest: { type: 'string' }, 'mainnet-local':{type:'boolean'},
  'keychain-service': { type: 'string' }, 'keychain-account': { type: 'string' } } }).values;
const live = args['live-card'] !== undefined;
assert.ok(!(live && args['mainnet-local']), '--mainnet-local cannot be combined with --live-card');
const suppliedKeychain = args['keychain-service'] !== undefined || args['keychain-account'] !== undefined
  ? { service: args['keychain-service'], account: args['keychain-account'] } : undefined;
assert.ok(!suppliedKeychain || live, 'Keychain references are only used with --live-card');
authenticatorKeychain(null, suppliedKeychain);
const chain = args['mainnet-local'] ? mainnet : sepolia;
const chainId = chain.id;
const testnet = chainId === sepolia.id;
const credential = { current: null };
let encryptionKey;
let salt;
let keychain;
function openCredentialStore(filename) {
  const saved = existsSync(filename) ? JSON.parse(readFileSync(filename)) : null;
  keychain = authenticatorKeychain(saved, suppliedKeychain);
  salt = saved ? Buffer.from(saved.salt, 'base64') : randomBytes(16);
  const pw = spawnSync(
    'security',
    ['find-generic-password', '-s', keychain.service, '-a', keychain.account, '-w'],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  assert.ok(pw.status === 0 && pw.stdout.length > 1, 'Cannot open the test authenticator keystore');
  try {
    encryptionKey = scryptSync(pw.stdout, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  } finally {
    pw.stdout.fill(0);
  }
  if (saved) {
    const cipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(saved.iv, 'base64'));
    cipher.setAuthTag(Buffer.from(saved.tag, 'base64'));
    credential.current = JSON.parse(Buffer.concat([cipher.update(Buffer.from(saved.data, 'base64')), cipher.final()]));
  }
}
function saveCredential(next, filename) {
  if (!next?.privateKey || next.rpId !== 'mons.shop') return;
  assert.ok(
    !credential.current ||
      (credential.current.credentialId === next.credentialId && credential.current.privateKey === next.privateKey),
    'A different credential already owns this acceptance run'
  );
  credential.current = next;
  if (!live) return;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(next)), cipher.final()]);
  writeDurableFile({
    filePath: filename,
    mode: 'replace',
    verificationMessage: 'Could not save the test passkey backup',
    source: JSON.stringify({
      keychain,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64')
    }),
  });
}
async function fixtureApi(fixture, request) {
  const url = new URL(request.url());
  return fixture.worker.dispatchFetch(origin + url.pathname.slice(4) + url.search, {
    method: request.method(), headers: { ...(await request.allHeaders()), 'cf-connecting-ip': '192.0.2.42' },
    body: request.postDataBuffer() || undefined
  });
}

async function fulfillFixtureApi(route, fixture) {
  const response = await fixtureApi(fixture, route.request());
  await route.fulfill({status:response.status, headers:Object.fromEntries(response.headers),
    body:Buffer.from(await response.arrayBuffer())});
}

async function browserDevice(browser, fixture, filename) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  if (fixture)
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        return fulfillFixtureApi(route, fixture);
      }
      const dist = resolve(root, 'dist');
      let path = resolve(dist, '.' + decodeURIComponent(url.pathname));
      assert.ok(path === dist || path.startsWith(dist + sep));
      if (!extname(path)) path = resolve(dist, 'index.html');
      if (!existsSync(path)) return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ path });
    });
  const page = await context.newPage();
  let transferHandler;
  await context.route(url => url.origin === origin && ['/api/passkeys/transfer/prepare','/api/passkeys/transfer/submit'].includes(url.pathname), async route => {
    if (transferHandler && route.request().frame() === page.mainFrame()) return transferHandler(route);
    await route.abort();
    await page.close({reason:'Transfer requested outside the approved acceptance step'});
  });
  page.setDefaultTimeout(30_000);
  page.on('response', async (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/passkeys/') && !r.ok()) {
      const b = await r.json().catch(() => ({}));
      console.info(new URL(r.url()).pathname, r.status(), b.error?.code || '', b.error?.message || '');
    }
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      defaultBackupEligibility: true,
      defaultBackupState: true
    }
  });
  if (credential.current) await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: credential.current });
  cdp.on('WebAuthn.credentialAsserted', (event) => saveCredential(event.credential, filename));
  async function save() {
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    assert.equal(credentials.length, 1, 'Expected one test passkey');
    saveCredential(credentials[0], filename);
    assert.ok(credential.current?.privateKey && (!live || existsSync(filename)), 'Test passkey backup is unavailable');
  }
  return {
    page,
    save,
    setTransferHandler(handler) { transferHandler = handler; },
    async close() {
      await save();
      await context.close();
    }
  };
}
async function openWallet(page) {
  await page.goto(origin + '/wallet' + (testnet ? '' : '?network=mainnet'), { waitUntil: 'domcontentloaded' });
  if (
    (await page
      .getByRole('button', { name: 'Use an existing passkey' })
      .isVisible()
      .catch(() => false)) ||
    !(await page.getByRole('button', { name: 'Sign out' }).isVisible())
  ) {
    const login = page.getByRole('button', { name: 'Use an existing passkey' });
    await login
      .or(page.getByRole('button', { name: 'Sign out' }))
      .first()
      .waitFor();
    if (await login.isVisible()) await login.click();
  }
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}
async function sessionWallet(page) {
  const session = await page.evaluate(async chainId => {
    const response = await fetch('/api/passkeys/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' }, body: JSON.stringify(chainId === 1 ? {chainId} : {})
    });
    if (!response.ok) throw new Error('Cannot verify the acceptance wallet');
    return response.json();
  },chainId);
  assert.ok(session.wallet.chainId === chainId &&
    session.credentialId === Buffer.from(credential.current.credentialId, 'base64').toString('base64url'),
    'Wallet session does not match the saved acceptance credential');
  return session.wallet.address.toLowerCase();
}

function mintStatus(page, link, requestId) {
  return page.evaluate(async body => {
    const response = await fetch('/api/ethereum/tarot/status', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('Cannot verify the admitted mint. Resume this run to retry.');
    return response.json();
  }, { testnet, tokenId: link.tokenId, code: link.code, requestId, background: true });
}
async function waitForAsset(page, name, collection) {
  const target = page
    .getByRole('button', { name, exact: true })
    .or(page.getByRole('button', { name: name + ' from ' + collection.toLowerCase(), exact: true }));
  const until = Date.now() + 1_200_000;
  while (!(await target.isVisible())) {
    assert.ok(Date.now() < until, 'Timed out waiting for finalized NFC inventory');
    const refresh = page.getByRole('button', { name: 'Refresh' });
    if (await refresh.isEnabled().catch(() => false)) await refresh.click();
    await delay(4500);
  }
  return target;
}

function previousTransferOperations({ collection, holder, token, recipient }) {
  assert.ok(Number.isSafeInteger(token));
  return queryRemoteOpsD1(`SELECT i.intent_id,i.deadline_ms,i.safe_nonce,i.safe_hash,i.digest_version FROM passkey_transfer_intents i
    JOIN passkey_wallets w ON w.network = i.network AND w.user_id = i.user_id
    WHERE w.network = 'eip155:11155111' AND w.address = ${sqlString(holder)}
      AND i.collection = ${sqlString(collection)} AND i.token_id = ${token} AND i.recipient = ${sqlString(recipient)}
    ORDER BY i.deadline_ms DESC`).map(row => ({id:row.intent_id, deadlineMs:row.deadline_ms, nonce:row.safe_nonce,
      digest:row.safe_hash, digestVersion:row.digest_version}));
}

async function submitCard(device, scope, operations, fixture) {
  const {page} = device;
  await (await waitForAsset(page, 'Send Mutating Card #' + scope.token, scope.collection)).click();
  await page.getByLabel('Recipient’s Ethereum address').fill(scope.recipient);
  await page.getByRole('button', { name: 'Review transfer' }).click();
  const review = page.getByRole('region', { name: 'Send NFT' });
  const confirm = review.getByRole('button', { name: 'Confirm with passkey' });
  await confirm.waitFor();
  const [asset, network, collection, recipient] = await review.locator('dd').allTextContents();
  assert.equal(asset, 'Mutating Card #' + scope.token + ' · Token ' + scope.token);
  assert.equal(network, testnet ? 'Ethereum Sepolia' : 'Ethereum Mainnet');
  assert.equal(collection.toLowerCase(), scope.collection.toLowerCase());
  assert.equal(recipient.toLowerCase(), scope.recipient.toLowerCase());
  const recorded = Promise.withResolvers();
  let approval;
  device.setTransferHandler(async route => {
    try {
      const input = route.request().postDataJSON();
      if (route.request().url() === origin + '/api/passkeys/transfer/prepare') {
        assert.ok(!approval && (input.chainId ?? sepolia.id) === chainId && input.expectedWallet?.toLowerCase() === scope.holder && input.tokenId === scope.token &&
          input.collection?.toLowerCase() === scope.collection.toLowerCase() && input.recipient?.toLowerCase() === scope.recipient.toLowerCase() &&
          input.digestVersion === 2 && input.reviewVersion === 2 && !input.replacingOperationId && !input.approvalReview, 'Unexpected transfer preparation');
        const response = fixture ? await fixtureApi(fixture, route.request()) : await route.fetch({maxRedirects:0});
        assert.equal(fixture ? response.status : response.status(), 200, 'Transfer preparation was refused');
        const prepared = await response.json();
        approval = acceptanceApproval(scope, prepared);
        await route.fulfill({json:prepared});
        return;
      }
      checkAcceptanceSubmission(input, scope.holder, Buffer.from(credential.current.credentialId,'base64').toString('base64url'), approval,chainId);
      operations.record(approval.id, approval);
      if (fixture) await fulfillFixtureApi(route, fixture);
      else await route.continue();
      recorded.resolve();
    } catch (error) { await route.abort().catch(() => {}); recorded.reject(error); }
  });
  try {
    await waitForAcceptanceSubmission(page, recorded.promise, () => confirm.click());
  } finally { device.setTransferHandler(null); }
}
async function acceptance(manifest, directory, liveRpc) {
  let fixture;
  let browser;
  try {
    const filename = directory && resolve(directory, 'authenticator.aes.json');
    if (live) openCredentialStore(filename);
    else {
      fixture = await localFixture({chainId});
      manifest = fixture;
    }
    const links = live ? manifest.links.filter((l) => l.tokenId === Number(args['live-card'])) : fixture.links;
    assert.ok(links.length && (!live || links.length === 1));
    const collection = live ? manifest.contractAddress : fixture.collection;
    const recipient = live ? admin : fixture.recipient;
    const rpc =
      liveRpc ??
      createPublicClient({
        chain,
        cacheTime: 0,
        transport: custom({ request: ({ method, params }) => fixture.rpc(method, params) })
      });
    assert.equal(await rpc.getChainId(), chainId);
    const read = (fn, id) => rpc.readContract({ address: collection, abi: nft, functionName: fn, args: [BigInt(id)] });
    browser = await chromium.launch();
    let device = await browserDevice(browser, fixture, filename);
    let page = device.page;
    const evidencePath = directory && resolve(directory, 'transactions.json');
    const previous = live && existsSync(evidencePath) ? JSON.parse(readFileSync(evidencePath)) : {};
    const firstBlock = previous.firstBlock ?? Number(await rpc.getBlockNumber());
    const exactProof = previous.firstBlock === undefined || previous.transferProofVersion === 2;
    if (live) writeTarotJsonOnce(evidencePath, { firstBlock, collection, tokenId: links[0].tokenId, ...(exactProof ? {transferProofVersion:2} : {}) });
    const submittedCards = new Set();
    await page.route(url => url.origin === origin && ['/api/passkeys/register/options', '/api/passkeys/claim', '/api/passkeys/claim/submit'].includes(url.pathname), async route => {
      const body = route.request().postDataJSON();
      if (body?.testnet === testnet && typeof body.expectedCollection === 'string' && body.expectedCollection.toLowerCase() === collection.toLowerCase() &&
          links.some(link => link.tokenId === body.tokenId && link.code === body.code)) {
        if (fixture && route.request().url().endsWith('/claim/submit')) {
          assert.ok(!submittedCards.has(body.tokenId), 'Browser resubmitted an accepted card');
          submittedCards.add(body.tokenId);
        }
        return route.fallback();
      }
      await route.abort();
      await page.close({ reason: 'Mint request does not match the approved collection and NFC card' });
    });
    let mintTx;
    for (const link of links) {
      if (await read('claimed', link.tokenId)) {
        assert.ok(live && credential.current, 'Selected claim is already used');
        continue;
      }
      const url = new URL(link.url);
      assert.equal(url.origin, origin);
      assert.equal(url.pathname, '/nfc');
      assert.equal(url.searchParams.get('testnet'), String(testnet));
      assert.equal(url.searchParams.get('tokenId'), String(link.tokenId));
      const status = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/ethereum/tarot/status');
      await page.goto(url.href, { waitUntil: 'domcontentloaded' });
      const snapshot = await (await status).json();
      const { config, backendClaim } = snapshot;
      assert.equal(config.chainId, chainId);
      assert.equal(config.contractAddress, collection.toLowerCase());
      if (backendClaim && backendClaim.state !== 'failed') {
        assert.ok(credential.current, 'Selected card already has a mint for another wallet');
        await openWallet(page);
        const holder = await sessionWallet(page);
        const hash = await observeAdmittedMint(snapshot, { chainId, collection, tokenId: link.tokenId, holder }, id => mintStatus(page, link, id), live ? 12_000 : 1000);
        if (link === links[0]) mintTx = hash;
        continue;
      }
      assert.ok(!snapshot.claimed && !backendClaim?.transactionHash, 'Selected NFT is already claimed or its sponsored mint failed');
      await page.getByRole('button', { name: 'Claim', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Claim with a passkey' }).click();
      const interrupt = fixture && !credential.current;
      const inProgress = interrupt
        ? page.waitForResponse((r) => new URL(r.url()).pathname === '/api/passkeys/claim/submit')
        : null;
      if (!credential.current) {
        await page.getByRole('button', { name: 'Create a passkey' }).click();
        const confirm = page.getByRole('button', { name: 'Confirm passkey and claim' });
        await confirm.waitFor();
        await device.save();
        await confirm.click();
      } else {
        const choices = page.getByRole('group', { name: 'Claim with a passkey' });
        if (link === links[0]) await choices.getByRole('button', { name: 'Use an existing passkey' }).click();
        const confirm = choices.getByRole('button', { name: 'Claim to this wallet' });
        await confirm.waitFor();
        const holder = await sessionWallet(page);
        await choices.getByText(new RegExp('^' + holder + '$', 'i')).waitFor();
        await confirm.click();
      }
      if (inProgress) {
        const initial = await inProgress;
        assert.equal(initial.status(), 202);
        const queued = await initial.json();
        assert.equal(queued.state, 'queued');
        assert.equal(queued.operationId, initial.request().postDataJSON().requestId);
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
      await page.getByRole('link', { name: 'Open wallet' }).waitFor({ timeout: live ? 1_800_000 : 300_000 });
      if (link === links[0]) mintTx = (await mintStatus(page, link)).backendClaim?.transactionHash;
      console.info('NFC mint observed', link.tokenId);
    }
    if (fixture) assert.equal(submittedCards.size, links.length);
    await device.close();
    device = await browserDevice(browser, fixture, filename);
    page = device.page;
    await openWallet(page);
    const holder = await sessionWallet(page);
    const token = links[0].tokenId;
    const receipt = tarotReceiptTokenId(token);
    const scope = { chainId, firstBlock, collection, token, receipt, holder, recipient };
    const operations = acceptanceOperations(directory, scope, live && !exactProof ? previousTransferOperations : undefined);
    scope.approvals = operations.records;
    scope.legacyProof = !exactProof;
    const scan = acceptanceScan(directory, scope);
    let proof = live && previous.firstBlock !== undefined
      ? await finalizedNfcTransfer(rpc, scope, scan) : null;
    if (!proof) {
      const status = operationId => page.evaluate(async body => {
        const response = await fetch('/api/passkeys/transfer/status', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' }, body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000)
        });
        return { httpStatus: response.status, body: await response.json().catch(() => null) };
      }, { operationId, expectedWallet: holder, ...(testnet ? {} : {chainId}) });
      const until = Date.now() + 1_500_000;
      let state;
      const scanFinalized = async () => {
        proof = await finalizedNfcTransfer(rpc, scope, scan);
        return Boolean(proof);
      };
      while ((state = await recordedTransferState(operations.records, status, scanFinalized)) === 'pending') {
        assert.ok(Date.now() < until, 'Saved transfer is still pending. Resume this run to check it again.');
        await delay(live ? 12_000 : 1000);
      }
      if (state === 'ready' && (await read('ownerOf', token)).toLowerCase() === holder) {
        for (const { tokenId } of links)
          assert.equal((await read('ownerOf', tarotReceiptTokenId(tokenId))).toLowerCase(), holder);
        await submitCard(device, scope, operations, fixture);
        if (fixture) {
          await page.getByRole('region', { name: 'Completed transfer' }).waitFor({timeout:300_000});
          await waitForAsset(page, 'Send NFC Card Receipt #' + token, collection);
        }
      }
      const deadline = Date.now() + 1_500_000;
      const operation = operations.records.at(-1);
      while (!proof) {
        assert.ok(Date.now() < deadline, 'Timed out waiting for finalized transfer evidence. Resume this run to check it again.');
        proof = await observeSubmittedTransfer(rpc, scope, {mintTx, operationId:operation?.id, status, scan, deadline});
        if (proof) break;
        await delay(Math.max(0, Math.min(live ? 12_000 : 1000, deadline - Date.now())));
      }
    }
    const approved = operations.records.find(record => record.digest === proof.safeTxHash);
    assert.ok(approved || scope.legacyProof, 'Missing frozen transfer approval');
    const verified = { chainId, collection, token, receipt, holder, recipient, ...proof,
      ...(approved ? {transferProofVersion:2, operationId:approved.id, safeNonce:approved.nonce, digestVersion:approved.digestVersion ?? 2} : {}),
      verified:true };
    if (live) {
      writeTarotJsonOnce(resolve(directory, 'verified.json'), verified);
      scan.clear();
    }
    console.info(JSON.stringify(verified));
    await device.close();
  } finally {
    await browser?.close();
    await fixture?.close();
    encryptionKey?.fill(0);
  }
}
async function run() {
  if (!live) return acceptance();
  assert.match(args['live-card'], /^[1-9][0-9]{0,2}$/);
  assert.ok(args.manifest, 'Supply the authorized private manifest');
  const manifest = JSON.parse(readFileSync(args.manifest, 'utf8'));
  const token = Number(args['live-card']);
  assert.equal(manifest.links.filter((link) => link.tokenId === token).length, 1, 'Card missing from manifest');
  const rpc = createPublicClient({
    chain: sepolia,
    cacheTime: 0,
    transport: http(process.env.ETHEREUM_TAROT_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com')
  });
  assert.equal(await rpc.getChainId(), sepolia.id);
  return withAcceptanceJournal(
    root,
    { chainId: manifest.chainId, collection: manifest.contractAddress, token, recipient: admin },
    {
      verify: async (saved) => {
        assert.ok(
          await verifiedTransferReceipt(rpc, saved),
          'Recorded acceptance transactions are not canonical and finalized'
        );
        console.info(JSON.stringify(saved));
      },
      execute: (directory) => acceptance(manifest, directory, rpc)
    }
  );
}
run().catch((error) => {
  const message = String(error.message)
    .replace(/https?:\/\/[^\s)]+/g, '[URL]')
    .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, '[id]');
  console.error(message);
  process.exitCode = 1;
});
