import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { encodeAbi, ETHEREUM_EVENT_TOPICS } from '../../../shared/ethereum/abi.ts';
import { DMX_MAINNET_COLLECTION, DMX_MAINNET_MINT_PRICE_WEI, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { dmxBuy, dmxControllerScope, dmxEnvelopeHash, dmxPurchaseReceipt, dmxPurchaseTransaction, dmxPurchases, readDmxPurchase,
  saveDmxPurchase, verifyDmxPurchaseReceipt } from '../../../src/ethereum/dmxSale.ts';
import { dmxRecoveryRequest, recoverDmxPurchase } from '../../../src/ethereum/dmxPurchaseRecovery.ts';
import { hasDmxIntent } from '../../../src/ethereum/dmxPurchaseJournal.ts';
import { submitDmxPurchase } from '../../../src/ethereum/dmxSubmission.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const {dom} = setupFrontendDom();
afterEach(() => window.localStorage.clear());
after(() => dom.window.close());

const buyer = '0x' + '1'.repeat(40);
const controller = '0x' + '2'.repeat(40);
const executor = '0x' + '3'.repeat(40);
const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const topic = (signature: string) => '0x' + bytesToHex(keccak_256(utf8ToBytes(signature)));
const indexed = (address: string) => encodeAbi(['address'], [address]);
const config: DmxSaleConfig = {chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: controller, v3: true,
  saleOpen: true, priceWei: DMX_MAINNET_MINT_PRICE_WEI, maxQuantity: 15, remaining: 100};
const scope = dmxControllerScope(config) + ':' + buyer;
const discount = {tierId: 2, revision: '7', unitPriceWei: '50000000000000000', proof: [hash(200), hash(201)]};
const order = {quantity: 2, unitPriceWei: discount.unitPriceWei, discount, transaction: dmxBuy(config, 2, discount)};

function purchase(ids: number[], tier?: typeof discount) {
  const data = encodeAbi(['uint256[]'], [ids]);
  const transfers = ids.map(id => ({address: DMX_MAINNET_COLLECTION, data: '0x', topics: [
    ETHEREUM_EVENT_TOPICS.Transfer, indexed(controller), indexed(buyer), encodeAbi(['uint256'], [id])]}));
  const events = [...transfers, {address: controller, topics: [topic('CardsPurchased(address,uint256[])'), indexed(buyer)], data}];
  if (tier) events.push({address: controller, topics: [
    topic('DiscountApplied(address,uint256,uint256,uint256,uint256,bytes32)'), indexed(buyer)],
    data: encodeAbi(['uint256', 'uint256', 'uint256', 'uint256', 'bytes32'], [tier.tierId, tier.revision, ids.length,
      tier.unitPriceWei, '0x' + bytesToHex(keccak_256(hexToBytes(data.slice(2))))])});
  return events;
}

function fixture(t: TestContext) {
  installBrowserLocks(t);
  const receipt = {transactionHash: hash(1), blockNumber: '0x28', blockHash: hash(40), status: '0x1',
    logs: [...purchase([5, 6]), ...purchase([7, 8], discount), ...purchase([9, 10], {...discount, tierId: 3})]};
  const state = {sends: 0, loseReply: false, replacement: false, pending: false, input: order.transaction.data,
    tx: {hash: hash(1), from: executor, to: buyer, nonce:'0x3', input:'0x0123', value:'0x0'},
    final: 60, indexed: receipt.logs.filter(log => log.address === controller)};
  const provider = {request: async ({method, params}: {method: string; params?: unknown[] | Record<string, unknown>}) => {
    const args = Array.isArray(params) ? params : [];
    switch (method) {
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return '0x1';
      case 'eth_estimateGas': return '0x20000';
      case 'eth_getTransactionCount': return Number(args[1]) >= 40 ? '0x4' : '0x3';
      case 'eth_sendTransaction':
        state.sends++;
        if (state.loseReply) throw new Error('Lost wallet response');
        return hash(1);
      case 'eth_getTransactionByHash':
        return state.replacement || args[0] !== state.tx.hash ? null : state.tx;
      case 'eth_getCode': return '0x1234';
      case 'eth_getLogs':
        assert.deepEqual(args[0], {blockHash: receipt.blockHash, address: controller, topics: [[topic('CardsPurchased(address,uint256[])'),
          topic('DiscountApplied(address,uint256,uint256,uint256,uint256,bytes32)')], indexed(buyer)]});
        return state.indexed.map(log => ({...log, transactionHash: hash(1), blockHash: receipt.blockHash}));
      case 'eth_getTransactionReceipt':
        if (state.replacement && args[0] === hash(2)) return {...receipt, transactionHash: hash(2), logs: purchase([7, 8], discount)};
        return state.pending || state.replacement || args[0] !== receipt.transactionHash ? null : receipt;
      case 'eth_getBlockByNumber': {
        const number = args[0] === 'latest' ? 30 : args[0] === 'finalized' ? state.final : Number(args[0]);
        return {number:'0x' + number.toString(16), hash:hash(number), transactions: args[1] ? [
          {hash: hash(2), nonce: '0x3', from: buyer, to: controller, input: state.input, value: order.transaction.value}] : []};
      }
      default: throw new Error(method);
    }
  }};
  const options = {scope, config, wallet: () => ({address: buyer, provider}), check() {}};
  const submit = (discounted: boolean) => submitDmxPurchase({...options, quantity: 2, discount: discounted ? discount : undefined});
  const recover = (ordinal?: number) => recoverDmxPurchase({...options, config: {...config, saleOpen: false, priceWei: '1'},
    intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'payment', hash: hash(1), ordinal}});
  return {provider, receipt, state, submit, recover, options};
}

