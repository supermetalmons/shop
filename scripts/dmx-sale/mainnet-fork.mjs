import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {decodeFunctionResult, encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseAbi, parseEventLogs,
  parseTransaction, toHex, zeroAddress} from 'viem';
import {startAnvil} from '../../cloud/workers/api/runtime-test/anvil.ts';
import releases from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import credentials from '../../releases/dmx-mainnet-v1/credential-binding.json' with {type: 'json'};
import reserve from '../../releases/dmx-mainnet-claim-revocation-v1/disabled-ids.json' with {type: 'json'};
import {buildInput, root, transactionGasCap} from './controller-build.mjs';

const {contractAddress: collection, admin} = releases.collection;
const buyer = '0x414a55d5c383fd6ec2ba3e04e4a410c764a1009d';
const abi = parseAbi(['function owner() view returns (address)', 'function pendingOwner() view returns (address)',
  'function transferOwnership(address)', 'function quoteSigner() view returns (address)', 'function mintingPaused() view returns (bool)',
  'function redemptionsPaused() view returns (bool)', 'function ownerOf(uint256) view returns (address)', 'function receiptTokenId(uint256) pure returns (uint256)']);
const reserveHash = '9a04d07878275e4ec296f994876748c0e0cf3b7f82f5d83e78789ec7bc70f5e5';
const hash = value => createHash('sha256').update(value).digest('hex');
const data = (abi, functionName, args = []) => encodeFunctionData({abi, functionName, args});
const reads = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getBalance', 'eth_getCode', 'eth_getStorageAt',
  'eth_getTransactionCount', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getProof', 'eth_gasPrice', 'eth_feeHistory', 'net_version']);

