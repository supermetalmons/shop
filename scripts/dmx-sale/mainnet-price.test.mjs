import assert from 'node:assert/strict';
import test from 'node:test';
import {decodeFunctionData, encodeAbiParameters, encodeEventTopics, keccak256, parseAbi} from 'viem';
import {DMX_MAINNET_MINT_PRICE_WEI} from '../../shared/ethereum/dmxSale.ts';
import {MainnetPriceOperation, requirePriceEvent} from './mainnet-price.mjs';
import {verifyPriceSinceOpening} from './mainnet-public.mjs';
import {pin} from './mainnet-public-quote.mjs';
import {admin, unitPriceWei} from './mainnet-state.mjs';

const previous = BigInt(unitPriceWei), next = BigInt(DMX_MAINNET_MINT_PRICE_WEI);
const hash = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const eventAbi = parseAbi(['event PriceUpdated(uint256 previousPrice,uint256 newPrice)', 'function setPrice(uint256 unitPriceWei)']);
function fixture() {
  const memory = new Map();
  const journal = {has: n => memory.has(n), record: n => structuredClone(memory.get(n)),
    save: (n, v) => {if (memory.has(n)) assert.deepEqual(memory.get(n), v); else memory.set(n, structuredClone(v));}};
  const state = {native: unitPriceWei, pendingNonce: 74, redemptionsPaused: false, finalControls: {}, gas: 29_600n,
    signerCalls: 0, sends: 0, balance: 10n ** 15n};
  const block = number => ({number, hash: hash(number), baseFeePerGas: 1_999_999_999n});
  const client = {getChainId: async () => 1, getBlock: async ({blockTag, blockNumber}) => block(blockNumber ?? (blockTag === 'finalized' ? 77n : 100n)),
    estimateMaxPriorityFeePerGas: async () => 1n, getGasPrice: async () => 4_000_000_000n, estimateGas: async args => {
      assert.equal(args.account, admin); assert.equal(args.to, pin.controller); assert.equal(args.value, 0n);
      assert.deepEqual(decodeFunctionData({abi: eventAbi, data: args.data}), {functionName: 'setPrice', args: [next]});
      return state.gas;
    }, getTransactionCount: async ({blockTag}) => blockTag === 'pending' ? state.pendingNonce : 74,
    getBalance: async () => state.balance, call: async () => ({data: '0x'})};
  const readState = async (_, anchor, open, expectedPrice) => {
    assert.equal(open, true); assert.equal(state.native, expectedPrice);
    return {block: Number(anchor.number), blockHash: anchor.hash, redemptionsPaused: state.redemptionsPaused,
      controls: {priceWei: state.native, saleOpen: true, mintingPaused: false, allocator: 'allocator', renderer: 'renderer',
        ...(anchor.number === 77n ? state.finalControls : {})}, remaining: anchor.number === 77n ? 499 : 498};
  };
  const operation = new MainnetPriceOperation({client, journal, opening: async () => ({hash: hash(23), block: 75, blockHash: hash(75)}),
    readState, sign: () => {++state.signerCalls; throw new Error('Test signer called');},
    run: async args => {await args.beforeSign(); await args.beforeBroadcast(); ++state.sends; throw new Error('Test halted before signing');}});
  return {operation, journal, memory, state};
}

test('unsigned price preparation freezes only the 0.12 to 0.13 ETH operation, zero value, verified admin nonce and approved ceiling', async () => {
  const f = fixture();
  const {planId, plan} = await f.operation.prepare();
  assert.equal(plan.previousPriceWei, unitPriceWei); assert.equal(plan.newPriceWei, '130000000000000000');
  assert.equal(plan.maximumFeeWei, '1000000000000000'); assert.equal(plan.step.value, '0');
  assert.equal(plan.step.nonce, 74); assert.equal(plan.step.to, pin.controller);
  assert.match(planId, /^[0-9a-f]{64}$/); assert.ok(BigInt(plan.step.maximumFeeWei) <= 10n ** 15n);
  assert.equal(f.memory.size, 1); assert.equal(f.state.signerCalls, 0);
  await assert.rejects(f.operation.apply(planId), /halted before signing/);
  assert.equal(f.state.sends, 1); assert.equal(f.state.signerCalls, 0);
  assert.deepEqual(await f.operation.verify(), {complete: false, signed: false, chainId: 1});
});

test('preparation fails before signing on unexpected price, pending owner nonce, changed controls, low balance or increased fee grant', async () => {
  for (const configure of [s => {s.native = '120000000000000001';}, s => {s.pendingNonce = 75;}, s => {s.redemptionsPaused = true;},
    s => {s.finalControls = {renderer: 'other'};}, s => {s.balance = 1n;}]) {
    const f = fixture(); configure(f.state); await assert.rejects(f.operation.prepare()); assert.equal(f.memory.size, 0);
  }
  await assert.rejects(fixture().operation.prepare('1000000000000001'), /approved/);
});

test('applying validates the immutable prepared plan and rechecks the original price immediately before dispatch', async () => {
  const f = fixture(), {planId, plan} = await f.operation.prepare();
  f.state.native = DMX_MAINNET_MINT_PRICE_WEI;
  await assert.rejects(f.operation.apply(planId)); assert.equal(f.state.sends, 0);
  f.state.native = unitPriceWei;
  f.memory.set('plan-' + planId, {...plan, step: {...plan.step, value: '1'}});
  await assert.rejects(f.operation.apply(planId)); assert.equal(f.state.sends, 0);
});

test('receipt verification requires exactly one event on the verified controller with both approved prices', () => {
  const proof = {hash: hash(101), blockHash: hash(100)};
  const log = {address: pin.controller, topics: encodeEventTopics({abi: eventAbi, eventName: 'PriceUpdated'}),
    data: encodeAbiParameters([{type: 'uint256'}, {type: 'uint256'}], [previous, next])};
  const receipt = {transactionHash: proof.hash, blockHash: proof.blockHash, logs: [log]};
  requirePriceEvent(receipt, proof);
  for (const changed of [{transactionHash: hash(222)}, {blockHash: hash(33)}, {logs: []}, {logs: [log, log]},
    {logs: [{...log, address: pin.collection}]}, {logs: [{...log, topics: [keccak256('0x00')]}]},
    {logs: [{...log, data: encodeAbiParameters([{type: 'uint256'}, {type: 'uint256'}], [next, previous])}]}]) {
    assert.throws(() => requirePriceEvent({...receipt, ...changed}, proof));
  }
});

test('the original opening has its own historical price and canonical subsequent price events establish the active price', () => {
  const update = {args: {previousPrice: previous, newPrice: next}};
  verifyPriceSinceOpening(unitPriceWei, []);
  verifyPriceSinceOpening(DMX_MAINNET_MINT_PRICE_WEI, [update]);
  assert.throws(() => verifyPriceSinceOpening(DMX_MAINNET_MINT_PRICE_WEI, []));
  assert.throws(() => verifyPriceSinceOpening(unitPriceWei, [update]));
  assert.throws(() => verifyPriceSinceOpening('123', [{args: {previousPrice: previous, newPrice: 123n}}]));
});
