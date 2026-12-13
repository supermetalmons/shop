import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {createPublicClient, decodeFunctionResult, encodeFunctionData, http, parseAbi, parseEventLogs, toHex} from 'viem';
import {generatePrivateKey} from 'viem/accounts';
import {mainnet, sepolia} from 'viem/chains';
import {startAnvil} from '../../cloud/workers/api/runtime-test/anvil.ts';
import {ethereumSignerAddress, signDigest} from '../../shared/ethereum/crypto.ts';
import {dmxRedemptionDigest} from '../../shared/ethereum/tarotCrypto.ts';
import {dmxRedemptionReceiptTokenId, encodeDmxRedeem} from '../../shared/ethereum/dmx.ts';
import {root} from '../dmx-sale/controller-build.mjs';
import {dispatchMainnetV2ForkRead, localForkRpc, mainnetV2ForkReadsOnly} from '../dmx-sale/mainnet-v2-fork.mjs';
import {activationAbi, activationData, activeActivationPin, activationProvider, readActivationState} from './activation.mjs';

const tokenAbi = parseAbi([
  'function ownerOf(uint256) view returns(address)', 'function balanceOf(address) view returns(uint256)',
  'function usedRedemptionOrders(uint256) view returns(bool)',
  'function redeemedByOrder(uint256) view returns(uint256)',
  'function getRedemption(uint256) view returns(address wallet,address recipient,uint256[] inputCardIds,uint256[] outputCardIds)',
  'event CardsRedeemed(uint256 indexed orderId,address indexed wallet,address indexed recipient,uint256 fee,uint256[] inputCardIds,uint256[] outputCardIds,uint256[] receiptIds,uint256 configId)',
]);
const saleAbi = parseAbi(['function buy(uint256) payable', 'function setSaleOpen(bool)', 'function setQuoteSigner(address)',
  'function remaining() view returns(uint256)', 'function totalDiscountedMints() view returns(uint256)',
  'event CardsPurchased(address indexed buyer,uint256[] cardIds)']);
const holder = `0x${'a11ce'.padStart(40, '0')}`;

export async function redemptionReadOnlyProxy(provider) {
  const counts = {forwardedReads: 0, blockedRequests: 0};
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
          try { return {jsonrpc: '2.0', id: call.id, result: await provider.request({method: call.method, params: call.params ?? []})}; }
          catch { return {jsonrpc: '2.0', id: call.id, error: {code: -32000, message: 'DMX archive read unavailable'}}; }
        };
        return Array.isArray(value) ? Promise.all(value.map(forward)) : forward(value);
      });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(result));
    } catch { response.writeHead(502); response.end('DMX archive read unavailable'); }
  });
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ready); });
  return {rpcUrl: `http://127.0.0.1:${server.address().port}`, counts,
    stop() { server.closeAllConnections(); server.close(); }};
}


async function sendForkTransaction(rpc, from, to, data, value = 0n) {
  const hash = await rpc('eth_sendTransaction', [{from, to, data, value: toHex(value), gas: toHex(8_000_000n)}]);
  for (let i = 0; i < 200; ++i) {
    const receipt = await rpc('eth_getTransactionReceipt', [hash]);
    if (receipt) {
      assert.equal(receipt.status, '0x1', 'Local redemption rehearsal transaction failed');
      return receipt;
    }
    await delay(25);
  }
  throw new Error('Local redemption rehearsal transaction was not mined');
}

export async function ensureForkRedemptionsPaused(anvil, pin, redemptionsPaused) {
  const rpc = localForkRpc(anvil);
  assert.equal(typeof redemptionsPaused, 'boolean');
  if (redemptionsPaused) return false;
  await sendForkTransaction(rpc, pin.admin, pin.controller,
    encodeFunctionData({abi: activationAbi, functionName: 'setRedemptionsPaused', args: [true]}));
  const value = await rpc('eth_call', [{to: pin.collection,
    data: encodeFunctionData({abi: activationAbi, functionName: 'redemptionsPaused'})}, 'latest']);
  assert.equal(decodeFunctionResult({abi: activationAbi, functionName: 'redemptionsPaused', data: value}), true);
  return true;
}

