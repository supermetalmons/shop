import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {decodeFunctionResult, encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseAbi,
  parseEventLogs, stringToHex, toHex, zeroAddress} from 'viem';
import {generatePrivateKey} from 'viem/accounts';
import {startAnvil} from '../../cloud/workers/api/runtime-test/anvil.ts';
import {matchingRuntime} from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import {ethereumSignerAddress, signDigest} from '../../shared/ethereum/crypto.ts';
import {tarotClaimDigest} from '../../shared/ethereum/tarotCrypto.ts';
import deployments from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import mainnetRelease from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {buildInput, transactionGasCap} from './controller-build.mjs';
import {admin, collection, digest, mainnetProvider, reservedIds, root, safeMainnetFailure, unitPriceWei} from './mainnet-state.mjs';

const allocator = '0x' + 'a110ca7e'.padStart(40, '0');
const buyer = '0x' + 'a11ce'.padStart(40, '0');
const holder = '0x' + 'b0b'.padStart(40, '0');
const allowedReads = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash',
  'eth_getBalance', 'eth_getCode', 'eth_getStorageAt', 'eth_getTransactionCount', 'eth_getTransactionByHash',
  'eth_getTransactionReceipt', 'eth_getProof', 'eth_getAccountInfo', 'eth_gasPrice', 'eth_feeHistory', 'net_version']);
const collectionAbi = parseAbi(['function owner() view returns(address)', 'function pendingOwner() view returns(address)',
  'function quoteSigner() view returns(address)', 'function renderer() view returns(address)',
  'function mintingPaused() view returns(bool)', 'function redemptionsPaused() view returns(bool)',
  'function issued(uint256) view returns(bool)', 'function ownerOf(uint256) view returns(address)',
  'function balanceOf(address) view returns(uint256)', 'function transferOwnership(address)',
  'function claimTo(address,uint256,uint256,bytes)']);
const calldata = (abi, functionName, args = []) => encodeFunctionData({abi, functionName, args});

export async function existingMainnetV2ForkController(rpc, artifact, anchor, release = mainnetRelease) {
  const view = async (address, abi, functionName) => decodeFunctionResult({abi, functionName,
    data: await rpc('eth_call', [{to: address, data: calldata(abi, functionName)}, 'latest'])});
  const owner = (await view(collection, collectionAbi, 'owner')).toLowerCase();
  assert.equal(await view(collection, collectionAbi, 'pendingOwner'), zeroAddress);
  if (owner === admin) return null;
  assert.equal(release.chainId, 1);
  assert.equal(release.contractName, 'DMXSaleControllerV2');
  assert.equal(release.collection, collection);
  assert.equal(release.controllerOwner, admin);
  assert.equal(owner, release.controller, 'The collection owner is not the verified mainnet V2 controller');
  assert.equal(release.collectionOwner, release.controller);
  assert.equal(release.unitPriceWei, unitPriceWei);
  assert.equal(release.allTransactionsFinalized, true);
  assert.match(release.allocationOperator, /^0x[0-9a-f]{40}$/);
  assert.ok(![zeroAddress, admin, collection, release.controller, buyer, holder].includes(release.allocationOperator));
  for (const name of ['deploy', 'nominate', 'accept', 'allocator']) {
    const proof = release.transactions[name];
    assert.ok(proof?.finalized === true && Number.isSafeInteger(proof.block) && proof.block > 0 &&
      BigInt(proof.block) <= BigInt(anchor.number), 'Fork anchor must include the finalized controller handoff');
    const block = await rpc('eth_getBlockByNumber', [toHex(proof.block), false]);
    assert.equal(block?.hash, proof.blockHash, 'The published controller handoff is not canonical at the fork anchor');
  }
  const runtime = await rpc('eth_getCode', [owner, 'latest']);
  assert.equal(keccak256(runtime), release.runtimeKeccak256, 'The deployed V2 runtime differs from its verified release');
  assert.ok(matchingRuntime(artifact.deployedBytecode.object, runtime, artifact.deployedBytecode.immutableReferences ?? {}),
    'The current V2 build differs from the deployed controller');
  const expected = {collection, owner: admin, pendingOwner: zeroAddress, PRICE: BigInt(unitPriceWei), MAX_QUANTITY: 15n,
    remaining: 499n, allocatedCount: 0n, saleOpen: false, allocationOperator: release.allocationOperator};
  for (const [name, value] of Object.entries(expected)) {
    const actual = await view(owner, artifact.abi, name);
    assert.equal(typeof actual === 'string' ? actual.toLowerCase() : actual, value, `Unexpected deployed V2 ${name}`);
  }
  return {controller: owner, allocator: release.allocationOperator, runtime};
}

