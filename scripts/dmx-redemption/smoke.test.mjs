import assert from 'node:assert/strict';
import test from 'node:test';
import {privateKeyToAccount} from 'viem/accounts';
import {signDigest} from '../../shared/ethereum/crypto.ts';
import {dmxRedemptionDigest} from '../../shared/ethereum/tarotCrypto.ts';
import {encodeDmxRedeem} from '../../shared/ethereum/dmx.ts';
import {validateSmokeChallenge, validateSmokePreparation} from './smoke.mjs';
import {ethereumSignInMessage} from '../../shared/ethereum/signIn.ts';
import {retrySmokeSource} from './smokeRetry.mjs';
import {inspectSmokeTransaction} from './smokeFailure.mjs';

test('the live smoke signs only its frozen one-card zero-value holder redemption', async () => {
  const key = `0x${'35'.repeat(32)}`;
  const signer = privateKeyToAccount(key).address.toLowerCase();
  const input = {holder: `0x${'11'.repeat(20)}`, collection: `0x${'22'.repeat(20)}`,
    cardId: 42, requestId: '0b8b5827-b9b1-47fa-bb4d-e9af514b3b2d'};
  const quote = {orderId: 7, wallet: input.holder, recipient: input.holder, fee: 0, deadline: 2_000_000_600, configId: 0};
  const signature = signDigest(key, dmxRedemptionDigest({...quote, chainId: 11155111, contractAddress: input.collection,
    inputCardIds: [42], outputCardIds: []}));
  const prepared = {orderId: 7, requestId: input.requestId, quote, signature, expiresAtMs: quote.deadline * 1000,
    transaction: {to: input.collection, chainId: 11155111, value: '0x0', data: encodeDmxRedeem([42], [], quote, signature)}};
  assert.equal(await validateSmokePreparation(prepared, input, signer), prepared.transaction.data);
  for (const mutation of [
    value => {value.orderId++;}, value => {value.requestId = '0b8b5827-b9b1-47fa-bb4d-e9af514b3b2c';},
    value => {value.quote.wallet = input.collection;}, value => {value.quote.recipient = input.collection;},
    value => {value.quote.fee = 1;}, value => {value.quote.configId = 1;},
    value => {value.transaction.chainId = 1;}, value => {value.transaction.to = input.holder;},
    value => {value.transaction.value = '0x1';}, value => {value.transaction.data = encodeDmxRedeem([43], [], quote, signature);},
    value => {value.transaction.data = encodeDmxRedeem([42], [778], quote, signature);},
    value => {value.signature = `0x${'11'.repeat(65)}`;},
  ]) {
    const changed = structuredClone(prepared);
    mutation(changed);
    await assert.rejects(validateSmokePreparation(changed, input, signer));
  }
});


test('expired unsigned smoke requests get a fresh identity while preserving the frozen operation', () => {
  const input = {version: 1, chainId: 11155111, collection: 'collection', holder: 'holder', cardId: 42,
    addressId: 'address', addressHash: 'hash', requestId: '0b8b5827-b9b1-47fa-bb4d-e9af514b3b2d',
    maximumFeeWei: '5000000000000000', createdAtMs: 100};
  const original = structuredClone(input);
  const status = {chainId: 11155111, requestId: input.requestId, tokenIds: ['42'], state: 'failed', finalized: true,
    orderPublished: false, transactionHash: null, expiresAtMs: 1000};
  const replacement = retrySmokeSource(input, status, 2000);
  assert.notEqual(replacement.requestId, input.requestId);
  assert.equal(replacement.retryOf, input.requestId);
  assert.equal(replacement.createdAtMs, 2000);
  assert.deepEqual({...replacement, requestId: input.requestId, createdAtMs: input.createdAtMs, retryOf: undefined},
    {...input, retryOf: undefined});
  assert.deepEqual(input, original);
  for (const patch of [{chainId: 1}, {requestId: 'other'}, {tokenIds: ['43']}, {state: 'prepared'}, {state: 'pending'},
    {state: 'confirmed'}, {finalized: false}, {orderPublished: true}, {transactionHash: '0x' + 'ab'.repeat(32)}, {expiresAtMs: 3000}]) {
    assert.throws(() => retrySmokeSource(input, {...status, ...patch}, 2000));
  }
});


