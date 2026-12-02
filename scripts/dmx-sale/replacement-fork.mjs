import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeFunctionResult, encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseAbi,
  parseEventLogs, stringToHex, toHex, zeroAddress } from 'viem';
import { startAnvil } from '../../cloud/workers/api/runtime-test/anvil.ts';
import { matchingRuntime } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import { ethereumSignerAddress, signDigest } from '../../shared/ethereum/crypto.ts';
import { tarotClaimDigest } from '../../shared/ethereum/tarotCrypto.ts';
import { forkReadsOnly } from './mainnet-fork.mjs';
import { buildInput, transactionGasCap } from './controller-build.mjs';
import { admin, collection, digest, ids, release, root } from './sepolia.mjs';
import { oldControllerAbi } from './replacementSupport.mjs';

const oldRelease = JSON.parse(readFileSync(new URL('../../releases/dmx-sale-sepolia-v1/deployment.json', import.meta.url), 'utf8'));
const allocator = '0xdd93193919e43ef6df8bfb17ae255352406fd5e2';
const buyer = '0x414a55d5c383fd6ec2ba3e04e4a410c764a1009d';
const collectionAbi = parseAbi(['function owner() view returns(address)', 'function pendingOwner() view returns(address)',
  'function quoteSigner() view returns(address)', 'function mintingPaused() view returns(bool)',
  'function redemptionsPaused() view returns(bool)', 'function issued(uint256) view returns(bool)',
  'function ownerOf(uint256) view returns(address)', 'function balanceOf(address) view returns(uint256)',
  'function claimTo(address,uint256,uint256,bytes)']);
const calldata = (abi, functionName, args = []) => encodeFunctionData({abi, functionName, args});

export async function dispatchForkRead(payload, forward) {
  if (forkReadsOnly(payload)) return forward(payload);
  const denied = call => ({jsonrpc: '2.0', id: call?.id ?? null,
    error: {code: -32601, message: 'Unsupported method on read-only fork proxy'}});
  return Array.isArray(payload) ? payload.map(denied) : denied(payload);
}

export function remainingForkCards(flags, remaining) {
  assert.ok(Array.isArray(flags) && flags.length === ids.length && flags.every(value => typeof value === 'boolean'), 'Invalid issuance snapshot');
  const available = ids.filter((_, index) => !flags[index]);
  assert.equal(available.length, remaining, 'Old public inventory does not match original-card issuance');
  assert.ok(available.length >= 3, 'At least three unissued cards are required for the local rehearsal');
  return available;
}

async function readOnlyProxy() {
  const url = process.env.ETHEREUM_TAROT_RPC_URL || (process.env.ALCHEMY_API_KEY &&
    'https://eth-sepolia.g.alchemy.com/v2/' + encodeURIComponent(process.env.ALCHEMY_API_KEY));
  assert.ok(url && new URL(url).protocol === 'https:', 'Configure the existing Sepolia HTTPS RPC');
  const counts = {forwardedReads: 0, blockedRequests: 0};
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      let body = '';
      for await (const chunk of request) {body += chunk; assert.ok(body.length <= 512_000);}
      const payload = JSON.parse(body);
      if (!forkReadsOnly(payload)) ++counts.blockedRequests;
      const result = await dispatchForkRead(payload, async value => {
        counts.forwardedReads += Array.isArray(value) ? value.length : 1;
        const upstream = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(value), redirect: 'error', signal: AbortSignal.timeout(30_000)});
        assert.ok(upstream.ok, 'Archive RPC read failed');
        return upstream.json();
      });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(result));
    } catch {response.writeHead(502); response.end('Sepolia archive read unavailable');}
  });
  await new Promise((ready, fail) => {server.once('error', fail); server.listen(0, '127.0.0.1', ready);});
  const rpcUrl = `http://127.0.0.1:${server.address().port}`;
  let nextId = 0;
  return {rpcUrl, counts, async rpc(method, params = []) {
    const response = await fetch(rpcUrl, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: ++nextId, method, params}), signal: AbortSignal.timeout(35_000)});
    const result = await response.json();
    assert.ok(response.ok && !result.error && result.result !== undefined, result.error?.message || 'Archive proxy read failed');
    return result.result;
  }, stop() {server.closeAllConnections(); server.close();}};
}