export function validateForkPlan(evidence, plan, reconciliation, artifact) {
  assert.equal(hash(JSON.stringify(reserve)), reserveHash);
  assert.equal(evidence.status, 'unsigned-preparation'); assert.equal(evidence.version, 1);
  assert.equal(plan.version, 1);
  assert.equal(evidence.reserveSha256, reserveHash);
  assert.equal(evidence.chainId, 1); assert.equal(plan.chainId, 1);
  assert.equal(evidence.collection, collection); assert.equal(evidence.admin, admin); assert.equal(plan.from, admin);
  const nonce = evidence.adminLatestNonce;
  assert.ok(Number.isSafeInteger(nonce) && nonce >= 0 && nonce === evidence.adminPendingNonce);
  const controller = getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase();
  assert.equal(controller, plan.predictedController); assert.equal(controller, evidence.controller);
  assert.deepEqual(plan.nonces, [nonce, nonce + 1, nonce + 2]);
  const creation = encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object, args: [collection, admin, reserve.map(BigInt)]});
  assert.equal(keccak256(creation), evidence.build.initcodeKeccak256, 'Rebuild the exact controller used for the unsigned plan');
  const steps = [
    ['deployController', null, creation], ['nominateController', collection, data(abi, 'transferOwnership', [controller])],
    ['acceptCollectionOwnership', controller, data(artifact.abi, 'acceptCollectionOwnership')],
  ];
  assert.equal(plan.transactions.length, steps.length);
  assert.equal(evidence.preparation.length, steps.length, 'Incomplete frozen preparation budget');
  const fees = evidence.fees;
  let aggregateGas = 0n;
  const transactions = plan.transactions.map((row, i) => {
    const [name, to, calldata] = steps[i];
    const tx = parseTransaction(row.unsignedTransaction);
    assert.equal(row.step, name); assert.equal(row.from, admin); assert.equal(row.to, to); assert.equal(row.data, calldata);
    assert.equal(row.nonce, nonce + i); assert.equal(row.chainId, 1); assert.equal(row.valueWei, '0'); assert.equal(row.transactionType, '0x2');
    assert.equal(row.signingDigest, keccak256(row.unsignedTransaction)); assert.equal(row.calldataKeccak256, keccak256(calldata));
    assert.equal(tx.chainId, 1); assert.equal(tx.type, 'eip1559'); assert.equal(tx.nonce, nonce + i); assert.equal(tx.r, undefined);
    assert.equal(tx.s, undefined); assert.equal(tx.data, calldata); assert.equal(tx.to?.toLowerCase() ?? null, to);
    assert.equal(tx.value ?? 0n, 0n); assert.deepEqual(tx.accessList ?? [], []); assert.deepEqual(row.accessList, []);
    assert.equal(tx.gas.toString(), row.gasLimit); assert.ok(tx.gas > 0n && tx.gas <= transactionGasCap);
    assert.equal((tx.maxPriorityFeePerGas ?? 0n).toString(), row.maxPriorityFeePerGasWei);
    assert.equal(tx.maxFeePerGas.toString(), row.maxFeePerGasWei); assert.ok(tx.maxFeePerGas >= (tx.maxPriorityFeePerGas ?? 0n));
    const budget = evidence.preparation[i];
    assert.equal(budget.step, row.step); assert.equal(budget.nonce, row.nonce);
    assert.equal(row.gasLimit, budget.gasLimit, 'Gas limit differs from frozen step');
    assert.equal(row.maxFeePerGasWei, fees.maxFeePerGasWei, 'Maximum fee differs from frozen quote');
    assert.equal(row.maxPriorityFeePerGasWei, fees.maxPriorityFeePerGasWei, 'Priority fee differs from frozen quote');
    assert.equal((tx.gas * tx.maxFeePerGas).toString(), budget.maximumFeeWei, 'Maximum cost differs from frozen step');
    aggregateGas += tx.gas;
    return {from: admin, ...(to ? {to} : {}), data: calldata, value: '0x0', nonce: toHex(tx.nonce), gas: toHex(tx.gas),
      type: '0x2', maxFeePerGas: toHex(tx.maxFeePerGas), maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas ?? 0n)};
  });
  assert.equal(aggregateGas.toString(), fees.aggregateGasLimit, 'Aggregate gas differs from frozen quote');
  assert.equal((aggregateGas * BigInt(fees.maxFeePerGasWei)).toString(), fees.aggregateMaximumFeeWei, 'Aggregate cost differs from frozen quote');
  const anchor = evidence.finalized.block;
  assert.ok(Number.isSafeInteger(anchor.number) && anchor.number >= releases.collection.deploymentBlock && /^0x[0-9a-f]{64}$/.test(anchor.hash));
  assert.equal(reconciliation.chainId, 1); assert.equal(reconciliation.collection, collection);
  assert.equal(reconciliation.reserveSha256, reserveHash);
  assert.equal(reconciliation.trustedCredentialSetSha256, credentials.credentialSetSha256);
  const binding = reconciliation.d1;
  assert.ok(binding.chainId === 1 && binding.collectionKey === credentials.collectionKey && binding.status === 'bound' &&
    binding.batchMatchesPinnedCredentialSet === true && binding.distinctBoundIds === credentials.credentialCount &&
    binding.reservedRevoked === reserve.length && binding.nonreservedActive === credentials.credentialCount-reserve.length &&
    binding.revokedSetEqualsReserve === true && reconciliation.d1StableAcrossChainReads === true, 'Invalid mainnet NFC reservation evidence');
  const checked = reconciliation.finalized;
  assert.ok(checked.number === anchor.number && checked.hash === anchor.hash && checked.counts.reservedUnissued === reserve.length &&
    checked.counts.reservedReceiptsUnissued === reserve.length && checked.latestRevocationPastAuthorizationLifetime === true, 'Reserve evidence differs from the fork anchor');
  return {controller, nonce, transactions, anchor};
}

export function forkReadsOnly(payload) {
  const calls = Array.isArray(payload) ? payload : [payload];
  return calls.length > 0 && calls.every(call => call?.jsonrpc === '2.0' && reads.has(call.method));
}

async function archiveProxy() {
  const url = process.env.ETHEREUM_TAROT_MAINNET_RPC_URL || (process.env.ALCHEMY_API_KEY &&
    'https://eth-mainnet.g.alchemy.com/v2/' + encodeURIComponent(process.env.ALCHEMY_API_KEY));
  assert.ok(url && new URL(url).protocol === 'https:', 'Set ETHEREUM_TAROT_MAINNET_RPC_URL or ALCHEMY_API_KEY for archive reads');
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      let text = '';
      for await (const chunk of req) { text += chunk; assert.ok(text.length <= 512_000); }
      const body = JSON.parse(text);
      if (!forkReadsOnly(body)) {
        const denied = call => ({jsonrpc: '2.0', id: call?.id ?? null, error: {code: -32601, message: 'Unsupported method on read-only fork proxy'}});
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(Array.isArray(body) ? body.map(denied) : denied(body))); return;
      }
      const result = await fetch(url, {method: 'POST', redirect: 'error', headers: {'content-type':'application/json'},
        body: text, signal: AbortSignal.timeout(15_000)});
      assert.ok(result.ok);
      res.setHeader('content-type', 'application/json');
      res.end(await result.text());
    } catch { res.writeHead(502); res.end('Mainnet archive read unavailable'); }
  });
  await new Promise((ready, fail) => {server.once('error', fail); server.listen(0, '127.0.0.1', ready);});
  return {rpcUrl: 'http://127.0.0.1:' + server.address().port, stop() {server.closeAllConnections(); server.close();}};
}