export function mainnetV2ForkReadsOnly(payload) {
  const calls = Array.isArray(payload) ? payload : [payload];
  return calls.length > 0 && calls.length <= 100 && calls.every(call => call && typeof call === 'object' &&
    call.jsonrpc === '2.0' && allowedReads.has(call.method) && (call.params === undefined || Array.isArray(call.params)));
}

export async function dispatchMainnetV2ForkRead(payload, forward) {
  if (mainnetV2ForkReadsOnly(payload)) return forward(payload);
  const denied = call => ({jsonrpc: '2.0', id: call?.id ?? null,
    error: {code: -32601, message: 'Unsupported method on read-only mainnet fork proxy'}});
  return Array.isArray(payload) ? payload.map(denied) : denied(payload);
}

export function requireLocalForkEndpoint(value) {
  const url = new URL(value);
  assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) > 0 &&
    url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password,
  'Local rehearsal transactions require loopback Anvil');
}

export function localForkRpc(anvil) {
  requireLocalForkEndpoint(anvil.rpcUrl);
  return (method, params = []) => {
    requireLocalForkEndpoint(anvil.rpcUrl);
    return anvil.rpc(method, params);
  };
}

export function mainnetV2CreationData(artifact) {
  assert.deepEqual(artifact.abi.find(entry => entry.type === 'constructor')?.inputs.map(input => input.type),
    ['address', 'address', 'uint256[]', 'uint256'], 'The rehearsal requires the V2 constructor');
  assert.equal(reservedIds.length, 499);
  assert.equal(new Set(reservedIds).size, reservedIds.length);
  assert.ok(reservedIds.every((id, index) => Number.isInteger(id) && id > (reservedIds[index - 1] ?? 0) && id <= 777));
  assert.equal(unitPriceWei, '120000000000000000');
  return encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object,
    args: [collection, admin, reservedIds.map(BigInt), BigInt(unitPriceWei)]});
}

async function readOnlyProxy(provider) {
  const counts = {forwardedReads: 0, blockedRequests: 0, methods: {}};
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/');
      let body = '';
      for await (const chunk of request) { body += chunk; assert.ok(body.length <= 512_000); }
      const payload = JSON.parse(body);
      if (!mainnetV2ForkReadsOnly(payload)) ++counts.blockedRequests;
      const result = await dispatchMainnetV2ForkRead(payload, async value => {
        const forward = async call => {
          ++counts.forwardedReads;
          counts.methods[call.method] = (counts.methods[call.method] ?? 0) + 1;
          try {
            const result = await provider.request({method: call.method, params: call.params ?? []});
            return {jsonrpc: '2.0', id: call.id, result};
          } catch {
            return {jsonrpc: '2.0', id: call.id, error: {code: -32000, message: 'Mainnet archive read unavailable'}};
          }
        };
        return Array.isArray(value) ? Promise.all(value.map(forward)) : forward(value);
      });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(result));
    } catch { response.writeHead(502); response.end('Mainnet archive read unavailable'); }
  });
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ready); });
  const rpcUrl = `http://127.0.0.1:${server.address().port}`;
  let id = 0;
  return {rpcUrl, counts, async rpc(method, params = []) {
    const response = await fetch(rpcUrl, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: ++id, method, params}), signal: AbortSignal.timeout(40_000)});
    const result = await response.json();
    assert.ok(response.ok && !result.error && result.result !== undefined, result.error?.message || 'Archive read failed');
    return result.result;
  }, stop() { server.closeAllConnections(); server.close(); }};
}

