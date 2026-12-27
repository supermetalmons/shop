import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { encodeAbi, ETHEREUM_EVENT_TOPICS, type EthereumLog } from '../../../shared/ethereum/abi.ts';
import { DMX_SALE_PRICE_WEI } from '../../../shared/ethereum/dmxSale.ts';
import { dmxBuy, dmxPurchases, saveDmxPurchase } from '../../../src/ethereum/dmxSale.ts';
import { submitDmxPurchase } from '../../../src/ethereum/dmxSubmission.ts';
import { recoverDmxPurchase, dmxRecoveryRequest } from '../../../src/ethereum/dmxPurchaseRecovery.ts';
import { hasDmxIntent } from '../../../src/ethereum/dmxPurchaseJournal.ts';
import { installBrowserLocks } from '../../helpers/browserLocks.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { keccak256, stringToHex } from 'viem';

const { dom } = setupFrontendDom();
afterEach(() => window.localStorage.clear());
after(() => dom.window.close());

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;
const buyer = address(1), collection = address(2), controller = address(3), relayer = address(4);
const config = {chainId: 11155111 as const, collectionAddress: collection, controllerAddress: controller,
  priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, remaining: 499, saleOpen: true};
const scope = `dmx-sale:11155111:${collection}:${controller}:${buyer}`;
const candidate = hash(1000), topic = keccak256(stringToHex('CardsPurchased(address,uint256[])'));
const word = (a: string) => encodeAbi(['address'], [a]);
const transfer: EthereumLog = {address: collection, topics: [ETHEREUM_EVENT_TOPICS.Transfer, word(controller), word(buyer),
  encodeAbi(['uint256'], [42])], data: '0x'};
const purchase: EthereumLog = {address: controller, topics: [topic, word(buyer)], data: encodeAbi(['uint256[]'], [[42]])};
const intent = () => window.localStorage.getItem(`ethereum111k:${scope}:purchase:wallet-intent`);

async function fixture(t: TestContext) {
  installBrowserLocks(t);
  const state = {head: 30, height: 40, finalized: 50, replacedHead: false,
    tx: {from: relayer, to: buyer, input: '0xabcdef12', nonce: '0x8', value: '0x0'}, status: '0x0', canonical: true, exists: true, pending: false,
    logs: [] as EthereumLog[], indexed: [] as EthereumLog[], logsQueried: false, receiptHash: candidate, sends: 0, confirmations: [] as string[],
    codeAt: new Map<string, string>(), codeLookups: [] as unknown[][], reorgOnCode: false};
  const provider = {request: async ({method, params}: {method: string; params?: unknown[] | Record<string, unknown>}) => {
    const [arg] = Array.isArray(params) ? params : [];
    switch (method) {
      case 'eth_chainId': return '0xaa36a7';
      case 'eth_accounts': return [buyer];
      case 'eth_blockNumber': return hex(state.head);
      case 'eth_getTransactionCount': return state.replacedHead ? '0x2' : '0x3';
      case 'eth_getCode':
        state.codeLookups.push(Array.isArray(params) ? params : []);
        if (state.reorgOnCode) state.canonical = false;
        return state.codeAt.get(String(arg)) ?? '0x1234';
      case 'eth_estimateGas': return '0x20000';
      case 'eth_sendTransaction': state.sends++; throw new Error('Lost wallet reply');
      case 'eth_getBlockByNumber': {
        const number = arg === 'latest' ? state.head : arg === 'finalized' ? state.finalized : Number(BigInt(String(arg)));
        return {number: hex(number), hash: hash(number === state.height && !state.canonical ? number + 10_000 :
          state.replacedHead && number === state.head ? number + 1000 : number), parentHash: hash(number - 1),
          timestamp: hex(1_000 + number)};
      }
      case 'eth_getTransactionByHash': return state.exists && arg === candidate ? {hash: candidate, ...state.tx, chainId: '0xaa36a7'} : null;
      case 'eth_getTransactionReceipt': return state.exists && !state.pending && arg === candidate ? {transactionHash: state.receiptHash,
        from: state.tx.from, to: state.tx.to, blockNumber: hex(state.height),
        blockHash: hash(state.replacedHead && state.height === state.head ? state.height + 1000 : state.height), status: state.status, logs: state.logs} : null;
      case 'eth_getLogs':
        assert.deepEqual(arg, {blockHash: hash(state.height), address: controller, topics: [topic, word(buyer)]});
        state.logsQueried = true;
        return state.indexed.map(log => ({...log, transactionHash: candidate, blockHash: hash(state.height)}));
      default: throw new Error('Unexpected mock RPC ' + method);
    }
  }};
  const options = {scope, config, wallet: () => ({address: buyer, provider}), check() {}};
  await assert.rejects(submitDmxPurchase({...options, quantity: 2}), /Check your wallet activity/i);
  assert.equal(hasDmxIntent(scope), true);
  state.head = 60;
  const attempt = (payment: string) => recoverDmxPurchase({...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'payment', hash: payment}});
  const recover = async (confirm = true) => {
    const request = {...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'failed', hash: candidate} as const};
    const confirmation = await recoverDmxPurchase(request);
    assert.ok(typeof confirmation === 'object' && confirmation.kind === 'failed');
    state.confirmations.push(confirmation.hash);
    return confirm ? recoverDmxPurchase({...request, confirmation}) : confirmation;
  };
  return {state, attempt, recover};
}