async function rehearse(rpc, artifact, {controller, nonce, transactions, anchor}, evidence, unitPrice) {
  const view = async (to, abi, name, args = []) => decodeFunctionResult({abi, functionName: name,
    data: await rpc('eth_call', [{to, data: data(abi, name, args)}, 'latest'])});
  const send = async tx => {
    const hash = await rpc('eth_sendTransaction', [tx]);
    for (let attempt = 0; attempt < 100; ++attempt) {
      const receipt = await rpc('eth_getTransactionReceipt', [hash]);
      if (receipt) {assert.equal(receipt.status, '0x1', 'Local fork transaction reverted: ' + hash); return receipt;}
      await delay(100);
    }
    throw new Error('Local transaction did not mine: ' + hash);
  };
  assert.equal(await rpc('eth_chainId', []), '0x1');
  assert.equal((await rpc('eth_getBlockByNumber', ['latest', false])).hash, anchor.hash, 'Wrong fork anchor');
  assert.equal(keccak256(await rpc('eth_getCode', [collection, 'latest'])), releases.collection.runtimeKeccak256);
  assert.equal((await view(collection, abi, 'owner')).toLowerCase(), admin);
  assert.equal(await view(collection, abi, 'pendingOwner'), zeroAddress);
  const controls = () => Promise.all(['quoteSigner', 'mintingPaused', 'redemptionsPaused'].map(name => view(collection, abi, name)));
  const before = await controls(); assert.equal(before[0].toLowerCase(), releases.collection.quoteSigner); assert.equal(before[1], false);
  assert.equal(await rpc('eth_getCode', [controller, 'latest']), '0x'); assert.equal(BigInt(await rpc('eth_getTransactionCount', [controller, 'latest'])), 0n);
  assert.equal(await rpc('eth_getCode', [buyer, 'latest']), '0x');
  const forkNonce = Number(BigInt(await rpc('eth_getTransactionCount', [admin, 'latest'])));
  assert.equal(forkNonce, evidence.adminFinalizedAnchorNonce); assert.ok(forkNonce <= nonce);
  if (forkNonce !== nonce) await rpc('anvil_setNonce', [admin, toHex(nonce)]);
  await rpc('anvil_impersonateAccount', [admin]); await rpc('anvil_setBalance', [admin, toHex(10n**18n)]);
  const sale = name => view(controller, artifact.abi, name);
  const receipts = [];
  for (const [index, tx] of transactions.entries()) {
    const receipt = await send(tx);
    receipts.push(receipt.transactionHash);
    if (index === 0) {
      assert.equal(receipt.contractAddress.toLowerCase(), controller);
      assert.equal(keccak256(await rpc('eth_getCode', [controller, 'latest'])), evidence.build.runtimeKeccak256);
      assert.equal((await sale('owner')).toLowerCase(), admin); assert.equal((await sale('collection')).toLowerCase(), collection);
      assert.equal(await sale('remaining'), BigInt(reserve.length));
    }
    if (index === 1) {assert.equal((await view(collection, abi, 'owner')).toLowerCase(), admin); assert.equal((await view(collection, abi, 'pendingOwner')).toLowerCase(), controller);}
    assert.equal(await sale('saleOpen'), false); assert.equal(await sale('PRICE'), 0n);
  }
  assert.equal((await view(collection, abi, 'owner')).toLowerCase(), controller); assert.equal(await view(collection, abi, 'pendingOwner'), zeroAddress);
  assert.deepEqual(await controls(), before);
  await send({from: admin, to: controller, data: data(artifact.abi, 'setPrice', [unitPrice])});
  await send({from: admin, to: controller, data: data(artifact.abi, 'setSaleOpen', [true])});
  assert.equal(await sale('saleOpen'), true); assert.equal(await sale('PRICE'), unitPrice);
  await rpc('anvil_stopImpersonatingAccount', [admin]);
  await rpc('anvil_impersonateAccount', [buyer]); await rpc('anvil_setBalance', [buyer, toHex(10n**20n + 2n * unitPrice)]);
  const purchase = await send({from: buyer, to: controller, value: toHex(2n * unitPrice), data: data(artifact.abi, 'buy', [2n])});
  const logs = parseEventLogs({abi: artifact.abi, eventName: 'CardsPurchased', logs: purchase.logs.filter(log => log.address.toLowerCase() === controller)});
  assert.equal(logs.length, 1); assert.equal(logs[0].args.buyer.toLowerCase(), buyer);
  const cardIds = logs[0].args.cardIds.map(Number);
  assert.equal(cardIds.length, 2); assert.notEqual(cardIds[0],cardIds[1]);
  const receiptIds = [];
  for (const id of cardIds) {
    assert.ok(reserve.includes(id));
    const receiptId = await view(collection, abi, 'receiptTokenId', [BigInt(id)]);
    assert.equal((await view(collection, abi, 'ownerOf', [BigInt(id)])).toLowerCase(), buyer);
    assert.equal((await view(collection, abi, 'ownerOf', [receiptId])).toLowerCase(), controller);
    receiptIds.push(Number(receiptId));
  }
  assert.equal(await sale('remaining'), BigInt(reserve.length - 2)); assert.deepEqual(await controls(), before);
  return {chainId: 1, forkBlock: anchor.number, forkBlockHash: anchor.hash, admin, collection, controller, buyer,
    closedAndUnpricedAfterHandoff: true, preparationTransactions: receipts, purchasedAtUnitPriceWei: String(unitPrice),
    purchaseHash: purchase.transactionHash, purchaseBlock: Number(BigInt(purchase.blockNumber)), cardIds, receiptIds,
    remaining: reserve.length - 2, claimSigner: before[0].toLowerCase()};
}

