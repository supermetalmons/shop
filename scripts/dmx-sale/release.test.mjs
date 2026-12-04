import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeTarotJsonOnce } from '../tarot/claimLinks.ts';
import { appendReplacement, checkArchivedBlocks, checkCanonicalProof, lastStepInReceiptBlock, readAttempts, saveProof } from './releaseRecovery.mjs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeDeployData, getContractAddress, keccak256, parseAbi, toHex, zeroAddress } from 'viem';
import { checkFrontend, checkPurchaseControls } from './acceptance.mjs';
import { boundedFees, drainedInventory, transactionGasCap } from './deployment.mjs';
import { checkUndeployedPool, validateRaw, validateReleaseRecords, withReleaseJournal } from './release.mjs';
import { checkDrainAnchor, collection, ids, idsHash } from './sepolia.mjs';

test('deployment uses the frozen post-drain pool and rejects an already-issued card in the journal', () => {
  const fence = {observedAt: 1000};
  const drain = {collection, idsHash, requiredTimestamp: 631, state: {timestamp: 631, issuedIds: [ids[0]]},
    eligible: ids.slice(1)};
  assert.deepEqual(drainedInventory(drain, fence), ids.slice(1));
  assert.throws(() => drainedInventory({...drain, eligible: ids}, fence));
});

test('deployment rejects an orphaned drain or a change on either side of the reserved pool', async () => {
  const [excluded, newlyIssued] = ids;
  const eligible = ids.slice(1);
  const hash = '0x' + '11'.repeat(32);
  let canonical = hash;
  const client = {getBlock: async ({blockNumber}) => {
    assert.equal(blockNumber, 30n);
    return {hash: canonical};
  }};
  const drain = {state: {block: 30, blockHash: hash}};
  await checkDrainAnchor(client, drain, 30);
  checkUndeployedPool(eligible, [excluded]);
  assert.throws(() => checkUndeployedPool(eligible, []), /issuance/);
  assert.throws(() => checkUndeployedPool(eligible, [newlyIssued]), /issuance/);
  assert.throws(() => checkUndeployedPool(eligible, [excluded, newlyIssued]), /issuance/);
  canonical = '0x' + '22'.repeat(32);
  await assert.rejects(checkDrainAnchor(client, drain, 30), /reorganized/);
});

test('acceptance rejects an older entry or different bytes at the same entry URL', async () => {
  const bundle = '/assets/index-build.js';
  const content = Buffer.from('tested storefront');
  const sha256 = createHash('sha256').update(content).digest('hex');
  const expected = {bundle, sha256};
  const serve = (entry, bytes) => async url => new URL(url).pathname === entry ? new Response(bytes) :
    new Response(`<script type="module" src="${entry}"></script>`, {headers: {'Content-Type': 'text/html'}});
  assert.deepEqual(await checkFrontend(expected, serve(bundle, content)), {routeStatus: 200, bundle, expectedSha256: sha256, sha256});
  await assert.rejects(checkFrontend(expected, serve('/assets/index-old.js', content)), /different storefront build/);
  await assert.rejects(checkFrontend(expected, serve(bundle, 'old storefront')), /differs from the tested build/);
});

test('release verification only locks an existing private journal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dmx-release-dir-'));
  t.after(() => rmSync(root, {recursive: true}));
  const path = join(root, '.operations', 'sale');
  assert.throws(() => withReleaseJournal(path, root, () => assert.fail()), /Missing private release journal/);
  assert.equal(existsSync(join(root, '.operations')), false);
  mkdirSync(path, {recursive: true, mode: 0o700});
  chmodSync(path, 0o755);
  assert.throws(() => withReleaseJournal(path, root, () => assert.fail()), /0700/);
  chmodSync(path, 0o700);
  assert.equal(await withReleaseJournal(path, root, () => 'verified'), 'verified');
});