for (const kind of ['outer revert', 'successful wrapper with no delivery'] as const) {
  test(`FAILED acknowledges ${kind} without recording a paid purchase or sending again`, async t => {
    const {state, recover} = await fixture(t);
    if (kind === 'successful wrapper with no delivery') {
      state.status = '0x1';
      state.logs = [{address: buyer, topics: [hash(99)], data: '0x'}];
    }
    assert.equal(await recover(), 'failure-acknowledged');
    assert.deepEqual(state.confirmations, [candidate]);
    if (state.status === '0x1') assert.equal(state.logsQueried, true);
    assert.equal(hasDmxIntent(scope), false);
    assert.deepEqual(dmxPurchases(scope), []);
    assert.equal(state.sends, 1);
  });
}

for (const [label, sender, data] of [
  ['plain unrelated transfer', address(8), '0x'],
  ['calldata sent to an unrelated EOA', address(8), '0x12345678'],
  ['ordinary transfer from the buyer', buyer, '0x'],
] as const) {
  test('FAILED ignores a ' + label, async t => {
    const {state, recover} = await fixture(t);
    state.tx = {...state.tx, from: sender, to: address(9), input: data, value: '0x1'};
    state.status = '0x1'; state.codeAt.set(state.tx.to, '0x');
    const before = intent();
    await assert.rejects(recover(), /Could not verify/);
    assert.equal(intent(), before); assert.deepEqual(state.confirmations, []); assert.equal(state.sends, 1);
  });
}

test('a failed counterfactual purchase checks the factory at the receipt block without requiring deployed buyer code', async t => {
  const {state, recover} = await fixture(t);
  state.tx.to = address(9); state.codeAt.set(buyer, '0x');
  assert.equal(await recover(), 'failure-acknowledged');
  assert.deepEqual(state.codeLookups, [[state.tx.to, hex(state.height)], [state.tx.to, hex(state.height)]]);
  assert.equal(state.sends, 1);
});

test('a funded executor fallback with empty calldata can acknowledge a finalized failed delivery', async t => {
  const {state, recover} = await fixture(t);
  state.tx = {...state.tx, to: address(9), input: '0x', value: '0x1'};
  state.status = '0x1'; state.codeAt.set(buyer, '0x');
  assert.equal(await recover(), 'failure-acknowledged');
  assert.deepEqual(state.codeLookups, [[state.tx.to, hex(state.height)], [state.tx.to, hex(state.height)]]);
  assert.equal(state.sends, 1);
});

test('a reorg during the executor-code lookup keeps the failed-purchase guard', async t => {
  const {state, recover} = await fixture(t);
  state.reorgOnCode = true;
  await assert.rejects(recover(), /Could not verify/);
  assert.ok(intent()); assert.deepEqual(state.confirmations, []);
});

test('cancelling the FAILED confirmation preserves the exact wallet intent', async t => {
  const {state, recover} = await fixture(t);
  const before = intent();
  assert.deepEqual(await recover(false), {kind: 'failed', hash: candidate});
  assert.deepEqual(state.confirmations, [candidate]);
  assert.equal(intent(), before);
  assert.deepEqual(dmxPurchases(scope), []);
  assert.equal(state.sends, 1);
});

test('a bare reverted wrapper hash cannot release the guard', async t => {
  const {state, attempt} = await fixture(t);
  const before = intent();
  await assert.rejects(attempt(candidate));
  assert.deepEqual(state.confirmations, []);
  assert.equal(intent(), before);
  assert.deepEqual(dmxPurchases(scope), []);
  assert.equal(state.sends, 1);
});