async function main() {
  const {values} = parseArgs({options: {plan: {type:'string'}, 'price-wei': {type:'string',default:'1000000000000000'}, 'keep-alive': {type:'boolean'}}});
  assert.ok(values.plan, 'Provide --plan pointing to an unsigned preparation directory');
  assert.match(values['price-wei'], /^[1-9][0-9]*$/);
  const unitPrice = BigInt(values['price-wei']); assert.ok(unitPrice <= (2n**256n-1n)/15n, 'Unsupported rehearsal price');
  const folder = resolve(values.plan);
  const read = name => JSON.parse(readFileSync(resolve(folder, name), 'utf8'));
  const evidence = read('preparation-evidence.json');
  const {artifact} = buildInput();
  const plan = validateForkPlan(evidence, read('unsigned-transactions.json'), read('reserve.json'), artifact);
  const parent = resolve(root, '.cache/dmx-sale'); mkdirSync(parent, {recursive:true});
  const output = mkdtempSync(resolve(parent, 'mainnet-fork-'));
  const proxy = await archiveProxy();
  let anvil;
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    anvil = await startAnvil({chainId: 1, hardfork: 'osaka', enableTxGasLimit: true, rpcTimeoutMs: 30_000});
    await anvil.rpc('anvil_reset', [{forking: {jsonRpcUrl: proxy.rpcUrl, blockNumber: plan.anchor.number}}]);
    const rpc = (method, params) => {shutdown.signal.throwIfAborted(); return anvil.rpc(method, params);};
    const result = await rehearse(rpc, artifact, plan, evidence, unitPrice);
    await anvil.rpc('anvil_mine', [64]);
    const session = {...result, rpcUrl: anvil.rpcUrl, journal: output};
    writeFileSync(resolve(output,'rehearsal.json'), JSON.stringify(session,null,2)+'\n', {mode:0o600,flag:'wx'});
    console.log(JSON.stringify(session, null, 2));
    if (values['keep-alive'] && !shutdown.signal.aborted) await new Promise(done => shutdown.signal.addEventListener('abort', done, {once: true}));
  } finally {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    try {await anvil?.stop();} finally {proxy.stop();}
  }
}

if (import.meta.main) main().catch(error => {console.error(String(error.message).replace(/https?:\/\/\S+/gi, '[endpoint]')); process.exitCode=1;});