test('a release signature binds nonce, destination, exact payload, fees, Sepolia and the admin', async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const admin = wallet.address.toLowerCase();
  const nonce = 10;
  const plan = {admin, address: getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase(), nonce};
  const to = '0x' + 'a'.repeat(40);
  const data = '0xabcd';
  const tx = {type: 'legacy', gas: 30_000n, gasPrice: 1_000n, value: 0n, chainId: 11155111, nonce, data, to};
  const step = {nonce, to, dataHash: keccak256(data), gasLimit: '30000', gasPrice: '1000', maximumFeeWei: '30000000'};
  const raw = await wallet.signTransaction(tx);
  await validateRaw(raw, plan, step);
  for (const mutation of [{nonce: nonce + 1}, {to: null}, {chainId: 1}, {data: '0x03'}, {gas: 100_000n}, {gasPrice: 2_000n}, {value: 1n}]) {
    await assert.rejects(validateRaw(await wallet.signTransaction({...tx, ...mutation}), plan, step));
  }
});

test('deployment quotes fit transaction gas and authorized fee ceilings', () => {
  const fees = boundedFees(16_600_000n, 100n);
  assert.equal(BigInt(fees.gasLimit), transactionGasCap);
  assert.equal(BigInt(fees.maximumFeeWei), transactionGasCap * BigInt(fees.gasPrice));
  assert.throws(() => boundedFees(transactionGasCap + 1n, 100n));
  assert.throws(() => boundedFees(10_000_000n, 10_000_000_000n));
});

test('the live-sized deployment remains inside its fee ceiling after the gas clamp', () => {
  const fee = boundedFees(16_630_825n, 180_000_000n);
  assert.equal(fee.gasLimit, '16777216');
  assert.equal(fee.maximumFeeWei, (16_777_216n * 270_000_000n).toString());
});

function testJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dmx-sale-recovery-'));
  t.after(() => rmSync(dir, {recursive: true}));
  const filename = name => join(dir, name + '.json');
  return {has: name => existsSync(filename(name)), record: name => JSON.parse(readFileSync(filename(name), 'utf8')),
    save: (name, value) => writeTarotJsonOnce(filename(name), value)};
}

test('legacy signed records survive replacement retries and stale fee requests', async t => {
  const journal = testJournal(t);
  const original = {hash: 'a', raw: 'first', step: {gasPrice: '1000', gasLimit: '50000', maximumFeeWei: '50000000', nonce: 10}};
  journal.save('open-signed', original);
  const request = {hash: 'a', price: 1500n};
  let signed = 0;
  const replacement = step => { signed++; return {hash: 'b', raw: 'second', step}; };
  const append = (request, signPending = replacement) => appendReplacement('open', readAttempts('open', journal), request, 0n, journal, signPending);
  await append(request, () => null);
  assert.equal(readAttempts('open', journal).length, 1);
  await append(request);
  await append(request);
  await assert.rejects(append({...request, price: 2000n}), /already has/);
  await assert.rejects(append({hash: 'wrong', price: 1300n}), /recent/);
  assert.equal(signed, 1);
  assert.deepEqual(readAttempts('open', journal)[0], original);
  assert.equal(readAttempts('open', journal)[1].replaces, original.hash);
  await append({hash: 'b', price: 2000n}, step => ({hash: 'c', raw: 'third', step}));
  await assert.rejects(append(request), /superseded/);
  assert.equal(signed, 1);
});