function failedSmokeFixture() {
  const input = {chainId: 11155111, holder: '0x' + '11'.repeat(20), collection: '0x' + '22'.repeat(20),
    cardId: 42, requestId: '0b8b5827-b9b1-47fa-bb4d-e9af514b3b2d', maximumFeeWei: '1000', createdAtMs: 1};
  const hash = n => '0x' + n.toString(16).padStart(64, '0');
  const prepared = {orderId: 7, expiresAtMs: 1_000_000, quote: {deadline: 1000}};
  const attempt = {hash: hash(3)};
  const fees = {gasLimit: '100', gasPrice: '3', maximumFeeWei: '300'};
  const status = {chainId: 11155111, orderId: 7, requestId: input.requestId, tokenIds: ['42'],
    expiresAtMs: prepared.expiresAtMs, state: 'failed', finalized: true, orderPublished: false, transactionHash: null};
  const state = {head: 102n, timestamp: 1100n, owner: input.holder, used: false, reorg: false, finalReorg: false,
    receipt: {transactionHash: attempt.hash, from: input.holder, to: input.collection, status: '0x0',
      blockNumber: '0x65', blockHash: hash(101), gasUsed: '0xa', effectiveGasPrice: '0x3'}};
  const client = {
    getChainId: async () => input.chainId,
    getBlock: async ({blockTag, blockNumber}) => {
      const number = blockTag === 'finalized' ? state.head : blockNumber;
      const changed = state.reorg && number === 101n || state.finalReorg && blockTag !== 'finalized' && number === state.head;
      return {number, timestamp: state.timestamp, hash: changed ? hash(999) : hash(Number(number))};
    },
    request: async ({method, params}) => {
      assert.equal(method, 'eth_getTransactionReceipt');
      assert.deepEqual(params, [attempt.hash]);
      return state.receipt;
    },
    readContract: async ({address, functionName, args, blockNumber}) => {
      assert.equal(address, input.collection); assert.equal(blockNumber, state.head);
      if (functionName === 'ownerOf') { assert.deepEqual(args, [42n]); return state.owner; }
      assert.equal(functionName, 'usedRedemptionOrders'); assert.deepEqual(args, [7n]); return state.used;
    },
  };
  const inspect = () => inspectSmokeTransaction(client, input, prepared, attempt, fees, status);
  return {input, prepared, attempt, fees, status, state, client, inspect};
}

test('a canonical finalized reverted smoke has an explicit terminal outcome and preserves the cumulative gas budget', async () => {
  const f = failedSmokeFixture();
  const original = structuredClone(f.input);
  const {failure} = await f.inspect();
  assert.equal(failure.complete, false);
  assert.equal(failure.terminal, true);
  assert.equal(failure.reason, 'transaction-reverted');
  assert.equal(failure.retryEligible, true);
  assert.equal(failure.gasFeeWei, '30');
  assert.equal(failure.remainingBudgetWei, '970');
  const next = retrySmokeSource(f.input, f.status, 1_200_000, failure.gasFeeWei);
  assert.equal(next.maximumFeeWei, '970');
  assert.equal(next.originalMaximumFeeWei, '1000');
  assert.equal(next.spentFeeWei, '30');
  assert.equal(next.retryGasFeeWei, '30');
  const again = retrySmokeSource(next, {...f.status, requestId: next.requestId}, 1_200_001, '60');
  assert.equal(again.maximumFeeWei, '910');
  assert.equal(again.spentFeeWei, '90');
  assert.equal(again.originalMaximumFeeWei, '1000');
  assert.deepEqual(f.input, original);
  assert.throws(() => retrySmokeSource(again, {...f.status, requestId: again.requestId}, 1_200_002, '910'), /exhausted/);
});

test('missing, provisional or reorganized signed attempts cannot be retried despite an expired API request', async () => {
  for (const change of [f => {f.state.receipt = null;}, f => {f.state.head = 100n;}, f => {f.state.reorg = true;}]) {
    const f = failedSmokeFixture(); change(f);
    const {failure} = await f.inspect();
    assert.equal(failure.terminal, true);
    assert.equal(failure.retryEligible, false);
    assert.match(failure.retryReason, /no canonical finalized failed receipt/);
  }
});

test('reverted smoke retries require expired authorization, unused order, retained ownership and remaining budget', async () => {
  for (const change of [f => {f.status.state = 'pending'; f.status.finalized = false;},
    f => {f.state.timestamp = 1000n;}, f => {f.state.owner = f.input.collection;},
    f => {f.state.used = true;}, f => {f.input.maximumFeeWei = '30';}]) {
    const f = failedSmokeFixture(); change(f);
    const {failure} = await f.inspect();
    assert.equal(failure.terminal, true);
    assert.equal(failure.retryEligible, false);
  }
});

test('successful or contradictory smoke evidence never authorizes a failed-attempt retry', async () => {
  const f = failedSmokeFixture();
  f.state.receipt.status = '0x1';
  await assert.rejects(f.inspect(), /Successful smoke transaction/);
  f.status.state = 'confirmed'; f.status.orderPublished = true;
  assert.equal((await f.inspect()).failure, null);
  f.state.receipt.status = '0x0'; f.status.state = 'failed'; f.status.orderPublished = false;
  f.state.finalReorg = true;
  await assert.rejects(f.inspect(), /finality snapshot changed/);
});