for (const reason of ['before submission', 'not finalized', 'orphaned receipt', 'missing transaction', 'pending transaction',
  'receipt for another hash', 'malformed log', 'indexed buyer delivery omitted by receipt', 'delivered different quantity',
  'earlier order owns the hash', 'older order has unresolved overlapping quantity'] as const) {
  test(`FAILED preserves the guard when evidence is ineligible: ${reason}`, async t => {
    const {state, recover} = await fixture(t);
    switch (reason) {
      case 'before submission': state.height = 29; break;
      case 'not finalized': state.finalized = state.height - 1; break;
      case 'orphaned receipt': state.canonical = false; break;
      case 'missing transaction': state.exists = false; break;
      case 'pending transaction': state.pending = true; break;
      case 'receipt for another hash': state.receiptHash = hash(2000); break;
      case 'malformed log': state.status = '0x1'; state.logs = [{address: 'bad', topics: [], data: '0x'}]; break;
      case 'indexed buyer delivery omitted by receipt': state.status = '0x1'; state.indexed = [purchase]; break;
      case 'delivered different quantity': state.status = '0x1'; state.logs = [transfer, purchase]; state.indexed = [purchase]; break;
      case 'earlier order owns the hash':
        saveDmxPurchase(scope, candidate, {hash: candidate, quantity: 2, submittedAt: 1, cardIds: [], settled: false}); break;
      case 'older order has unresolved overlapping quantity':
        saveDmxPurchase(scope, hash(3000), {hash: hash(3000), quantity: 2, submittedAt: 1, cardIds: [], settled: false}); break;
    }
    const before = intent(), purchases = dmxPurchases(scope);
    await assert.rejects(recover());
    assert.deepEqual(state.confirmations, []);
    assert.equal(intent(), before);
    assert.deepEqual(dmxPurchases(scope), purchases);
    assert.equal(state.sends, 1);
  });
}


function twoCardDelivery(recipient: string): EthereumLog[] {
  return [...[42, 43].map(id => ({address: collection, topics: [ETHEREUM_EVENT_TOPICS.Transfer, word(controller), word(recipient),
    encodeAbi(['uint256'], [id])], data: '0x'})),
  {address: controller, topics: [topic, word(recipient)], data: encodeAbi(['uint256[]'], [[42, 43]])}];
}

for (const mismatch of ['wrong sender', 'wrong quantity', 'wrong price', 'wrong selector'] as const) {
  test('FAILED rejects a direct controller call with ' + mismatch + ' before confirmation', async t => {
    const { state, recover } = await fixture(t);
    const tx = dmxBuy(config, mismatch === 'wrong quantity' ? 1 : 2);
    state.tx = { from: mismatch === 'wrong sender' ? relayer : buyer, to: controller, nonce: '0x8',
      input: mismatch === 'wrong selector' ? '0x12345678' : tx.data, value: mismatch === 'wrong price' ? '0x0' : tx.value };
    if (mismatch === 'wrong sender') {
      state.status = '0x1';
      state.logs = twoCardDelivery(relayer);
    }
    const guard = intent();
    await assert.rejects(recover(), /Could not verify/);
    assert.equal(intent(), guard);
    assert.deepEqual(state.confirmations, []);
    assert.equal(state.sends, 1);
  });
}

test('the matching direct failed buy still needs explicit confirmation', async t => {
  const {state, recover} = await fixture(t);
  const tx = dmxBuy(config, 2);
  state.tx = {from: buyer, to: controller, input: tx.data, value: tx.value, nonce: '0x3'};
  assert.equal(await recover(), 'failure-acknowledged');
  assert.deepEqual(state.confirmations, [candidate]);
  assert.equal(state.sends, 1);
});

test('a finalized direct buy can recover a nonce rolled back by replacement of the submission block', async t => {
  const {state, attempt} = await fixture(t);
  const tx = dmxBuy(config, 2);
  state.tx = {from: buyer, to: controller, input: tx.data, value: tx.value, nonce: '0x2'};
  state.height = state.head = 30;
  state.replacedHead = true;
  state.status = '0x1';
  state.logs = twoCardDelivery(buyer);
  assert.equal(await attempt(candidate), 'tracking');
  assert.equal(dmxPurchases(scope)[0].hash, candidate);
  assert.equal(intent(), null);
  assert.equal(state.sends, 1);
});

test('a route change after durable reservation stops wallet dispatch and releases the unsent guard', async t => {
  installBrowserLocks(t);
  const {subscribeEthereumStorage} = await import('../../../src/ethereum/state.ts');
  let routeActive = true, sends = 0;
  const provider = { request: async ({method}: {method: string}) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getBlockByNumber') return {number: '0x10', hash: hash(16)};
    if (method === 'eth_getTransactionCount') return '0x3';
    if (method === 'eth_estimateGas') return '0x10000';
    if (method === 'eth_sendTransaction') { sends++; return candidate; }
    throw new Error(method);
  }};
  const unsubscribe = subscribeEthereumStorage(scope + ':purchase:wallet-intent', () => {
    if (intent()) queueMicrotask(() => { routeActive = false; });
  });
  const submit = () => submitDmxPurchase({ scope, config, quantity: 2, wallet: () => ({ address: buyer, provider }),
    check() { if (!routeActive) throw new Error('Sale route changed'); } });
  try {
    await assert.rejects(submit(), /Sale route changed/);
    assert.equal(sends, 0);
    assert.equal(intent(), null);
    assert.deepEqual(dmxPurchases(scope), []);
  } finally { unsubscribe(); }
  routeActive = true;
  assert.equal(await submit(), true);
  assert.equal(sends, 1);
});