test('V3 binds equal-size smart wallet events to the original tier, revision, unit price and ordered IDs', async t => {
  const {provider, receipt} = fixture(t);
  const verify = (candidate = order) => verifyDmxPurchaseReceipt(provider, config, buyer, candidate, hash(1), receipt);
  assert.deepEqual((await verify())?.cardIds, [7, 8]);
  assert.equal((await verify())?.eventOrdinal, 2);
  assert.deepEqual((await verifyDmxPurchaseReceipt(provider, config, buyer, 2, hash(1), receipt))?.cardIds, [5, 6]);
  for (const change of [{revision: '10'}, {tierId: 4}, {unitPriceWei: '90000000000000000'}]) {
    await assert.rejects(verify({...order, discount: {...discount, ...change}}), /verify the purchased cards/);
  }
  receipt.logs[6].data = receipt.logs[6].data.slice(0, -64) + hash(10).slice(2);
  await assert.rejects(verify(), /verify the purchased cards/);
  receipt.logs = [...purchase([7, 8], discount)];
  receipt.logs.splice(3, 0, {address: buyer, topics: [], data: '0x'});
  await assert.rejects(verify(), /verify the purchased cards/);
});

test('V3 recovers a lost response after repricing without assigning a regular event or resending', async t => {
  const {state, submit, recover} = fixture(t);
  state.loseReply = true;
  await assert.rejects(submit(true), /Check your wallet/);
  await assert.rejects(recover(1), /does not match/);
  await assert.rejects(recover(3), /does not match/);
  assert.equal(await recover(), 'tracking');
  const [row] = dmxPurchases(scope);
  assert.equal(row.eventOrdinal, 2);
  assert.deepEqual(row.cardIds, [7, 8]);
  assert.deepEqual(row.transaction, order.transaction);
  assert.deepEqual(row.discount, discount);
  assert.throws(() => dmxPurchaseTransaction(config, {...row, discount: {...discount, proof: []}}), /terms have changed/);
  assert.equal(state.sends, 1);
});