test('a finalized recorded cancellation charges its own fee and can release an expired unused smoke request', async () => {
  const f = failedSmokeFixture();
  const cancellation = {hash:'0x'+'cc'.repeat(32), step:{gasLimit:'21000',gasPrice:'7',maximumFeeWei:'147000'}};
  f.input.maximumFeeWei = '150000';
  const receipt = {...f.state.receipt, transactionHash:cancellation.hash, to:f.input.holder, status:'0x1',
    gasUsed:'0x5208', effectiveGasPrice:'0x7'};
  f.client.request = async ({params:[hash]}) => hash === cancellation.hash ? receipt : null;
  const inspect = () => inspectSmokeTransaction(f.client, f.input, f.prepared, f.attempt, f.fees, f.status, [cancellation]);
  const {failure} = await inspect();
  assert.equal(failure.reason, 'nonce-cancelled');
  assert.equal(failure.cancellationHash, cancellation.hash);
  assert.equal(failure.retryEligible, true);
  assert.equal(failure.remainingBudgetWei, '3000');
  assert.equal(retrySmokeSource(f.input, f.status, 1_200_000, failure.gasFeeWei).maximumFeeWei, '3000');
  f.state.used = true;
  assert.equal((await inspect()).failure.retryEligible, false);
  f.state.head = 100n;
  assert.equal((await inspect()).failure.finalized, false);
});


test('smoke authentication accepts only the complete canonical sign-in message', () => {
  const nowMs = Date.parse('2026-12-03T12:00:00.000Z');
  const input = {holder: '0x' + '11'.repeat(20)};
  const challenge = {challengeId: '0b8b5827-b9b1-47fa-bb4d-e9af514b3b2d', expiresAtMs: nowMs + 300_000,
    message: `mons.shop wants you to sign in with your Ethereum account:
0x1111111111111111111111111111111111111111

Sign in to Divination Machina X for delivery.

URI: https://mons.shop
Version: 1
Chain ID: 11155111
Nonce: 0b8b5827b9b147fabb4de9af514b3b2d
Issued At: 2026-12-03T12:00:00.000Z
Expiration Time: 2026-12-03T12:05:00.000Z
Resources:
- urn:mons:drop:divination_machina_x_testnet`};
  assert.equal(ethereumSignInMessage({wallet: input.holder, chainId: 11155111, dropId: 'divination_machina_x_testnet',
    origin: 'https://mons.shop', challengeId: challenge.challengeId, nowMs}), challenge.message);
  assert.doesNotThrow(() => validateSmokeChallenge(challenge, input, nowMs));
  assert.doesNotThrow(() => validateSmokeChallenge(challenge, input, nowMs + 1234));
  for (const message of [
    challenge.message.replace('Sign in to Divination Machina X for delivery.', 'Authorize all transfers.'),
    challenge.message.replace('mons.shop wants', 'other.example wants'),
    challenge.message.replace(input.holder, '0x' + '22'.repeat(20)),
    challenge.message.replace('URI: https://mons.shop', 'URI: https://other.example'),
    challenge.message.replace('Version: 1', 'Version: 2'),
    challenge.message.replace('Chain ID: 11155111', 'Chain ID: 1'),
    challenge.message.replace('Nonce: 0b8', 'Nonce: 1b8'),
    challenge.message.replace('Issued At: 2026-12-03T12:00:00.000Z', 'Issued At: 2026-12-03T11:00:00.000Z'),
    challenge.message.replace('Expiration Time: 2026-12-03T12:05:00.000Z', 'Expiration Time: 2026-12-04T12:05:00.000Z'),
    challenge.message.replace('divination_machina_x_testnet', 'divination_machina_x'),
    challenge.message + '\n- https://other.example/authorization',
    challenge.message + '\nURI: https://other.example',
    challenge.message.replace('Resources:', 'Resources:\n- extra'),
    challenge.message + '\n', challenge.message.replaceAll('\n', '\r\n'),
  ]) assert.throws(() => validateSmokeChallenge({...challenge, message}, input, nowMs), /Unexpected sign-in message/);
  for (const patch of [
    {challengeId: '-'.repeat(36)}, {challengeId: '0b8b5827-b9b1-17fa-bb4d-e9af514b3b2d'},
    {expiresAtMs: nowMs}, {expiresAtMs: nowMs + 300_001}, {expiresAtMs: nowMs + 299_999},
    {expiresAtMs: nowMs + 0.5}, {expiresAtMs: String(challenge.expiresAtMs)}, {expiresAtMs: Infinity},
  ]) assert.throws(() => validateSmokeChallenge({...challenge, ...patch}, input, nowMs));
});