test('restored historical proofs require the complete signed deployment and replacement chain', async t => {
  const journal = testJournal(t);
  const wallet = privateKeyToAccount(generatePrivateKey());
  const admin = wallet.address.toLowerCase();
  const collection = '0x' + '27'.repeat(20);
  const artifact = {abi: parseAbi(['constructor(address collection,address admin,uint256[] ids)']), bytecode: {object: '0x6000'}};
  const eligible = [7];
  const data = encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object, args: [collection, admin, [7n]]});
  const nonce = 3;
  const plan = {collection, admin, nonce, count: 1, address: getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase(),
    creationCodeHash: keccak256(data)};
  const gas = 100_000n;
  async function sign(price) {
    const raw = await wallet.signTransaction({type: 'legacy', chainId: 11155111, nonce, data, gas, gasPrice: price, value: 0n});
    return {raw, hash: keccak256(raw), step: {nonce, to: null, dataHash: keccak256(data), gasPrice: price.toString(),
      gasLimit: gas.toString(), maximumFeeWei: (price * gas).toString()}};
  }
  const first = await sign(1000n);
  const second = {...await sign(1200n), replaces: first.hash};
  const read = store => validateReleaseRecords(['deploy'], store, plan, artifact, eligible);
  journal.save('deploy-signed', first);
  assert.deepEqual(await read(journal), {});
  journal.save('deploy-signed-1', second);
  function receipt(attempt, height) {
    return {hash: attempt.hash, nonce, gasUsed: 30_000, feeWei: (30_000n * BigInt(attempt.step.gasPrice)).toString(),
      block: height, blockHash: toHex(height, {size: 32}), remaining: 1, open: false, runtimeHash: toHex(7, {size: 32}),
      owner: admin, pendingOwner: zeroAddress};
  }
  journal.save('deploy-verified', receipt(first, 105));
  journal.save('deploy-verified-1', receipt(second, 108));
  const current = receipt(first, 106);
  journal.save('deploy-verified-2', current);
  assert.deepEqual(await read(journal), {deploy: current});
  const missing = {...journal, has: name => name !== 'deploy-signed-1' && journal.has(name)};
  await assert.rejects(read(missing), /no matching signed transaction/);
  const wrongBytes = {...journal, record: name => name === 'deploy-signed-1' ? {...second, raw: first.raw} : journal.record(name)};
  await assert.rejects(read(wrongBytes), /Expected values to be strictly equal/);
  const missingOriginal = {...journal, record: name => name === 'deploy-signed' ? {...first, replaces: second.hash} : journal.record(name)};
  await assert.rejects(read(missingOriginal), /Original signed transaction is missing/);
});

test('legacy verification evidence is retained when a winner is canonically re-included or changes', t => {
  const journal = testJournal(t);
  const first = {hash: 'a', blockHash: 'block-1', feeWei: '20'};
  journal.save('deploy-verified', first);
  saveProof('deploy', first, journal);
  const revised = {...first, blockHash: 'block-2'};
  saveProof('deploy', revised, journal);
  saveProof('deploy', revised, journal);
  const alternative = {hash: 'b', blockHash: 'block-3', feeWei: '25'};
  saveProof('deploy', alternative, journal);
  assert.deepEqual(journal.record('deploy-verified-2'), alternative);
  assert.deepEqual(journal.record('deploy-verified'), first);
  assert.deepEqual(journal.record('deploy-verified-1'), revised);
  assert.ok(!journal.has('deploy-verified-3'));
  assert.throws(() => saveProof('deploy', {...alternative, feeWei: '77'}, journal), /inconsistent/i);
});


test('a returning inclusion must match any saved revision before appending its new canonical proof', t => {
  const journal = testJournal(t);
  const proof = {hash: 'a', blockHash: 'block-1', gasUsed: 100};
  const other = {hash: 'b', blockHash: 'block-2', gasUsed: 125};
  saveProof('deploy', proof, journal);
  saveProof('deploy', other, journal);
  assert.throws(() => saveProof('deploy', {...proof, gasUsed: 101}, journal), /Inconsistent evidence/);
  assert.throws(() => saveProof('deploy', {...proof, hash: 'b'}, journal), /Inconsistent evidence/);
  assert.ok(!journal.has('deploy-verified-2'));
  saveProof('deploy', proof, journal);
  assert.deepEqual(journal.record('deploy-verified-2'), proof);
});

test('same-block sibling proofs share the final state but retain their individual receipt details', t => {
  const journal = testJournal(t);
  const proof = {hash: 'a', block: 40, blockHash: 'block-40', gasUsed: 100, remaining: 496, open: true};
  const sibling = {...proof, hash: 'b', gasUsed: 104};
  saveProof('deploy', proof, journal);
  assert.throws(() => checkCanonicalProof('open', journal, {...sibling, remaining: 495}), /same block/);
  saveProof('open', sibling, journal);
  assert.doesNotThrow(() => checkCanonicalProof('open', journal, sibling));
});