async function rehearse(anvil, artifact, anchor, liveConfig) {
  const rpc = anvil.rpc;
  assert.ok(new URL(anvil.rpcUrl).hostname === '127.0.0.1', 'Local transactions require loopback Anvil');
  assert.equal(await rpc('eth_chainId', []), '0xaa36a7');
  assert.equal((await rpc('eth_getBlockByNumber', ['latest', false])).hash, anchor.hash, 'Fork anchor mismatch');
  const view = async (to, abi, functionName, args = []) => decodeFunctionResult({abi, functionName,
    data: await rpc('eth_call', [{to, data: calldata(abi, functionName, args)}, 'latest'])});
  const transactions = [];
  const send = async transaction => {
    const estimated = BigInt(await rpc('eth_estimateGas', [transaction]));
    const gas = (estimated * 120n + 99n) / 100n;
    assert.ok(gas > 0n && gas <= transactionGasCap, 'Local transaction exceeds the gas cap');
    const hash = await rpc('eth_sendTransaction', [{...transaction, gas: toHex(gas)}]);
    for (let attempt = 0; attempt < 100; ++attempt) {
      const receipt = await rpc('eth_getTransactionReceipt', [hash]);
      if (receipt) {
        assert.equal(receipt.status, '0x1', 'Local rehearsal transaction reverted');
        transactions.push({hash, gasUsed: Number(BigInt(receipt.gasUsed))});
        return receipt;
      }
      await delay(100);
    }
    throw new Error('Local rehearsal transaction did not mine');
  };
  const old = oldRelease.controller;
  assert.equal(keccak256(await rpc('eth_getCode', [old, 'latest'])), oldRelease.runtimeHash, 'Pinned old controller changed');
  assert.equal(keccak256(await rpc('eth_getCode', [collection, 'latest'])), release.runtimeKeccak256, 'Pinned collection changed');
  assert.equal((await view(collection, collectionAbi, 'owner')).toLowerCase(), old);
  assert.equal(await view(collection, collectionAbi, 'pendingOwner'), zeroAddress);
  assert.equal((await view(old, oldControllerAbi, 'owner')).toLowerCase(), admin);
  assert.equal((await view(old, oldControllerAbi, 'collection')).toLowerCase(), collection);
  const unitPrice = await view(old, oldControllerAbi, 'PRICE');
  assert.ok(unitPrice > 0n);
  assert.equal(unitPrice.toString(), liveConfig.priceWei);
  const control = () => Promise.all(['quoteSigner', 'mintingPaused', 'redemptionsPaused'].map(name => view(collection, collectionAbi, name)));
  const before = await control();
  assert.equal(before[0].toLowerCase(), release.quoteSigner);
  assert.equal(before[1], false);
  const flags = [];
  for (let offset = 0; offset < ids.length; offset += 32) flags.push(...await Promise.all(ids.slice(offset, offset + 32)
    .map(id => view(collection, collectionAbi, 'issued', [BigInt(id)]))));
  const available = remainingForkCards(flags, Number(await view(old, oldControllerAbi, 'remaining')));
  assert.ok(liveConfig.remaining <= available.length, 'Public supply is newer than the frozen finalized snapshot');
  const issuedIds = ids.filter((_, index) => flags[index]);
  const oldReceiptOwners = await Promise.all(issuedIds.map(id => view(collection, collectionAbi, 'ownerOf', [BigInt(999_999 + id)])));
  const oldBalance = await rpc('eth_getBalance', [old, 'latest']);
  const oldTokenBalance = await view(collection, collectionAbi, 'balanceOf', [old]);
  assert.ok(![admin, collection, old, buyer].includes(allocator), 'Allocation operator must be separate');
  for (const account of [admin, allocator, buyer]) {
    await rpc('anvil_impersonateAccount', [account]);
    await rpc('anvil_setBalance', [account, toHex(10n ** 20n)]);
  }
  await send({from: admin, to: old, data: calldata(oldControllerAbi, 'setSaleOpen', [false])});
  const nonce = BigInt(await rpc('eth_getTransactionCount', [admin, 'latest']));
  const controller = getContractAddress({from: admin, nonce}).toLowerCase();
  const deployed = await send({from: admin, value: '0x0', data: encodeDeployData({abi: artifact.abi,
    bytecode: artifact.bytecode.object, args: [collection, admin, available.map(BigInt), unitPrice]})});
  assert.equal(deployed.contractAddress.toLowerCase(), controller);
  const runtime = await rpc('eth_getCode', [controller, 'latest']);
  assert.ok(matchingRuntime(artifact.deployedBytecode.object, runtime, artifact.deployedBytecode.immutableReferences ?? {}));
  const sale = (name, args = []) => view(controller, artifact.abi, name, args);
  assert.equal(await sale('saleOpen'), false);
  assert.equal(await sale('PRICE'), unitPrice);
  await send({from: admin, to: old, data: calldata(oldControllerAbi, 'transferCollectionOwnership', [controller])});
  await send({from: admin, to: controller, data: calldata(artifact.abi, 'acceptCollectionOwnership')});
  await send({from: admin, to: controller, data: calldata(artifact.abi, 'setAllocationOperator', [allocator])});
  assert.equal((await view(collection, collectionAbi, 'owner')).toLowerCase(), controller);
  assert.equal(await view(collection, collectionAbi, 'pendingOwner'), zeroAddress);
  assert.deepEqual(await control(), before);
  await send({from: admin, to: controller, data: calldata(artifact.abi, 'setSaleOpen', [true])});
  assert.equal(await sale('remaining'), BigInt(available.length));
  const purchase = await send({from: buyer, to: controller, value: toHex(unitPrice), data: calldata(artifact.abi, 'buy', [1n])});
  const purchaseEvents = parseEventLogs({abi: artifact.abi, eventName: 'CardsPurchased',
    logs: purchase.logs.filter(log => log.address.toLowerCase() === controller)});
  assert.equal(purchaseEvents.length, 1);
  const purchased = purchaseEvents[0].args.cardIds.map(Number);
  assert.equal(purchased.length, 1);
  assert.equal((await view(collection, collectionAbi, 'ownerOf', [BigInt(purchased[0])])).toLowerCase(), buyer);
  assert.equal((await view(collection, collectionAbi, 'ownerOf', [BigInt(999_999 + purchased[0])])).toLowerCase(), controller);
  const orderId = keccak256(stringToHex(`dmx-sepolia-replacement-rehearsal:${anchor.hash}`));
  const allocate = quantity => ({from: allocator, to: controller, value: '0x0', data: calldata(artifact.abi, 'allocatePaidOrder', [orderId, quantity])});
  const allocatedReceipt = await send(allocate(2n));
  const allocated = (await sale('allocatedCards', [orderId])).map(Number);
  assert.equal(allocated.length, 2);
  assert.equal(new Set([...purchased, ...allocated]).size, 3);
  assert.ok(allocated.every(id => available.includes(id)));
  for (const id of allocated) {
    assert.equal(await view(collection, collectionAbi, 'issued', [BigInt(id)]), false);
    assert.equal(await view(collection, collectionAbi, 'issued', [BigInt(999_999 + id)]), false);
    assert.equal(await sale('allocationOrderOf', [BigInt(id)]), orderId);
  }
  assert.equal(await sale('remaining'), BigInt(available.length - 3));
  assert.equal(await sale('allocatedCount'), 2n);
  const replay = await send(allocate(2n));
  assert.deepEqual((await sale('allocatedCards', [orderId])).map(Number), allocated);
  assert.equal(await sale('remaining'), BigInt(available.length - 3));
  assert.equal(parseEventLogs({abi: artifact.abi, eventName: 'PaidOrderAllocated', logs: replay.logs}).length, 0);
  await assert.rejects(rpc('eth_call', [allocate(1n), 'latest']));
  await assert.rejects(rpc('eth_call', [{...allocate(2n), from: buyer}, 'latest']));
  const localSignerKey = `0x${'11'.repeat(32)}`;
  await send({from: admin, to: controller, data: calldata(artifact.abi, 'setQuoteSigner', [ethereumSignerAddress(localSignerKey)])});
  const deadline = Number(BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp)) + 600;
  const signature = signDigest(localSignerKey, tarotClaimDigest({chainId: 11155111, contractAddress: collection,
    tokenId: allocated[0], wallet: buyer, deadline}));
  await send({from: allocator, to: collection, value: '0x0', data: calldata(collectionAbi, 'claimTo', [buyer, BigInt(allocated[0]), BigInt(deadline), signature])});
  assert.equal((await view(collection, collectionAbi, 'ownerOf', [BigInt(allocated[0])])).toLowerCase(), buyer);
  assert.equal((await view(collection, collectionAbi, 'ownerOf', [BigInt(999_999 + allocated[0])])).toLowerCase(), buyer);
  assert.equal(await view(collection, collectionAbi, 'issued', [BigInt(allocated[1])]), false);
  await send({from: admin, to: controller, data: calldata(artifact.abi, 'setQuoteSigner', [before[0]])});
  assert.deepEqual(await control(), before);
  await send(allocate(2n));
  assert.deepEqual((await sale('allocatedCards', [orderId])).map(Number), allocated);
  assert.equal(await sale('remaining'), BigInt(available.length - 3));
  assert.equal(await sale('allocatedCount'), 2n);
  assert.equal(await view(old, oldControllerAbi, 'saleOpen'), false);
  assert.equal(await rpc('eth_getBalance', [old, 'latest']), oldBalance);
  assert.equal(await view(collection, collectionAbi, 'balanceOf', [old]), oldTokenBalance);
  assert.deepEqual(await Promise.all(issuedIds.map(id => view(collection, collectionAbi, 'ownerOf', [BigInt(999_999 + id)]))), oldReceiptOwners);
  for (const account of [admin, allocator, buyer]) await rpc('anvil_stopImpersonatingAccount', [account]);
  return {chainId: 11155111, forkBlock: Number(BigInt(anchor.number)), forkBlockHash: anchor.hash,
    pinnedOldController: true, pinnedCollection: true, initialRemaining: available.length, originalReservedCount: ids.length,
    initialIssuedCount: issuedIds.length, poolSha256: digest(available), controllerRuntimeHash: keccak256(runtime),
    priceWei: unitPrice.toString(), nativePurchasedCount: 1, paidAllocatedCount: 2,
    paidAllocationInitiallyUnminted: true, remaining: available.length - 3, replayPreservedAllocation: true,
    mismatchedQuantityRejected: true, unauthorizedAllocatorRejected: true,
    originalClaimPairSemanticsVerifiedLocally: true, localClaimedCount: 1, paidUnclaimedCount: 1,
    oldProceedsPreserved: true, oldReceiptCustodyPreserved: true, signerAndPauseControlsPreserved: true,
    allocationTransactionHash: allocatedReceipt.transactionHash, transactions};
}