async function rehearse(anvil, artifact, anchor) {
  const rpc = localForkRpc(anvil);
  assert.equal(await rpc('eth_chainId'), '0x1');
  assert.equal((await rpc('eth_getBlockByNumber', ['latest', false])).hash, anchor.hash);
  const view = async (address, abi, functionName, args = []) => decodeFunctionResult({abi, functionName,
    data: await rpc('eth_call', [{to: address, data: calldata(abi, functionName, args)}, 'latest'])});
  const token = (name, args = []) => view(collection, collectionAbi, name, args);
  assert.equal(keccak256(await rpc('eth_getCode', [collection, 'latest'])), deployments.collection.runtimeKeccak256);
  const existing = await existingMainnetV2ForkController(rpc, artifact, anchor);
  const allocationOperator = existing?.allocator ?? allocator;
  const controls = () => Promise.all(['quoteSigner', 'renderer', 'mintingPaused', 'redemptionsPaused'].map(name => token(name)));
  const originalControls = await controls();
  assert.equal(originalControls[0].toLowerCase(), deployments.collection.quoteSigner);
  assert.equal(originalControls[2], false, 'Existing NFC claims must remain available');
  for (let offset = 0; offset < reservedIds.length; offset += 32) {
    const flags = await Promise.all(reservedIds.slice(offset, offset + 32).flatMap(id =>
      [token('issued', [BigInt(id)]), token('issued', [BigInt(id + 999_999)])]));
    assert.ok(flags.every(issued => issued === false), 'Mainnet reserved inventory is already issued');
  }
  const buyerInitialBalance = await token('balanceOf', [buyer]);
  const holderInitialBalance = await token('balanceOf', [holder]);
  const transactions = [];
  const send = async (step, transaction) => {
    const estimate = BigInt(await rpc('eth_estimateGas', [transaction]));
    const gas = (estimate * 120n + 99n) / 100n;
    assert.ok(gas > 0n && gas <= transactionGasCap, 'Local rehearsal exceeds transaction gas cap');
    const hash = await rpc('eth_sendTransaction', [{...transaction, gas: toHex(gas)}]);
    for (let attempt = 0; attempt < 100; ++attempt) {
      const receipt = await rpc('eth_getTransactionReceipt', [hash]);
      if (receipt) {
        assert.equal(receipt.status, '0x1', `Local rehearsal ${step} reverted`);
        transactions.push({step, gasEstimate: Number(estimate), gasUsed: Number(BigInt(receipt.gasUsed))});
        return receipt;
      }
      await delay(100);
    }
    throw new Error(`Local rehearsal ${step} did not mine`);
  };
  for (const account of [admin, allocationOperator, buyer, holder]) {
    await rpc('anvil_impersonateAccount', [account]);
    await rpc('anvil_setBalance', [account, toHex(100n * 10n ** 18n)]);
  }
  let controller = existing?.controller;
  if (!controller) {
    const nonce = BigInt(await rpc('eth_getTransactionCount', [admin, 'latest']));
    controller = getContractAddress({from: admin, nonce}).toLowerCase();
    assert.equal(await rpc('eth_getCode', [controller, 'latest']), '0x');
    const deployment = await send('deploy-v2-closed', {from: admin, value: '0x0', data: mainnetV2CreationData(artifact)});
    assert.equal(deployment.contractAddress.toLowerCase(), controller);
  }
  const runtime = await rpc('eth_getCode', [controller, 'latest']);
  assert.ok(matchingRuntime(artifact.deployedBytecode.object, runtime, artifact.deployedBytecode.immutableReferences ?? {}));
  const sale = (name, args = []) => view(controller, artifact.abi, name, args);
  const adminCall = (step, name, args = []) => send(step, {from: admin, to: controller, data: calldata(artifact.abi, name, args)});
  const unitPrice = BigInt(unitPriceWei);
  assert.equal(await sale('saleOpen'), false);
  assert.equal(await sale('PRICE'), unitPrice);
  assert.equal(await sale('remaining'), 499n);
  assert.equal(await sale('allocatedCount'), 0n);
  if (!existing) {
    assert.equal(await sale('allocationOperator'), zeroAddress);
    await send('nominate-controller', {from: admin, to: collection, data: calldata(collectionAbi, 'transferOwnership', [controller])});
    assert.equal((await token('owner')).toLowerCase(), admin);
    assert.equal((await token('pendingOwner')).toLowerCase(), controller);
    await adminCall('accept-collection', 'acceptCollectionOwnership');
    await adminCall('configure-allocator', 'setAllocationOperator', [allocationOperator]);
  }
  assert.equal((await token('owner')).toLowerCase(), controller);
  assert.equal(await token('pendingOwner'), zeroAddress);
  assert.equal((await sale('allocationOperator')).toLowerCase(), allocationOperator);
  assert.equal(await sale('saleOpen'), false);
  assert.deepEqual(await controls(), originalControls);
  const controllerInitialTokens = await token('balanceOf', [controller]);
  const controllerInitialBalance = BigInt(await rpc('eth_getBalance', [controller, 'latest']));
  const nativeCall = quantity => ({from: buyer, to: controller, value: toHex(unitPrice * BigInt(quantity)),
    data: calldata(artifact.abi, 'buy', [BigInt(quantity)])});
  const orderId = index => keccak256(stringToHex(`dmx-mainnet-v2-local-rehearsal:${anchor.hash}:${index}`));
  const allocationCall = (order, quantity) => ({from: allocationOperator, to: controller,
    data: calldata(artifact.abi, 'allocatePaidOrder', [order, BigInt(quantity)])});
  await assert.rejects(rpc('eth_call', [nativeCall(1), 'latest']), /revert/i);
  await assert.rejects(rpc('eth_call', [allocationCall(orderId(0), 1), 'latest']), /revert/i);
  await adminCall('open-local-fork-only', 'setSaleOpen', [true]);
  const allocationGas = {};
  for (const quantity of [1, 15]) {
    const estimates = await Promise.all(Array.from({length: 8}, (_, i) =>
      rpc('eth_estimateGas', [allocationCall(orderId(100 + i), quantity)])));
    allocationGas[quantity] = Math.max(...estimates.map(value => Number(BigInt(value))));
  }
  const purchased = [];
  for (const quantity of [1, 15]) {
    const receipt = await send(`native-buy-${quantity}`, nativeCall(quantity));
    const events = parseEventLogs({abi: artifact.abi, eventName: 'CardsPurchased',
      logs: receipt.logs.filter(log => log.address.toLowerCase() === controller)});
    assert.equal(events.length, 1);
    assert.equal(events[0].args.buyer.toLowerCase(), buyer);
    const ids = events[0].args.cardIds.map(Number);
    assert.equal(ids.length, quantity);
    purchased.push(...ids);
    for (const id of ids) {
      assert.equal((await token('ownerOf', [BigInt(id)])).toLowerCase(), buyer);
      assert.equal((await token('ownerOf', [BigInt(id + 999_999)])).toLowerCase(), controller);
      assert.equal(await sale('allocationOrderOf', [BigInt(id)]), `0x${'00'.repeat(32)}`);
    }
  }
  assert.equal(await token('balanceOf', [buyer]), buyerInitialBalance + 16n);
  assert.equal(await token('balanceOf', [controller]), controllerInitialTokens + 16n);
  assert.equal(BigInt(await rpc('eth_getBalance', [controller, 'latest'])), controllerInitialBalance + 16n * unitPrice);
  const allocated = [];
  const orders = [];
  for (const [index, quantity] of [2, 15].entries()) {
    const order = orderId(index + 1);
    const receipt = await send(`paid-allocate-${quantity}`, allocationCall(order, quantity));
    const ids = (await sale('allocatedCards', [order])).map(Number);
    const events = parseEventLogs({abi: artifact.abi, eventName: 'PaidOrderAllocated',
      logs: receipt.logs.filter(log => log.address.toLowerCase() === controller)});
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].args.cardIds.map(Number), ids);
    assert.equal(ids.length, quantity);
    for (const id of ids) {
      assert.equal(await token('issued', [BigInt(id)]), false);
      assert.equal(await token('issued', [BigInt(id + 999_999)]), false);
      assert.equal(await sale('allocationOrderOf', [BigInt(id)]), order);
    }
    allocated.push(...ids);
    orders.push({order, quantity, ids});
    const remaining = await sale('remaining');
    const replay = await send(`replay-allocation-${quantity}`, allocationCall(order, quantity));
    assert.equal(parseEventLogs({abi: artifact.abi, eventName: 'PaidOrderAllocated', logs: replay.logs}).length, 0);
    assert.deepEqual((await sale('allocatedCards', [order])).map(Number), ids);
    assert.equal(await sale('remaining'), remaining);
    await assert.rejects(rpc('eth_call', [allocationCall(order, quantity - 1), 'latest']), /revert/i);
    await assert.rejects(rpc('eth_call', [{...allocationCall(order, quantity), from: buyer}, 'latest']), /revert/i);
  }
  assert.equal(new Set([...purchased, ...allocated]).size, 33);
  assert.ok([...purchased, ...allocated].every(id => reservedIds.includes(id)));
  assert.equal(await token('balanceOf', [controller]), controllerInitialTokens + 16n);
  assert.equal(await sale('allocatedCount'), 17n);
  assert.equal(await sale('remaining'), 466n);
  const localSignerKey = generatePrivateKey();
  await adminCall('install-disposable-local-signer', 'setQuoteSigner', [ethereumSignerAddress(localSignerKey)]);
  const localClaim = async (id, step) => {
    const deadline = BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp) + 600n;
    const signature = signDigest(localSignerKey, tarotClaimDigest({chainId: 1, contractAddress: collection,
      tokenId: id, wallet: holder, deadline}));
    await send(step, {from: allocationOperator, to: collection, data: calldata(collectionAbi, 'claimTo', [holder, BigInt(id), deadline, signature])});
    assert.equal((await token('ownerOf', [BigInt(id)])).toLowerCase(), holder);
    assert.equal((await token('ownerOf', [BigInt(id + 999_999)])).toLowerCase(), holder);
  };
  assert.equal(holderInitialBalance, 0n, 'Quote the sponsored claim against a fresh recipient');
  for (const [index, {ids}] of orders.entries()) await localClaim(ids[0], `claim-allocated-card-${index + 1}`);
  await adminCall('close-local-sale', 'setSaleOpen', [false]);
  await assert.rejects(rpc('eth_call', [nativeCall(1), 'latest']), /revert/i);
  await assert.rejects(rpc('eth_call', [allocationCall(orderId(99), 1), 'latest']), /revert/i);
  let existingClaim;
  for (let id = 1; id <= 777; ++id) {
    if (!reservedIds.includes(id) && !await token('issued', [BigInt(id)])) { existingClaim = id; break; }
  }
  assert.ok(existingClaim, 'An unissued non-sale card is required for the existing-claim rehearsal');
  await localClaim(existingClaim, 'claim-non-sale-card-while-closed');
  await adminCall('restore-original-signer', 'setQuoteSigner', [originalControls[0]]);
  assert.deepEqual(await controls(), originalControls);
  for (const {order, quantity, ids} of orders) {
    const replay = decodeFunctionResult({abi: artifact.abi, functionName: 'allocatePaidOrder',
      data: await rpc('eth_call', [allocationCall(order, quantity), 'latest'])});
    assert.deepEqual(replay.map(Number), ids);
  }
  const issued = [];
  for (let offset = 0; offset < reservedIds.length; offset += 32) issued.push(...await Promise.all(
    reservedIds.slice(offset, offset + 32).map(id => token('issued', [BigInt(id)]))));
  const issuedCount = issued.filter(Boolean).length;
  const remaining = Number(await sale('remaining'));
  assert.equal(issuedCount, 18);
  assert.equal(remaining + purchased.length + allocated.length, 499);
  assert.equal(remaining + issuedCount + allocated.length - orders.length, 499);
  assert.equal(await token('balanceOf', [holder]), holderInitialBalance + 6n);
  assert.equal(await token('balanceOf', [controller]), controllerInitialTokens + 16n);
  assert.equal(await sale('saleOpen'), false);
  assert.equal(await sale('allocatedCount'), 17n);
  for (const account of [admin, allocationOperator, buyer, holder]) await rpc('anvil_stopImpersonatingAccount', [account]);
  return {chainId: 1, forkBlock: Number(BigInt(anchor.number)), forkBlockHash: anchor.hash, collection,
    controller, allocationOperator, reusedExistingController: existing !== null,
    controllerRuntimeKeccak256: keccak256(runtime), sourceSha256: createHash('sha256')
      .update(readFileSync(resolve(root, 'onchain/ethereum/src/DMXSaleControllerV2.sol'))).digest('hex'),
    reserveSha256: digest(reservedIds), originalReservedCount: 499, unitPriceWei,
    closedDeploymentVerified: true, ownershipHandoffVerified: true, allocatorConfigured: true,
    nativePurchaseQuantities: [1, 15], nativePurchasedCount: 16, nativeReceiptCustodyVerified: true,
    paidAllocationQuantities: [2, 15], paidAllocatedCount: 17, paidAllocationInitiallyUnminted: true,
    paidClaimedCount: 2, paidUnclaimedCount: 15, originalClaimPairSemanticsVerifiedLocally: true,
    existingClaimWhileClosedVerifiedLocally: true, controllerRetainedReceipts: 16,
    replayPreservedAllocation: true, mismatchedQuantityRejected: true, unauthorizedAllocatorRejected: true,
    remaining, issuedReservedCount: issuedCount, inventoryAccountingVerified: true,
    finalSaleOpen: false, closedBuyRejected: true, closedNewAllocationRejected: true,
    signerAndPauseControlsPreserved: true, gasMeasurement: 'Local Osaka EVM; not a live mainnet fee estimate',
    allocationGas, freshRecipientClaimGas: transactions.find(tx => tx.step === 'claim-allocated-card-1').gasEstimate, transactions};
}