export async function checkV3ForkContinuity(pin, view) {
  if (!pin.predecessor) return;
  const [open, previousStock, custody, discounted] = await Promise.all([
    view(pin.predecessor, activationAbi, 'saleOpen'), view(pin.predecessor, saleAbi, 'remaining'),
    view(pin.collection, tokenAbi, 'balanceOf', [pin.predecessor]),
    view(pin.controller, saleAbi, 'totalDiscountedMints'),
  ]);
  assert.equal(open, false, 'The V2 sale must remain closed');
  return {previousStock: Number(previousStock), custody: Number(custody), discounted: Number(discounted)};
}

async function rehearseRedemption(anvil, pin) {
  const rpc = localForkRpc(anvil);
  const client = createPublicClient({chain: pin.chainId === 1 ? mainnet : sepolia,
    transport: http(anvil.rpcUrl, {timeout: 30_000, retryCount: 0})});
  const before = await readActivationState(client, pin);
  const view = (address, abi, functionName, args = []) => client.readContract({address, abi, functionName, args});
  const continuity = await checkV3ForkContinuity(pin, view);
  if (continuity) assert.equal(continuity.previousStock, before.controls.initialCount, 'Historical V2 stock changed');
  const calldata = (abi, functionName, args = []) => encodeFunctionData({abi, functionName, args});
  for (const address of [pin.admin, holder]) {
    await rpc('anvil_impersonateAccount', [address]);
    await rpc('anvil_setBalance', [address, toHex(100n * 10n ** 18n)]);
  }
  const localPauseApplied = await ensureForkRedemptionsPaused(anvil, pin, before.redemptionsPaused);
  const send = (from, to, data, value = 0n) => sendForkTransaction(rpc, from, to, data, value);
  const adminCall = (functionName, args) => send(pin.admin, pin.controller, calldata(saleAbi, functionName, args));
  await assert.rejects(rpc('eth_call', [{from: holder, to: pin.controller, data: activationData}, 'latest']), /revert/i);
  if (!before.controls.saleOpen) await adminCall('setSaleOpen', [true]);
  const purchase = await send(holder, pin.controller, calldata(saleAbi, 'buy', [2n]), BigInt(before.controls.priceWei) * 2n);
  const purchases = parseEventLogs({abi: saleAbi, eventName: 'CardsPurchased', logs: purchase.logs.filter(log => log.address === pin.controller)});
  assert.equal(purchases.length, 1);
  const inputs = purchases[0].args.cardIds;
  assert.equal(inputs.length, 2);
  if (!before.controls.saleOpen) await adminCall('setSaleOpen', [false]);
  const key = generatePrivateKey();
  await adminCall('setQuoteSigner', [ethereumSignerAddress(key)]);
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const quote = {orderId: BigInt(Date.now()), wallet: holder, recipient: holder, fee: 0n,
    deadline: BigInt(block.timestamp) + 600n, configId: 0n};
  const signature = signDigest(key, dmxRedemptionDigest({...quote, chainId: pin.chainId,
    contractAddress: pin.collection, inputCardIds: inputs, outputCardIds: []}));
  const data = encodeDmxRedeem(inputs, [], quote, signature);
  await assert.rejects(rpc('eth_call', [{from: holder, to: pin.collection, data, value: '0x0'}, 'latest']), /revert/i);
  const activation = await send(pin.admin, pin.controller, activationData);
  await assert.rejects(rpc('eth_call', [{from: pin.admin, to: pin.collection, data, value: '0x0'}, 'latest']), /revert/i);
  const redemption = await send(holder, pin.collection, data);
  const events = parseEventLogs({abi: tokenAbi, eventName: 'CardsRedeemed', logs: redemption.logs.filter(log => log.address === pin.collection)});
  assert.equal(events.length, 1);
  const event = events[0].args;
  assert.equal(event.orderId, quote.orderId);
  assert.equal(event.wallet.toLowerCase(), holder);
  assert.equal(event.recipient.toLowerCase(), holder);
  assert.equal(event.fee, 0n);
  assert.equal(event.configId, 0n);
  assert.deepEqual(event.inputCardIds, inputs);
  assert.deepEqual(event.outputCardIds, []);
  assert.deepEqual(event.receiptIds, inputs.map(dmxRedemptionReceiptTokenId));
  assert.equal(await view(pin.collection, tokenAbi, 'usedRedemptionOrders', [quote.orderId]), true);
  const stored = await view(pin.collection, tokenAbi, 'getRedemption', [quote.orderId]);
  assert.deepEqual(stored.map(value => typeof value === 'string' ? value.toLowerCase() : value), [holder, holder, inputs, []]);
  for (const id of inputs) {
    await assert.rejects(view(pin.collection, tokenAbi, 'ownerOf', [id]));
    assert.equal((await view(pin.collection, tokenAbi, 'ownerOf', [dmxRedemptionReceiptTokenId(id)])).toLowerCase(), holder);
    assert.equal((await view(pin.collection, tokenAbi, 'ownerOf', [id + 999_999n])).toLowerCase(), pin.controller);
    assert.equal(await view(pin.collection, tokenAbi, 'redeemedByOrder', [id]), quote.orderId);
  }
  await assert.rejects(rpc('eth_call', [{from: holder, to: pin.collection, data, value: '0x0'}, 'latest']), /revert/i);
  await adminCall('setQuoteSigner', [pin.quoteSigner]);
  const after = await readActivationState(client, pin);
  assert.equal(after.redemptionsPaused, false);
  assert.deepEqual(after.controls, before.controls);
  assert.deepEqual(await checkV3ForkContinuity(pin, view), continuity, 'V2 custody, stock or discount counters changed');
  const pausedCall = await rpc('eth_call', [{to: pin.collection,
    data: encodeFunctionData({abi: activationAbi, functionName: 'redemptionsPaused'})}, 'latest']);
  assert.equal(decodeFunctionResult({abi: activationAbi, functionName: 'redemptionsPaused', data: pausedCall}), false);
  return {chainId: pin.chainId, collection: pin.collection, controller: pin.controller,
    ...(continuity && {predecessor: pin.predecessor, previousCustodyPreserved: true, discountUsagePreserved: true}),
    originalSaleOpen: before.controls.saleOpen, originalRedemptionsPaused: before.redemptionsPaused, localPauseApplied,
    saleStatePreserved: true, ownerOnlyActivationVerified: true,
    pausedRedemptionRejected: true, wrongHolderRejected: true, replayRejected: true,
    burnedCards: inputs.length, redemptionReceipts: inputs.length, outputCards: 0,
    transactionValueWei: '0', feeWei: '0', configId: '0', originalNfcReceiptsPreserved: true,
    activationGasUsed: Number(BigInt(activation.gasUsed)), redemptionGasUsed: Number(BigInt(redemption.gasUsed)),
    sourceBlock: before.block, sourceBlockHash: before.blockHash};
}

