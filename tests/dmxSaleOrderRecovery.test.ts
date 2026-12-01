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
  const state = { sends: 0, final: 60, pendingCurrent: false, lookedUp: [] as string[], earlierGroups: [group([9])], currentGroups: [group([10]), group([11, 12])],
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
        state.lookedUp.push(String(arg));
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
        state.lookedUp.push(String(arg));
        if (arg === currentHash && state.pendingCurrent) return null;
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

for (const quantity of [1, 2]) {
  test(`a finalized ${quantity}-card payment needs no new RPC check when recovering another pending order`, async () => {
    const { state, recover } = await fixture(quantity);
    state.pendingCurrent = state.directCurrent = true;
    saveDmxPurchase(scope, earlierHash, {
      hash: earlierHash, manualPaymentFor: originalHash, submittedAt: 1000, quantity,
      settled: true, blockNumber: 40, blockHash: hash(40), cardIds: [7, 8].slice(0, quantity),
      sender: buyer, nonce: '0x3',
    });
    assert.equal(await recover(currentHash), false);
    assert.equal(active(), null);
    assert.deepEqual([...new Set(state.lookedUp)], [currentHash]);
    assert.equal(dmxPurchases(scope).find(p => p.hash === currentHash)?.settled, false);
    assert.equal(state.sends, 1);
  });
}

test('NOT SENT retains the current intent until the selected payment is finalized or the buyer removes it', async () => {
  const { state, recover } = await fixture(1);
  const id = active().id;
  state.final = 39;
  assert.equal(await recover('EARLIER', earlierHash), 'earlier-recorded');
  await assert.rejects(recover('NOT SENT'), /not finalized.*REMOVE/i);
  assert.equal(active().id, id);
  assert.equal(dmxPurchases(scope).find(p => p.hash === earlierHash), undefined);
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, { ...original, nonce: '0x7', sender: buyer });
  state.canonical = false;
  await assert.rejects(recover('NOT SENT'), /correct or REMOVE/);
  assert.deepEqual(active().earlierPayments, { [originalHash]: earlierHash });
  const lookups = state.lookedUp.length;
  assert.equal(await recover('EARLIER ' + originalHash, 'REMOVE'), 'earlier-removed');
  assert.equal(state.lookedUp.length, lookups);
  assert.equal(active().id, id);
  assert.deepEqual(active().earlierPayments, {});
  await assert.rejects(recover('NOT SENT'), /Choose Mint again/);
  assert.equal(active(), null);
  assert.equal(dmxPurchases(scope)[0].nonce, '0x7');
  assert.equal(state.sends, 1);
});

test('a known sender nonce does not prevent correcting an orphaned provisional selection', async () => {
  const { state, recover } = await fixture(1);
  const id = active().id;
  assert.equal(await recover('EARLIER', earlierHash), 'earlier-recorded');
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, { ...original, nonce: '0x7', sender: buyer });
  state.canonical = false;
  assert.equal(await recover('EARLIER ' + originalHash, currentHash), 'earlier-recorded');
  assert.equal(active().id, id);
  assert.deepEqual(active().earlierPayments, { [originalHash]: currentHash });
  await assert.rejects(recover(currentHash), /reserved for an earlier purchase/);
  assert.equal(state.sends, 1);
});

test('an older-format provisional manual row can be corrected and a finalized assignment stays reserved', async () => {
  const { state, recover } = await fixture(1);
  const id = active().id;
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, { ...original, nonce: '0x7', sender: buyer });
  const provisional = { ...original, hash: earlierHash, requestId: undefined, manualPaymentFor: originalHash,
    nonce: '0x3', sender: addr(4), settled: false, blockNumber: 40, blockHash: hash(40), cardIds: [9] };
  saveDmxPurchase(scope, earlierHash, provisional);
  state.canonical = false;
  assert.equal(await recover('EARLIER ' + originalHash, currentHash), 'earlier-recorded');
  assert.deepEqual(active().earlierPayments, { [originalHash]: currentHash });
  assert.equal(dmxPurchases(scope).find(row => row.hash === earlierHash), undefined);
  state.canonical = true;
  saveDmxPurchase(scope, earlierHash, { ...provisional, settled: true, sender: buyer, replacementHash: hash(105) });
  await assert.rejects(recover('EARLIER ' + originalHash, currentHash), /finalized payment is already assigned/);
  assert.equal(await recover('EARLIER ' + originalHash, 'REMOVE'), 'earlier-removed');
  assert.equal(dmxPurchases(scope).find(row => row.hash === earlierHash)?.settled, true);
  assert.equal(active().id, id);
  assert.equal(state.sends, 1);
});

test('removing an orphaned older-format assignment preserves the original record and performs no payment lookup', async () => {
  const { state, recover } = await fixture(1);
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, earlierHash, { ...original, hash: earlierHash, manualPaymentFor: originalHash, requestId: undefined });
  state.canonical = false;
  const lookups = state.lookedUp.length;
  assert.equal(await recover('EARLIER ' + originalHash, 'REMOVE'), 'earlier-removed');
  assert.equal(state.lookedUp.length, lookups);
  assert.deepEqual(dmxPurchases(scope), [original]);
  assert.ok(active());
  await assert.rejects(recover('NOT SENT'), /Choose Mint again/);
  assert.equal(state.sends, 1);
});

test('NOT SENT validates every selection before writing any finalized manual assignment', async () => {
  const { state, recover } = await fixture(1);
  const otherOriginal = hash(104);
  saveDmxPurchase(scope, otherOriginal, { hash: otherOriginal, quantity: 2, submittedAt: 1001, submissionBlock: 21,
    requestId: 'another-older-order', cardIds: [], settled: false });
  const guarded = { ...active(), earlierPayments: { [originalHash]: earlierHash, [otherOriginal]: currentHash } };
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(guarded));
  state.final = 40;
  await assert.rejects(recover('NOT SENT'), /not finalized/);
  assert.equal(dmxPurchases(scope).filter(row => row.manualPaymentFor).length, 0);
  assert.deepEqual(active(), guarded);
  state.final = 60;
  await assert.rejects(recover('NOT SENT'), /Choose Mint again/);
  assert.equal(active(), null);
  assert.equal(dmxPurchases(scope).filter(row => row.manualPaymentFor && row.settled).length, 2);
  assert.equal(state.sends, 1);
});
