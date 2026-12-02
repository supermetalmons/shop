import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseAbiParameters, toHex, zeroHash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { nativeAcceptance, nativeAcceptanceCommand, nativePurchaseCard, validateNativeAttempt } from './native-smoke.mjs';
import { replacementAddress, replacementSteps } from './replacementSupport.mjs';
import { digest } from './sepolia.mjs';

const signer = privateKeyToAccount('0x' + '11'.repeat(32));
const admin = signer.address.toLowerCase();
const collection = '0x' + '22'.repeat(20);
const other = '0x' + '33'.repeat(20);
const hash = value => '0x' + BigInt(value).toString(16).padStart(64, '0');
const price = 1_000_000_000_000_000n;
const abi = parseAbi(['function buy(uint256) payable']);
const eventTopic = keccak256(toHex('CardsPurchased(address,uint256[])'));

function memoryJournal() {
  const values = new Map();
  return {values, has: name => values.has(name), record: name => structuredClone(values.get(name)), save: (name, value) => {
    if (values.has(name)) assert.deepEqual(values.get(name), value);
    else values.set(name, structuredClone(value));
  }};
}

function fixture() {
  const source = {admin, collection, startNonce: 14};
  const controller = replacementAddress(source);
  const inventory = {ids: [7, 8], idsHash: digest([7, 8])};
  const journal = memoryJournal();
  let finalized = 100n;
  let mined = false;
  let signedCount = 0;
  let broadcastCount = 0;
  let cardOwner = admin;
  let receiptOwner = controller;
  let stateOpen = true;
  let attempt;
  const receipt = () => ({transactionHash: attempt.hash, blockNumber: '0x6f', blockHash: hash(111), status: '0x1',
    from: admin, to: controller, gasUsed: '0x30d40', effectiveGasPrice: '0x' + BigInt(attempt.step.gasPrice).toString(16),
    logs: [{address: controller, topics: [eventTopic, encodeAbiParameters(parseAbiParameters('address'), [admin])],
      data: encodeAbiParameters(parseAbiParameters('uint256[]'), [[7n]])}]});
  const release = {validateJournal: async () => ({source, inventory, names: replacementSteps}),
    verify: async () => ({controller, collection, verifiedThrough: 'open', open: stateOpen, transactions: {open: {hash: hash(99)}}})};
  const client = {
    getChainId: async () => 11155111,
    getBlock: async ({blockTag, blockNumber}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? finalized : 110n);
      return {number, hash: hash(number)};
    },
    multicall: async ({contracts}) => contracts[0].functionName === 'ownerOf'
      ? [cardOwner, receiptOwner, zeroHash] : [price, mined ? 1n : 2n, stateOpen],
    getTransactionCount: async () => mined ? 31 : 30,
    getBalance: async () => 1_000_000_000_000_000_000n,
    estimateGas: async () => 200_000n,
    getGasPrice: async () => 1000n,
    call: async () => ({data: '0x'}),
    request: async () => mined ? receipt() : null,
  };
  const options = {client, release, journal,
    sign: async (step, data) => {
      ++signedCount;
      return signer.signTransaction({type: 'legacy', chainId: 11155111, nonce: step.nonce, to: step.to, data,
        value: BigInt(step.value), gas: BigInt(step.gasLimit), gasPrice: BigInt(step.gasPrice)});
    },
    wait: async (_client, [signed], {beforeBroadcast}) => {
      if (!mined) {
        await beforeBroadcast();
        assert.deepEqual(journal.record('purchase-signed'), signed, 'Persist the only purchase before sending it');
        ++broadcastCount;
        attempt = signed;
        mined = true;
      }
    },
  };
  return {options, journal, source, controller, receipt, finalize: () => {finalized = 112n;},
    setCardOwner: value => {cardOwner = value;}, setReceiptOwner: value => {receiptOwner = value;}, close: () => {stateOpen = false;},
    counts: () => ({signedCount, broadcastCount})};
}