for (const direct of [true, false]) test(`a dropped discount cannot block a distinct finalized ${direct ? 'direct' : 'batched'} payment`, async t => {
  const {state, submit, recover, receipt} = fixture(t);
  const earlier = {...order, hash: hash(89), submittedAt: Date.now() - 60_000, cardIds: [], settled: false, submissionBlock: 10};
  saveDmxPurchase(scope, earlier.hash, earlier);
  state.loseReply = true;
  await assert.rejects(submit(false), /Check your wallet/);
  if (direct) {
    const regular = dmxBuy(config, 2);
    state.tx = {...state.tx, from: buyer, to: controller, input: regular.data, value: regular.value};
    receipt.logs = purchase([5, 6]);
  } else {
    await assert.rejects(recover(), /earlier purchase is still unresolved/i);
    receipt.logs = [...purchase([5, 6]), ...purchase([9, 10], {...discount, tierId: 3})];
  }
  state.final = 39;
  await assert.rejects(recover(), /earlier purchase is still unresolved/i);
  assert.equal(hasDmxIntent(scope), true);
  state.final = 60;
  saveDmxPurchase(scope, earlier.hash, {...earlier, transaction: undefined, discount: undefined, unitPriceWei: undefined});
  await assert.rejects(recover(), /earlier purchase is still unresolved/i);
  saveDmxPurchase(scope, earlier.hash, earlier);
  assert.equal(await recover(), 'tracking');
  assert.deepEqual(readDmxPurchase(scope, earlier.hash), earlier);
  assert.equal(hasDmxIntent(scope), false);
  assert.equal(state.sends, 1);
});

test('V3 separates a regular and a discounted order returning the same smart wallet hash', async t => {
  const {submit, recover, provider, state} = fixture(t);
  await submit(false);
  await assert.rejects(submit(true), /shared transaction hash/);
  assert.equal(await recover(), 'tracking');
  const regular = readDmxPurchase(scope, hash(1))!;
  assert.deepEqual((await dmxPurchaseReceipt(provider, config, buyer, regular))?.cardIds, [5, 6]);
  assert.deepEqual(readDmxPurchase(scope, hash(1) + '#2')?.cardIds, [7, 8]);
  assert.equal(state.sends, 2);
});

test('a finalized regular delivery does not keep a failed discount pending or block recovery', async t => {
  const {provider, receipt, state, submit, recover} = fixture(t);
  await submit(true);
  await assert.rejects(submit(false), /shared transaction hash/);
  receipt.logs = purchase([5, 6]);
  const saved = readDmxPurchase(scope, hash(1))!;
  const poll = () => dmxPurchaseReceipt(provider, config, buyer, saved);
  assert.equal(await poll(), undefined);
  state.indexed = receipt.logs.filter(log => log.address === controller);
  state.final = 39;
  assert.equal(await poll(), undefined);
  state.final = 60;
  const failed = await poll();
  assert.ok(failed?.settled && failed.failed && !failed.cardIds.length);
  assert.equal(await recover(), 'tracking');
  assert.deepEqual(readDmxPurchase(scope, hash(1) + '#1')?.cardIds, [5, 6]);
  assert.ok(readDmxPurchase(scope, hash(1))?.discount);
  assert.equal(state.sends, 2);
});

for (const tier of [undefined, discount]) test(`a failed first leg cannot claim a smaller ${tier ? 'discounted' : 'regular'} delivery`, async t => {
  const {provider, receipt, state, submit, recover, options} = fixture(t);
  await submit(!!tier);
  await assert.rejects(submitDmxPurchase({...options, quantity: 1, discount: tier}), /shared transaction hash/);
  receipt.logs = purchase([7], tier);
  state.indexed = receipt.logs.filter(log => log.address === controller);
  state.final = 39;
  await assert.rejects(recover(), /already belongs/);
  state.final = 60;
  const [first] = dmxPurchases(scope);
  const failed = await dmxPurchaseReceipt(provider, config, buyer, first);
  assert.ok(failed?.settled && failed.failed);
  if (tier) saveDmxPurchase(scope, first.hash, {...first, ...failed});
  assert.equal(await recover(tier ? 1 : undefined), 'tracking');
  assert.deepEqual(readDmxPurchase(scope, hash(1) + '#1')?.cardIds, [7]);
  assert.equal(readDmxPurchase(scope, first.hash)?.quantity, 2);
  assert.equal(hasDmxIntent(scope), false);
  assert.equal(state.sends, 2);
});

