import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { encodeAbi, ETHEREUM_EVENT_TOPICS } from '../shared/ethereum/abi.ts';
import { DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { dmxBuy, dmxPurchases, saveDmxPurchase } from '../src/ethereum/dmxSale.ts';
import { submitDmxPurchase } from '../src/ethereum/dmxSubmission.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
Object.defineProperty(navigator, 'locks', { configurable: true, value: {
  request: async (_name: string, _options: unknown, callback: (lock: object) => Promise<unknown>) => callback({}),
} });
afterEach(() => window.localStorage.clear());
after(() => dom.window.close());

const addr = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const word = (value: string) => encodeAbi(['address'], [value]);
const collection = addr(1), controller = addr(2), buyer = addr(3);
const originalHash = hash(101), earlierHash = hash(102), currentHash = hash(103);
const config: DmxSaleConfig = { chainId: 11155111, controllerAddress: controller, collectionAddress: collection,
  remaining: 400, saleOpen: true, priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15 };
const scope = `dmx-sale:11155111:${collection}:${controller}:${buyer}`;
const active = () => JSON.parse(window.localStorage.getItem('ethereum111k:' + scope + ':purchase:wallet-intent') ?? 'null');
const purchaseTopic = '0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])')));
const group = (ids: number[]) => [...ids.map(id => ({ address: collection, topics: [
  ETHEREUM_EVENT_TOPICS.Transfer, word(controller), word(buyer), encodeAbi(['uint256'], [id]),
], data: '0x' })), { address: controller, topics: [purchaseTopic, word(buyer)], data: encodeAbi(['uint256[]'], [ids]) }];

async function fixture(olderQuantity: number) {
  const state = { sends: 0, final: 60, earlierGroups: [group([9])], currentGroups: [group([10]), group([11, 12])],
    directEarlier: false, directCurrent: false, cancelled: false, reverted: false, canonical: true };
  saveDmxPurchase(scope, originalHash, { hash: originalHash, quantity: olderQuantity, submittedAt: 1000, submissionBlock: 20,
    requestId: 'older', settled: false, cardIds: [] });
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }) => {
    const arg = Array.isArray(params) ? params[0] : undefined;
    switch (method) {
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return '0xaa36a7';
      case 'eth_blockNumber': return '0x1e';
      case 'eth_getTransactionCount': return '0x3';
      case 'eth_estimateGas': return '0x20000';
      case 'eth_sendTransaction': state.sends++; throw new Error('Lost reply');
      case 'eth_getTransactionByHash': {
        if (arg === originalHash) return null;
        assert.ok(arg === earlierHash || arg === currentHash);
        const earlier = arg === earlierHash;
        const direct = earlier ? state.directEarlier : state.directCurrent;
        const buy = dmxBuy(config, earlier ? olderQuantity : 2);
        const cancelled = earlier && state.cancelled;
        return { hash: arg, from: direct ? buyer : addr(earlier ? 4 : 5), to: direct && !cancelled ? controller : buyer,
          nonce: earlier ? '0x3' : '0x4', input: direct ? (cancelled ? '0x' : buy.data) : '0x0123', value: direct && !cancelled ? buy.value : '0x0' };
      }
      case 'eth_getTransactionReceipt': {
        if (arg === originalHash) return null;
        const earlier = arg === earlierHash;
        return { transactionHash: arg, blockNumber: earlier ? '0x28' : '0x29', blockHash: hash(earlier ? 40 : 41),
          status: earlier && state.reverted ? '0x0' : '0x1',
          logs: earlier && state.reverted ? [] : (earlier ? state.earlierGroups : state.currentGroups).flat() };
      }
      case 'eth_getBlockByNumber': return arg === 'finalized' ? { number: '0x' + state.final.toString(16) } :
        { hash: hash(arg === '0x28' && !state.canonical ? 999 : Number(BigInt(String(arg)))), number: arg };
      default: throw new Error(method);
    }
  } };
  const recover = (answer: string | null, earlier?: string) => submitDmxPurchase({ scope, config, quantity: 2,
    wallet: () => ({ address: buyer, provider }), check() {}, recover: () => answer,
    recoverEarlier: prior => { assert.equal(prior.hash, originalHash); assert.equal(prior.quantity, olderQuantity); return earlier ?? null; } });
  await assert.rejects(recover(null), /Check your wallet/);
  return { state, recover };
}

