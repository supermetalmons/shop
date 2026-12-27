import assert from 'node:assert/strict';
import test, {after, afterEach, type TestContext} from 'node:test';
import {keccak256, stringToHex} from 'viem';
import {encodeAbi, ETHEREUM_EVENT_TOPICS} from '../../../shared/ethereum/abi.ts';
import {DMX_SALE_PRICE_WEI, type DmxSaleConfig} from '../../../shared/ethereum/dmxSale.ts';
import {dmxEnvelopeHash, dmxPurchases, readDmxPurchase, saveDmxPurchase} from '../../../src/ethereum/dmxSale.ts';
import { paymentRef } from '../../../src/ethereum/dmxPurchaseJournal.ts';
import { submitDmxPurchase } from '../../../src/ethereum/dmxSubmission.ts';
import { recoverDmxPurchase, dmxRecoveryRequest, type DmxRecoveryAction } from '../../../src/ethereum/dmxPurchaseRecovery.ts';
import {setupFrontendDom} from '../../helpers/frontendDom.ts';
import {installBrowserLocks} from '../../helpers/browserLocks.ts';

const {dom} = setupFrontendDom();
afterEach(() => window.localStorage.clear());
after(() => dom.window.close());
const addr = (n: number) => '0x'+n.toString(16).padStart(40, '0');
const hash = (n: number) => '0x'+n.toString(16).padStart(64, '0');
const buyer = addr(1), controller = addr(2), collection = addr(3), relayer = addr(4);
const returned = hash(71), included = hash(72), unrelated = hash(73);
const config: DmxSaleConfig = {chainId: 11155111, collectionAddress: collection, controllerAddress: controller,
  priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, remaining: 499, saleOpen: true};
const scope = `dmx-sale:11155111:${collection}:${controller}:${buyer}`;
const active = () => JSON.parse(window.localStorage.getItem('ethereum111k:' + scope + ':purchase:wallet-intent') ?? 'null');
const word = (a: string) => encodeAbi(['address'], [a]);
const topic = keccak256(stringToHex('CardsPurchased(address,uint256[])'));
const group = (ids: number[]) => [...ids.map(id => ({address: collection, topics: [ETHEREUM_EVENT_TOPICS.Transfer, word(controller),
  word(buyer), encodeAbi(['uint256'], [id])], data: '0x'})), {address: controller, topics: [topic, word(buyer)], data: encodeAbi(['uint256[]'], [ids])}];

async function setup(t: TestContext) {
  installBrowserLocks(t);
  const state = {sends: 0, final: 45, missingOriginal: false, candidateNonce: '0x2', candidateData: '0x1234', candidateSender: relayer,
    status: '0x1', requestHashes: [] as (string | undefined)[]};
  const provider = {request: async ({method, params}: {method: string; params?: unknown[] | Record<string, unknown>}) => {
    const args = Array.isArray(params) ? params : [];
    const id = args[0];
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_estimateGas') return '0x40000';
    if (method === 'eth_sendTransaction') {state.sends++; return returned;}
    if (method === 'eth_getTransactionCount') return '0x2';
    if (method === 'eth_getBlockByNumber') {
      const n = id === 'latest' ? 30 : id === 'finalized' ? state.final : Number(BigInt(String(id)));
      if (args[1]) return {number: '0x'+n.toString(16), hash: hash(n), transactions: []};
      return {number: '0x'+n.toString(16), hash: hash(n)};
    }
    if (method === 'eth_getTransactionByHash') {
      if (id === returned && state.missingOriginal) return null;
      return {hash: id, from: id === returned ? relayer : state.candidateSender, to: buyer, chainId: '0xaa36a7',
        nonce: id === returned ? '0x2' : state.candidateNonce, value: '0x0', input: id === returned ? '0x1234' : state.candidateData};
    }
    if (method === 'eth_getTransactionReceipt') return id === returned ? null : {transactionHash: id, blockHash: hash(40),
      blockNumber: '0x28', status: state.status, logs: state.status === '0x1' ? [...group([7]), ...group([21, 22])] : []};
    if (method === 'eth_getCode') return '0x1234';
    throw new Error(method);
  }};
  const options = { scope, config, wallet: () => ({address: buyer, provider}), check() {} };
  const buy = (quantity: number) => submitDmxPurchase({...options, quantity});
  const recover = (action: DmxRecoveryAction | string) => {
    const {intent} = dmxRecoveryRequest(scope, buyer);
    state.requestHashes.push(intent.walletHash);
    return recoverDmxPurchase({...options, intent, action: typeof action === 'string' ? {kind: 'payment', ...paymentRef(action)!} : action});
  };
  assert.equal(await buy(1), true);
  await assert.rejects(buy(2), /shared transaction/);
  assert.equal(active().walletHash, returned);
  return {state, recover};
}

test('two successful wallet returns cannot be rebound to an unrelated mint or dismissed as unsent', async t => {
  const {state, recover} = await setup(t);
  state.candidateNonce = '0x3';
  await assert.rejects(recover(unrelated), /hash returned by your wallet/);
  await assert.rejects(recover({kind: 'unsent'}), /wallet returned/);
  await assert.rejects(recover({kind: 'cancelled', hash: unrelated, original: included}), /original purchase must be the hash/);
  state.status = '0x0';
  await assert.rejects(recover({kind: 'failed', hash: unrelated}), /hash returned by your wallet/);
  assert.equal(active().walletHash, returned);
  assert.deepEqual(state.requestHashes, [returned, returned, returned, returned]);
  assert.equal(state.sends, 2);
});

test('a storage failure after wallet dispatch surfaces the returned hash', async t => {
  const prototype = dom.window.Storage.prototype;
  const store = prototype.setItem;
  t.mock.method(prototype, 'setItem', function (this: Storage, key: string, value: string) {
    if (key.endsWith(':purchase:wallet-intent') && JSON.parse(value).walletHash) throw new Error('Storage full');
    store.call(this, key, value);
  });
  await assert.rejects(setup(t), error => error instanceof Error && error.message.includes(returned) && /copy/i.test(error.message));
  assert.ok(active());
  assert.equal(dmxPurchases(scope).length, 0);
});

for (const source of ['RPC original', 'journaled original', 'no original']) {
  test('a shared hash requires an exact finalized replacement using ' + source, async t => {
    const {state, recover} = await setup(t);
    const [first] = dmxPurchases(scope);
    if (source === 'journaled original') saveDmxPurchase(scope, returned, {...first, nonce: '0x2', sender: relayer,
      envelopeHash: dmxEnvelopeHash(buyer, '0x1234', '0x0')});
    state.missingOriginal = source !== 'RPC original';
    state.final = 38;
    await assert.rejects(recover(included), /finalized fee replacement/);
    state.final = 50;
    state.candidateData = '0xbeef';
    await assert.rejects(recover(included), /finalized fee replacement/);
    state.candidateData = '0x1234';
    if (source === 'no original') {
      await assert.rejects(recover(included), /finalized fee replacement/);
      assert.equal(active().walletHash, returned);
    } else {
      assert.equal(await recover({kind: 'earlier', original: returned, hash: included, ordinal: 1}), 'earlier-recorded');
      assert.equal(await recover(included+'#2'), 'tracking');
      const second = readDmxPurchase(scope, included+'#2');
      assert.equal(second?.walletHash, returned);
      assert.deepEqual(second?.cardIds, [21, 22]);
      assert.equal(second?.settled, true);
      assert.equal(active(), null);
    }
    assert.equal(state.sends, 2);
  });
}