for (const tier of [discount, undefined]) test(`identical ${tier ? 'discounted' : 'regular'} requests can share one finalized delivery without crediting it twice`, async t => {
  const {options, state, receipt, provider, recover} = fixture(t);
  const buy = () => submitDmxPurchase({...options, quantity: 1, discount: tier});
  await buy();
  await assert.rejects(buy(), /shared transaction hash/);
  const [original] = dmxPurchases(scope);
  const request = {...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'failed', hash: hash(1)} as const};
  receipt.logs = purchase([7], tier);
  state.indexed = receipt.logs.filter(log => log.address === controller);
  const delivery = await dmxPurchaseReceipt(provider, config, buyer, original);
  assert.ok(delivery?.settled);
  const credited = {...original, ...delivery};
  for (const change of [{settled: false}, {blockHash: hash(41)}, {cardIds: [8]}, {eventOrdinal: 2}]) {
    saveDmxPurchase(scope, original.hash, {...credited, ...change});
    await assert.rejects(recoverDmxPurchase(request), /Could not verify/);
  }
  saveDmxPurchase(scope, original.hash, credited);
  await assert.rejects(recover(1), /already belongs/);
  const confirmation = await recoverDmxPurchase(request);
  assert.ok(typeof confirmation === 'object' && confirmation.kind === 'failed');
  assert.ok(hasDmxIntent(scope));
  receipt.logs.push(...purchase([8], tier));
  state.indexed = receipt.logs.filter(log => log.address === controller);
  await assert.rejects(recoverDmxPurchase({...request, confirmation}), /Could not verify/);
  receipt.logs = purchase([7], tier);
  await assert.rejects(recoverDmxPurchase({...request, confirmation}), /Could not verify/);
  state.indexed = receipt.logs.filter(log => log.address === controller);
  assert.equal(await recoverDmxPurchase({...request, confirmation}), 'failure-acknowledged');
  assert.equal(hasDmxIntent(scope), false);
  assert.deepEqual(dmxPurchases(scope), [credited]);
  assert.equal(state.sends, 2);
});

test('an acknowledged failed batch leg leaves the other purchase intact', async t => {
  const {options, receipt, state, submit, provider} = fixture(t);
  await submit(false);
  await assert.rejects(submit(true), /shared transaction hash/);
  const request = {...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'failed', hash: hash(1)} as const};
  await assert.rejects(recoverDmxPurchase(request), /Could not verify/);
  receipt.logs = purchase([5, 6]);
  state.indexed = purchase([5, 6], discount).filter(log => log.address === controller);
  await assert.rejects(recoverDmxPurchase(request), /Could not verify/);
  state.indexed = state.indexed.slice(0, 1);
  const confirmation = await recoverDmxPurchase(request);
  assert.ok(typeof confirmation === 'object' && confirmation.kind === 'failed');
  assert.equal(await recoverDmxPurchase({...request, confirmation}), 'failure-acknowledged');
  assert.equal(hasDmxIntent(scope), false);
  const [original] = dmxPurchases(scope);
  assert.deepEqual((await dmxPurchaseReceipt(provider, config, buyer, original))?.cardIds, [5, 6]);
  assert.equal(state.sends, 2);
});

test('V3 verifies a failed one-card order alongside a successful two-card regular order', async t => {
  const {options, receipt, state, submit} = fixture(t);
  await submit(false);
  await assert.rejects(submitDmxPurchase({...options, quantity: 1}), /shared transaction hash/);
  const [original] = dmxPurchases(scope);
  const request = {...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'failed', hash: hash(1)} as const};
  receipt.logs = [...purchase([5, 6]), ...purchase([7])];
  state.indexed = receipt.logs.filter(log => log.address === controller);
  await assert.rejects(recoverDmxPurchase(request), /Could not verify/);
  receipt.logs = purchase([5, 6]);
  await assert.rejects(recoverDmxPurchase(request), /Could not verify/);
  state.indexed = receipt.logs.filter(log => log.address === controller);
  const confirmation = await recoverDmxPurchase(request);
  assert.ok(typeof confirmation === 'object' && confirmation.kind === 'failed');
  assert.equal(await recoverDmxPurchase({...request, confirmation}), 'failure-acknowledged');
  assert.deepEqual(dmxPurchases(scope), [original]);
  assert.equal(hasDmxIntent(scope), false);
  assert.equal(state.sends, 2);
});