async function runRedemptionFork(network) {
  const pin = activeActivationPin(network);
  const provider = activationProvider(network);
  assert.equal(await provider.getChainId(), pin.chainId);
  const anchor = await provider.getBlock({blockTag: 'finalized'});
  const proxy = await redemptionReadOnlyProxy(provider);
  let anvil;
  try {
    const guarded = createPublicClient({transport: http(proxy.rpcUrl, {retryCount: 0})});
    await assert.rejects(guarded.request({method: 'eth_sendRawTransaction', params: ['0x']}));
    await assert.rejects(guarded.request({method: 'eth_sendTransaction', params: [{}]}));
    anvil = await startAnvil({chainId: pin.chainId, hardfork: 'osaka', enableTxGasLimit: true, rpcTimeoutMs: 30_000});
    await localForkRpc(anvil)('anvil_reset', [{forking: {jsonRpcUrl: proxy.rpcUrl, blockNumber: Number(anchor.number)}}]);
    assert.equal((await localForkRpc(anvil)('eth_getBlockByNumber', [toHex(anchor.number), false])).hash, anchor.hash);
    const rehearsal = await rehearseRedemption(anvil, pin);
    assert.equal((await provider.getBlock({blockNumber: anchor.number})).hash, anchor.hash);
    const evidence = {checkedAt: new Date().toISOString(), mode: `local-anvil-dmx-redemption-${network}`,
      upstreamReadOnly: true, publicWrites: 0, realSigningKeysUsed: false, ...rehearsal, upstream: proxy.counts};
    const directory = resolve(root, '.cache/dmx-redemption');
    mkdirSync(directory, {recursive: true, mode: 0o700});
    const file = resolve(directory, `${network}-fork-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    return {file, evidence};
  } finally { try { await anvil?.stop(); } finally { proxy.stop(); } }
}

if (import.meta.main) {
  try {
    const {values} = parseArgs({options: {network: {type: 'string'}}, allowPositionals: false});
    console.log(JSON.stringify(await runRedemptionFork(values.network), null, 2));
  } catch (error) {
    console.error(error.name === 'AssertionError' ? error.message : 'DMX redemption fork rehearsal failed.');
    process.exitCode = 1;
  }
}