test('one frozen native purchase resumes to finality without sending a second buy', async () => {
  const state = fixture();
  const pending = await nativeAcceptance(state.options);
  assert.equal(pending.success, false);
  assert.equal(pending.count, 0);
  assert.equal(state.journal.record('purchase').quantity, 1);
  assert.equal(state.journal.record('purchase').value, price.toString());
  state.finalize();
  const success = await nativeAcceptance(state.options);
  assert.deepEqual(Object.keys(success).sort(), ['count', 'success', 'transactionHash']);
  assert.equal(success.success, true);
  assert.equal(success.count, 1);
  assert.deepEqual(await nativeAcceptance(state.options), success);
  assert.deepEqual(await nativeAcceptance({...state.options, readOnly: true}), success);
  assert.deepEqual(state.counts(), {signedCount: 1, broadcastCount: 1});
});

test('native verification command fails its exit status until the saved purchase is finalized', async () => {
  const state = fixture();
  const outputs = [];
  const run = action => nativeAcceptance({...state.options, readOnly: action === 'verify'});
  const output = text => outputs.push(JSON.parse(text));
  assert.equal(await nativeAcceptanceCommand('run', run, output), 0);
  assert.equal(outputs.at(-1).success, false);
  assert.equal(await nativeAcceptanceCommand('verify', run, output), 1);
  assert.equal(outputs.at(-1).success, false);
  state.finalize();
  assert.equal(await nativeAcceptanceCommand('verify', run, output), 0);
  assert.equal(outputs.at(-1).success, true);
  assert.deepEqual(state.counts(), {signedCount: 1, broadcastCount: 1});
});

test('read-only inspection never prepares or signs a new native purchase', async () => {
  const state = fixture();
  await assert.rejects(nativeAcceptance({...state.options, readOnly: true}), /No native acceptance purchase/);
  assert.equal(state.journal.has('purchase'), false);
  assert.deepEqual(state.counts(), {signedCount: 0, broadcastCount: 0});
});

test('native acceptance does not sign while the V2 sale is closed', async () => {
  const state = fixture();
  state.close();
  await assert.rejects(nativeAcceptance(state.options), /not open/);
  assert.deepEqual(state.counts(), {signedCount: 0, broadcastCount: 0});
});

test('final native ownership requires card at admin and its receipt at V2', async () => {
  const state = fixture();
  await nativeAcceptance(state.options);
  state.finalize();
  state.setCardOwner(other);
  await assert.rejects(nativeAcceptance(state.options), /card was not delivered/);
  state.setCardOwner(admin);
  state.setReceiptOwner(other);
  await assert.rejects(nativeAcceptance(state.options), /receipt was not retained/);
  assert.equal(state.journal.has('purchase-complete'), false);
  assert.deepEqual(state.counts(), {signedCount: 1, broadcastCount: 1});
});

test('native receipt rejects a different buyer, multiple cards or another controller', async () => {
  const state = fixture();
  await nativeAcceptance(state.options);
  const receipt = state.receipt();
  const plan = state.journal.record('purchase');
  assert.equal(nativePurchaseCard(receipt, plan, [7, 8]), 7);
  for (const log of [
    {...receipt.logs[0], address: other},
    {...receipt.logs[0], topics: [eventTopic, encodeAbiParameters(parseAbiParameters('address'), [other])]},
    {...receipt.logs[0], data: encodeAbiParameters(parseAbiParameters('uint256[]'), [[7n, 8n]])},
  ]) assert.throws(() => nativePurchaseCard({...receipt, logs: [log]}, plan, [7, 8]));
});

test('native signature validation binds one card, exact price and unchanged transaction envelope', async () => {
  const state = fixture();
  await nativeAcceptance(state.options);
  const plan = state.journal.record('purchase');
  const original = state.journal.record('purchase-signed');
  await validateNativeAttempt(original, plan);
  for (const mutation of [{to: other}, {value: 1n}, {chainId: 1}, {nonce: 31}, {gasPrice: 1n},
    {data: encodeFunctionData({abi, functionName: 'buy', args: [2n]})}]) {
    const raw = await signer.signTransaction({type: 'legacy', chainId: 11155111, nonce: plan.nonce, to: plan.controller,
      value: BigInt(plan.value), data: encodeFunctionData({abi, functionName: 'buy', args: [1n]}),
      gas: BigInt(plan.fees.gasLimit), gasPrice: BigInt(plan.fees.gasPrice), ...mutation});
    await assert.rejects(validateNativeAttempt({...original, raw, hash: keccak256(raw)}, plan));
  }
});