export async function runMainnetV2Fork() {
  const {artifact} = buildInput('DMXSaleControllerV2');
  assert.equal(createHash('sha256').update(readFileSync(resolve(root, 'onchain/ethereum/src/DMXSaleControllerV2.sol'))).digest('hex'),
    mainnetRelease.acceptedControllerSourceSha256, 'Keep the reviewed V2 controller source unchanged');
  const proxy = await readOnlyProxy(mainnetProvider());
  let anvil;
  try {
    assert.equal(await proxy.rpc('eth_chainId'), '0x1');
    await assert.rejects(proxy.rpc('eth_sendRawTransaction', ['0x']), /Unsupported method/);
    await assert.rejects(proxy.rpc('eth_sendTransaction', [{}]), /Unsupported method/);
    const anchor = await proxy.rpc('eth_getBlockByNumber', ['finalized', false]);
    assert.ok(anchor?.number && /^0x[0-9a-f]{64}$/.test(anchor.hash));
    anvil = await startAnvil({chainId: 1, hardfork: 'osaka', enableTxGasLimit: true, rpcTimeoutMs: 45_000});
    const rpc = localForkRpc(anvil);
    await rpc('anvil_reset', [{forking: {jsonRpcUrl: proxy.rpcUrl, blockNumber: Number(BigInt(anchor.number))}}]);
    const result = await rehearse(anvil, artifact, anchor);
    assert.equal((await proxy.rpc('eth_getBlockByNumber', [anchor.number, false])).hash, anchor.hash);
    const evidence = {checkedAt: new Date().toISOString(), mode: 'local-anvil-mainnet-v2-fork',
      upstreamReadOnly: true, publicWrites: 0, realSigningKeysUsed: false, ...result, upstream: proxy.counts};
    const output = resolve(root, '.cache/mainnet-v2-fork');
    mkdirSync(output, {recursive: true, mode: 0o700});
    const file = resolve(output, `rehearsal-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    return {file, evidence};
  } finally {
    try { await anvil?.stop(); } finally { proxy.stop(); }
  }
}

if (import.meta.main) runMainnetV2Fork().then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => { console.error(safeMainnetFailure(error)); process.exitCode = 1; });