test('canonical end-of-block state can only advance through ordered successful signed receipts', async () => {
  const receipt = {blockNumber: '0x28', blockHash: 'block-40', transactionIndex: '0x04', status: '0x1'};
  const later = i => ({...receipt, transactionIndex: toHex(i)});
  const receipts = {nominate: [later(5)], accept: [later(7)], open: [later(8)]};
  const last = rows => lastStepInReceiptBlock('deploy', receipt, name => rows[name]);
  assert.equal(await last(receipts), 'open');
  assert.equal(await last({...receipts, open: [null]}), 'accept');
  assert.equal(await last({nominate: [], accept: [], open: []}), 'deploy');
  await assert.rejects(last({...receipts, accept: []}), /intervening signed receipt/);
  await assert.rejects(last({...receipts, accept: [later(4)]}), /out of order/);
  await assert.rejects(last({...receipts, accept: [{...later(7), status: '0x0'}]}), /reverted/);
  await assert.rejects(last({...receipts, accept: [{...later(7), blockNumber: '0x30'}]}), /height/);
});

test('a saved alternative must be orphaned when its claimed block lies within the verification anchor', async t => {
  const journal = testJournal(t);
  const proof = {hash: 'a', block: 100, blockHash: 'block-100'};
  const old = {hash: 'b', block: 110, blockHash: 'block-alternate'};
  journal.save('open-verified', old);
  let canonical = 'block-110';
  const client = {getBlock: async ({blockNumber}) => { assert.equal(blockNumber, 110n); return {hash: canonical}; }};
  await checkArchivedBlocks(client, 'open', journal, proof, 115n);
  canonical = old.blockHash;
  await checkArchivedBlocks(client, 'open', journal, proof, 105n);
  await assert.rejects(checkArchivedBlocks(client, 'open', journal, proof, 115n), /different canonical inclusion/);
});

test('sellout evidence checks the inventory connection action and skips price verification', async () => {
  let clicked = false;
  const stock = {waitFor: async () => {}, innerText: async () => 'Sold out'};
  const page = {
    locator: selector => selector === '.mint-panel__remaining' ? {filter: () => stock} : ({
      filter: ({hasText}) => ({waitFor: async () => assert.match('Connect wallet', hasText)}),
      isEnabled: async () => true,
      click: async () => { clicked = true; },
    }),
    getByRole: role => ({
      filter: ({hasText}) => ({waitFor: async () => {
        assert.equal(role, 'status');
        assert.ok(clicked);
        assert.match('No Ethereum wallet found.', hasText);
      }}),
    }),
  };
  assert.deepEqual(await checkPurchaseControls(page, 0),
    {maximumSelectable: 0, displayedPriceVerified: false, inventoryConnectActionVerified: true});
  for (const label of ['Sold out', '498 left']) {
    stock.innerText = async () => label;
    await assert.rejects(checkPurchaseControls(page, 499), /Displayed stock differs/);
  }
});

test('browser acceptance checks the exact configured ETH price for one card and the selected batch', async () => {
  let quantity = '1';
  const labels = [];
  const page = {
    locator: selector => selector === '.mint-panel__remaining'
      ? {filter: () => ({waitFor: async () => {}, innerText: async () => '003 left'})}
      : {isEnabled: async () => true, getByText: (text, options) => ({waitFor: async () => {
        assert.equal(options.exact, true);
        labels.push([quantity, text]);
      }})},
    getByRole: () => ({getAttribute: async () => '3', press: async () => { quantity = '3'; }, inputValue: async () => quantity}),
  };
  await checkPurchaseControls(page, 3, '12000000000000001');
  assert.deepEqual(labels, [['1', '0.012000000000000001 ETH'], ['3', '0.036000000000000003 ETH']]);
});