test('overlapping quantities in a relayer batch keep the guard until two independently selected payments are finalized', async () => {
  const { state, recover } = await fixture(1);
  const requestId = active().id;
  await assert.rejects(recover(currentHash), /earlier purchase.*unresolved/i);
  assert.equal(active().id, requestId);
  state.final = 39;
  assert.equal(await recover('EARLIER ' + originalHash, earlierHash), 'earlier-recorded');
  assert.deepEqual(active().earlierPayments, { [originalHash]: earlierHash });
  assert.equal(active().id, requestId);
  assert.equal(dmxPurchases(scope).length, 1);
  await assert.rejects(recover(currentHash), /finalized outcomes/i);
  state.final = 60;
  state.canonical = false;
  await assert.rejects(recover(currentHash), /confirmed|earlier/i);
  assert.equal(active().id, requestId);
  state.canonical = true;
  assert.equal(await recover(currentHash), false);
  const purchases = dmxPurchases(scope);
  const original = purchases.find(p => p.hash === originalHash)!;
  const paid = purchases.find(p => p.hash === earlierHash)!;
  assert.equal(original.replacementHash, undefined);
  assert.equal(original.nonce, undefined);
  assert.equal(original.settled, false);
  assert.equal(paid.manualPaymentFor, originalHash);
  assert.equal(paid.sender, addr(4));
  assert.deepEqual(paid.cardIds, [9]);
  assert.equal(purchases.find(p => p.hash === currentHash)?.requestId, requestId);
  assert.equal(active(), null);
  assert.equal(state.sends, 1);
});

test('one mixed payment cannot close both orders and its tentative selection can be corrected without losing the guard', async () => {
  const { state, recover } = await fixture(1);
  assert.equal(await recover('earlier', currentHash), 'earlier-recorded');
  await assert.rejects(recover(currentHash), /reserved for an earlier/);
  assert.ok(active());
  state.earlierGroups = [group([7]), group([8])];
  await assert.rejects(recover('EARLIER', earlierHash), /confirmed|exact card/i);
  assert.equal(active().earlierPayments[originalHash], currentHash);
  state.earlierGroups = [group([7])];
  assert.equal(await recover('EARLIER', earlierHash), 'earlier-recorded');
  assert.equal(active().earlierPayments[originalHash], earlierHash);
  assert.equal(await recover(currentHash), false);
  assert.equal(state.sends, 1);
});

test('a confirmed exact direct revert can resolve the older order; an unrelated cancellation cannot', async () => {
  const { state, recover } = await fixture(2);
  state.directEarlier = true;
  state.reverted = true;
  state.cancelled = true;
  await assert.rejects(recover('EARLIER', earlierHash), /confirmed|exact card/i);
  assert.ok(active());
  state.cancelled = false;
  assert.equal(await recover('EARLIER', earlierHash), 'earlier-recorded');
  assert.equal(await recover(currentHash), false);
  const paid = dmxPurchases(scope).find(p => p.hash === earlierHash)!;
  assert.equal(paid.failed, true);
  assert.equal(paid.settled, true);
  assert.equal(paid.manualPaymentFor, originalHash);
  assert.equal(state.sends, 1);
});

test('a buyer can close an unsent current request without discarding the separately reviewed older payment', async () => {
  const { state, recover } = await fixture(1);
  assert.equal(await recover('EARLIER', earlierHash), 'earlier-recorded');
  await assert.rejects(recover('NOT SENT'), /Choose Mint again/);
  assert.equal(active(), null);
  assert.deepEqual(dmxPurchases(scope).find(p => p.hash === earlierHash)?.cardIds, [9]);
  assert.equal(state.sends, 1);
});


test('two confirmed buyer payments resolve a vanished original and keep their separate sender nonces', async () => {
  const { state, recover } = await fixture(2);
  state.directEarlier = state.directCurrent = true;
  state.earlierGroups = [group([7, 8])];
  state.currentGroups = [group([9, 10])];
  await assert.rejects(recover(currentHash), /earlier purchase.*unresolved/i);
  assert.equal(await recover('EARLIER', earlierHash), 'earlier-recorded');
  assert.ok(active());
  assert.equal(await recover(currentHash), false);
  const records = dmxPurchases(scope);
  assert.equal(records.find(p => p.hash === earlierHash)?.nonce, '0x3');
  assert.equal(records.find(p => p.hash === currentHash)?.nonce, '0x4');
  assert.equal(records.find(p => p.hash === originalHash)?.replacementHash, undefined);
  assert.equal(state.sends, 1);
});

test('a confirmed batch with no group of the unresolved earlier quantity can recover normally', async () => {
  const { state, recover } = await fixture(3);
  assert.equal(await recover(currentHash), false);
  assert.equal(active(), null);
  assert.equal(dmxPurchases(scope).find(p => p.hash === currentHash)?.sender, addr(5));
  assert.equal(state.sends, 1);
});