test('a different-sized delivery cannot clear a lost wallet response without a shared hash', async t => {
  const {options, receipt, state} = fixture(t);
  state.loseReply = true;
  await assert.rejects(submitDmxPurchase({...options, quantity: 1}), /Check your wallet/);
  receipt.logs = purchase([5, 6]);
  state.indexed = receipt.logs.filter(log => log.address === controller);
  await assert.rejects(recoverDmxPurchase({...options, intent: dmxRecoveryRequest(scope, buyer).intent,
    action: {kind: 'failed', hash: hash(1)}}), /Could not verify/);
  assert.equal(hasDmxIntent(scope), true);
});

test('V3 rejects a repriced direct payment before and after inclusion, including a cached pending envelope', async t => {
  const {state, submit, receipt, provider} = fixture(t);
  await submit(false);
  const [row] = dmxPurchases(scope);
  const changed = dmxBuy({...config, priceWei: '90000000000000000'}, 2);
  state.tx = {...state.tx, from: buyer, to: controller, input: changed.data, value: changed.value};
  receipt.logs = purchase([5, 6]);
  state.pending = true;
  assert.equal(await dmxPurchaseReceipt(provider, config, buyer, row), undefined);
  state.pending = false;
  assert.equal(await dmxPurchaseReceipt(provider, config, buyer, row), undefined);
  const cached = {...row, sender: buyer, nonce: state.tx.nonce, envelopeHash: dmxEnvelopeHash(controller, changed.data, changed.value)};
  assert.equal(await dmxPurchaseReceipt(provider, config, buyer, cached), undefined);
  state.tx.value = row.transaction!.value;
  assert.deepEqual((await dmxPurchaseReceipt(provider, config, buyer, row))?.cardIds, [5, 6]);
});

test('a cached V3 wallet envelope requires a verified wrapper before assigning a batch event', async t => {
  const {state, submit, provider} = fixture(t);
  await submit(true);
  const [row] = dmxPurchases(scope);
  state.pending = true;
  const pending = await dmxPurchaseReceipt(provider, config, buyer, row);
  assert.ok(pending?.envelopeHash);
  const poll = () => dmxPurchaseReceipt(provider, config, buyer, {...row, ...pending});
  state.pending = false;
  state.tx.hash = hash(3);
  assert.equal(await poll(), undefined);
  state.tx.hash = row.hash;
  assert.deepEqual((await poll())?.cardIds, [7, 8]);
});

for (const status of ['0x0', '0x1']) test(`a shared wallet batch with no deliveries can be acknowledged after finality (${status})`, async t => {
  const {options, receipt, state, submit, provider} = fixture(t);
  await submit(false);
  await assert.rejects(submit(true), /shared transaction hash/);
  receipt.status = status;
  receipt.logs = [];
  state.indexed = [];
  const request = {...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'failed', hash: hash(1)} as const};
  state.final = 39;
  await assert.rejects(recoverDmxPurchase(request), /Could not verify/);
  state.final = 60;
  const [original] = dmxPurchases(scope);
  assert.ok((await dmxPurchaseReceipt(provider, config, buyer, original))?.failed);
  const confirmation = await recoverDmxPurchase(request);
  assert.ok(typeof confirmation === 'object' && confirmation.kind === 'failed');
  assert.equal(hasDmxIntent(scope), true);
  assert.equal(await recoverDmxPurchase({...request, confirmation}), 'failure-acknowledged');
  assert.equal(hasDmxIntent(scope), false);
  assert.deepEqual(dmxPurchases(scope), [original]);
  assert.equal(state.sends, 2);
});

test('V3 fee replacement must retain the original proof and payment after the live sale changes', async t => {
  const {provider, state, submit} = fixture(t);
  await submit(true);
  state.replacement = true;
  const row = {...readDmxPurchase(scope, hash(1))!, sender: buyer, nonce: '0x3'};
  const current = {...config, saleOpen: false, priceWei: '1'};
  const settled = await dmxPurchaseReceipt(provider, current, buyer, row);
  assert.deepEqual(settled?.cardIds, [7, 8]);
  assert.equal(settled?.replacementHash, hash(2));
  state.input = dmxBuy(config, 2, {...discount, proof: []}).data;
  const changed = await dmxPurchaseReceipt(provider, current, buyer, row);
  assert.equal(changed?.consumedBy, hash(2));
  assert.equal(changed?.replacementHash, undefined);
  assert.deepEqual(changed?.cardIds, []);
});