async function main() {
  const {artifact} = buildInput('DMXSaleControllerV2');
  const proxy = await readOnlyProxy();
  let anvil;
  try {
    assert.equal(await proxy.rpc('eth_chainId'), '0xaa36a7', 'Archive RPC must be Sepolia');
    await assert.rejects(proxy.rpc('eth_sendRawTransaction', ['0x']), /Unsupported method/);
    const anchor = await proxy.rpc('eth_getBlockByNumber', ['finalized', false]);
    assert.ok(anchor?.number && /^0x[0-9a-f]{64}$/.test(anchor.hash));
    const response = await fetch('https://api.mons.shop/ethereum/dmx-sale/config', {headers: {Origin: 'https://mons.shop'},
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000)});
    assert.ok(response.ok, 'Active Sepolia configuration unavailable');
    const config = await response.json();
    assert.ok(config.chainId === 11155111 && config.collectionAddress === collection && config.controllerAddress === oldRelease.controller,
      'The active storefront no longer uses the pinned old controller');
    anvil = await startAnvil({chainId: 11155111, hardfork: 'osaka', enableTxGasLimit: true, rpcTimeoutMs: 30_000});
    await anvil.rpc('anvil_reset', [{forking: {jsonRpcUrl: proxy.rpcUrl, blockNumber: Number(BigInt(anchor.number))}}]);
    const result = await rehearse(anvil, artifact, anchor, config);
    assert.equal((await proxy.rpc('eth_getBlockByNumber', [anchor.number, false])).hash, anchor.hash, 'Live anchor changed during rehearsal');
    const parent = resolve(root, '.cache/dmx-sale');
    mkdirSync(parent, {recursive: true});
    const output = mkdtempSync(resolve(parent, 'sepolia-replacement-fork-'));
    const evidence = {checkedAt: new Date().toISOString(), mode: 'local-anvil-sepolia-fork', publicWrites: 0,
      upstreamReadOnly: true, ...result, upstream: proxy.counts};
    writeFileSync(resolve(output, 'rehearsal.json'), JSON.stringify(evidence, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    console.log(JSON.stringify({output, ...evidence}, null, 2));
  } finally {
    try {await anvil?.stop();} finally {proxy.stop();}
  }
}

if (import.meta.main) main().catch(error => {
  console.error(String(error?.message || 'Local replacement rehearsal failed').split('\n')[0].replace(/https?:\/\/\S+/gi, '[endpoint]'));
  process.exitCode = 1;
});
