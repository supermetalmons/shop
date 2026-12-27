import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { encodeAbi, ETHEREUM_EVENT_TOPICS } from '../../../shared/ethereum/abi.ts';
import { DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { dmxBuy, dmxEnvelopeHash, dmxPurchaseKey, dmxPurchaseReceipt, dmxPurchases, readDmxPurchase, saveDmxPurchase } from '../../../src/ethereum/dmxSale.ts';
import { paymentRef } from '../../../src/ethereum/dmxPurchaseJournal.ts';
import { submitDmxPurchase } from '../../../src/ethereum/dmxSubmission.ts';
import { recoverDmxPurchase, dmxRecoveryRequest, type DmxRecoveryAction } from '../../../src/ethereum/dmxPurchaseRecovery.ts';
import type { EIP1193Provider, EthereumProviderListener } from '../../../src/wallet/injectedEthereumProviders.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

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
const unsent = {kind: 'unsent'} as const;
const earlierPayment = (payment: string, original = originalHash): DmxRecoveryAction => ({kind: 'earlier', ...paymentRef(payment)!, original});
const recoveryAction = (action: DmxRecoveryAction | string): DmxRecoveryAction =>
  typeof action === 'string' ? {kind: 'payment', ...paymentRef(action)!} : action;
const purchaseTopic = '0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])')));
const group = (ids: number[]) => [...ids.map(id => ({ address: collection, topics: [
  ETHEREUM_EVENT_TOPICS.Transfer, word(controller), word(buyer), encodeAbi(['uint256'], [id]),
], data: '0x' })), { address: controller, topics: [purchaseTopic, word(buyer)], data: encodeAbi(['uint256[]'], [ids]) }];

async function fixture(olderQuantity: number, initialPrice = config.priceWei) {
  const sale = {...config, priceWei: initialPrice};
  const state = { sends: 0, earlierPrice: config.priceWei, currentPrice: initialPrice, final: 60, pendingCurrent: false, lookedUp: [] as string[], earlierGroups: [group([9])], currentGroups: [group([10]), group([11, 12])],
    directEarlier: false, directCurrent: false, cancelled: false, reverted: false, canonical: true };
  saveDmxPurchase(scope, originalHash, { hash: originalHash, quantity: olderQuantity, submittedAt: 1000, submissionBlock: 20,
    requestId: 'older', settled: false, cardIds: [] });
  const provider = { request: async ({ method, params }: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown> => {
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
        if (arg !== earlierHash && arg !== currentHash) return null;
        const earlier = arg === earlierHash;
        const direct = earlier ? state.directEarlier : state.directCurrent;
        const buy = dmxBuy({...config, priceWei: earlier ? state.earlierPrice : state.currentPrice}, earlier ? olderQuantity : 2);
        const cancelled = earlier && state.cancelled;
        return { hash: arg, from: direct ? buyer : addr(earlier ? 4 : 5), to: direct && !cancelled ? controller : buyer,
          nonce: earlier ? '0x3' : '0x4', input: direct ? (cancelled ? '0x' : buy.data) : '0x0123', value: direct && !cancelled ? buy.value : '0x0' };
      }
      case 'eth_getTransactionReceipt': {
        state.lookedUp.push(String(arg));
        if (arg === currentHash && state.pendingCurrent) return null;
        if (arg !== earlierHash && arg !== currentHash) return null;
        const earlier = arg === earlierHash;
        return { transactionHash: arg, blockNumber: earlier ? '0x28' : '0x29', blockHash: hash(earlier ? 40 : 41),
          status: earlier && state.reverted ? '0x0' : '0x1',
          logs: earlier && state.reverted ? [] : (earlier ? state.earlierGroups : state.currentGroups).flat() };
      }
      case 'eth_getBlockByNumber': return arg === 'latest' ? { number: '0x1e', hash: hash(30) } : arg === 'finalized' ? { number: '0x' + state.final.toString(16) } :
        { hash: hash(arg === '0x28' && !state.canonical ? 999 : Number(BigInt(String(arg)))), number: arg };
      default: throw new Error(method);
    }
  } };
  const options = {scope, config: sale, wallet: () => ({ address: buyer, provider }), check() {}};
  await assert.rejects(submitDmxPurchase({...options, quantity: 2}), /Check your wallet/);
  const recover = (action: DmxRecoveryAction | string) => {
    const request = dmxRecoveryRequest(scope, buyer);
    if (typeof action !== 'string' && action.kind === 'earlier') {
      assert.equal(request.earlier.find(row => row.hash === action.original)?.quantity, olderQuantity);
    }
    return recoverDmxPurchase({...options, intent: request.intent, action: recoveryAction(action),
      confirmation: action === unsent ? unsent : undefined});
  };
  return { state, recover, provider, sale };
}

test('a wallet disconnect during the earlier-payment lookup leaves the selection unchanged', async () => {
  const { provider, state } = await fixture(1);
  const before = active();
  const lookup = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const listeners = new Map<string, EthereumProviderListener>();
  const connected: EIP1193Provider = {
    on: (event, fn) => listeners.set(event, fn),
    removeListener: (event, fn) => {
      assert.equal(listeners.get(event), fn);
      listeners.delete(event);
    },
    request: async args => {
      if (args.method === 'eth_getTransactionReceipt') {
        lookup.resolve();
        await resume.promise;
      }
      return provider.request(args);
    },
  };
  const selecting = recoverDmxPurchase({ scope, config, wallet: () => ({ address: buyer, provider: connected }),
    check() {}, intent: dmxRecoveryRequest(scope, buyer).intent, action: earlierPayment(earlierHash) });
  await lookup.promise;
  listeners.get('disconnect')?.();
  resume.resolve();
  await assert.rejects(selecting, /wallet changed/);
  assert.deepEqual(active(), before);
  assert.equal(listeners.size, 0);
  assert.equal(state.sends, 1);
});

test('overlapping quantities in a relayer batch keep the guard until two independently selected payments are finalized', async () => {
  const { state, recover } = await fixture(1);
  const requestId = active().id;
  await assert.rejects(recover(currentHash), /earlier purchase.*unresolved/i);
  assert.equal(active().id, requestId);
  state.final = 39;
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  assert.deepEqual(active().earlierPayments, { [originalHash]: earlierHash });
  assert.equal(active().id, requestId);
  assert.equal(dmxPurchases(scope).length, 1);
  await assert.rejects(recover(currentHash), /finalized outcomes/i);
  state.final = 60;
  state.canonical = false;
  await assert.rejects(recover(currentHash), /confirmed|earlier/i);
  assert.equal(active().id, requestId);
  state.canonical = true;
  assert.equal(await recover(currentHash), 'tracking');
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

test('two distinct verified events in one finalized payment close both orders and survive reload', async () => {
  const { state, recover } = await fixture(1);
  assert.equal(await recover(earlierPayment(currentHash)), 'earlier-recorded');
  assert.equal(active().earlierPayments[originalHash], currentHash + '#1');
  assert.equal(await recover(currentHash), 'tracking');
  assert.equal(active(), null);
  assert.deepEqual(readDmxPurchase(scope, currentHash + '#1')?.cardIds, [10]);
  assert.deepEqual(readDmxPurchase(scope, currentHash + '#2')?.cardIds, [11, 12]);
  assert.deepEqual(dmxPurchases(scope).filter(p => p.hash === currentHash).map(dmxPurchaseKey).sort(), [currentHash+'#1', currentHash+'#2']);
  assert.equal(state.sends, 1);
});

for (const equalQuantity of [false, true]) {
  test('two wallet sends that return the same hash recover ' + (equalQuantity ? 'explicit equal-sized events' : 'unique quantities'), async () => {
    const {state, provider, recover} = await fixture(equalQuantity ? 2 : 1);
    assert.equal(await recover(unsent), 'cleared');
    saveDmxPurchase(scope, originalHash, null);
    state.currentGroups = equalQuantity ? [group([9, 10]), group([11, 12])] : [group([10]), group([11, 12])];
    const rpc = provider.request;
    let sends = 0;
    provider.request = async args => args.method === 'eth_sendTransaction' ? (++sends, currentHash) : rpc(args);
    const options = {scope, config, wallet: () => ({address: buyer, provider}), check() {}};
    const submit = (quantity: number) => submitDmxPurchase({...options, quantity});
    assert.equal(await submit(equalQuantity ? 2 : 1), true);
    assert.equal(active(), null);
    await assert.rejects(submit(2), /shared transaction hash/);
    assert.equal(dmxPurchases(scope).length, 1);
    assert.ok(active());
    if (equalQuantity) {
      await assert.rejects(recover(currentHash), /purchase number/);
      state.final = 40;
      await assert.rejects(recover(earlierPayment(currentHash + '#1', currentHash)), /finalize/);
      state.final = 60;
      assert.equal(await recover(earlierPayment(currentHash + '#1', currentHash)), 'earlier-recorded');
      await assert.rejects(recover(currentHash + '#1'), /reserved|different purchase event/);
    }
    assert.equal(await recover(equalQuantity ? currentHash + '#2' : currentHash), 'tracking');
    assert.equal(active(), null);
    assert.equal(sends, 2);
    assert.deepEqual(dmxPurchases(scope).map(dmxPurchaseKey).sort(), [currentHash, currentHash+'#2']);
    assert.deepEqual(readDmxPurchase(scope, currentHash)?.cardIds, equalQuantity ? [9, 10] : []);
    assert.deepEqual(readDmxPurchase(scope, currentHash+'#2')?.cardIds, [11, 12]);
    await assert.rejects(submit(2), /shared transaction/);
    await assert.rejects(recover(currentHash + '#2'), /already belongs|reserved|earlier/i);
  });
}

test('a changed canonical inclusion requires reselecting a saved earlier event', async () => {
  const {state, provider, recover} = await fixture(1);
  await recover(earlierPayment(currentHash));
  const rpc = provider.request;
  provider.request = async args => {
    const result = await rpc(args);
    const arg = Array.isArray(args.params) ? args.params[0] : null;
    if (args.method === 'eth_getTransactionReceipt' && arg === currentHash) return {...result as object, blockHash: hash(888)};
    if (args.method === 'eth_getBlockByNumber' && arg === '0x29') return {...result as object, hash: hash(888)};
    return result;
  };
  await assert.rejects(recover(currentHash), /moved to another block/);
  assert.ok(active());
  await recover(earlierPayment(currentHash));
  assert.equal(await recover(currentHash), 'tracking');
  assert.equal(readDmxPurchase(scope, currentHash + '#2')?.blockHash, hash(888));
  assert.equal(state.sends, 1);
});

test('a confirmed exact direct revert can resolve the older order; an unrelated cancellation cannot', async () => {
  const { state, recover } = await fixture(2);
  state.directEarlier = true;
  state.reverted = true;
  state.cancelled = true;
  await assert.rejects(recover(earlierPayment(earlierHash)), /confirmed|exact card/i);
  assert.ok(active());
  state.cancelled = false;
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  assert.equal(await recover(currentHash), 'tracking');
  const paid = dmxPurchases(scope).find(p => p.hash === earlierHash)!;
  assert.equal(paid.failed, true);
  assert.equal(paid.settled, true);
  assert.equal(paid.manualPaymentFor, originalHash);
  assert.equal(state.sends, 1);
});

test('a buyer can close an unsent current request without discarding the separately reviewed older payment', async () => {
  const { state, recover } = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  assert.equal(await recover(unsent), 'cleared');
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
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  assert.ok(active());
  assert.equal(await recover(currentHash), 'tracking');
  const records = dmxPurchases(scope);
  assert.equal(records.find(p => p.hash === earlierHash)?.nonce, '0x3');
  assert.equal(records.find(p => p.hash === currentHash)?.nonce, '0x4');
  assert.equal(records.find(p => p.hash === originalHash)?.replacementHash, undefined);
  assert.equal(state.sends, 1);
});

test('a confirmed batch with no group of the unresolved earlier quantity can recover normally', async () => {
  const { state, recover } = await fixture(3);
  assert.equal(await recover(currentHash), 'tracking');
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
    assert.equal(await recover(currentHash), 'tracking');
    assert.equal(active(), null);
    assert.deepEqual([...new Set(state.lookedUp)], [currentHash]);
    assert.equal(dmxPurchases(scope).find(p => p.hash === currentHash)?.settled, false);
    assert.equal(state.sends, 1);
  });
}

test('Clearing an unsent request retains the current intent until the selected payment is finalized or the buyer removes it', async () => {
  const { state, recover } = await fixture(1);
  const id = active().id;
  state.final = 39;
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  await assert.rejects(recover(unsent), /not finalized.*remove/i);
  assert.equal(active().id, id);
  assert.equal(dmxPurchases(scope).find(p => p.hash === earlierHash), undefined);
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, { ...original, nonce: '0x7', sender: buyer });
  state.canonical = false;
  await assert.rejects(recover(unsent), /correct or remove/);
  assert.deepEqual(active().earlierPayments, { [originalHash]: earlierHash });
  const lookups = state.lookedUp.length;
  assert.equal(await recover({kind: 'remove', original: originalHash}), 'earlier-removed');
  assert.equal(state.lookedUp.length, lookups);
  assert.equal(active().id, id);
  assert.deepEqual(active().earlierPayments, {});
  assert.equal(await recover(unsent), 'cleared');
  assert.equal(active(), null);
  assert.equal(dmxPurchases(scope)[0].nonce, '0x7');
  assert.equal(state.sends, 1);
});

test('a known sender nonce does not prevent correcting an orphaned provisional selection', async () => {
  const { state, recover } = await fixture(1);
  const id = active().id;
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, { ...original, nonce: '0x7', sender: buyer });
  state.canonical = false;
  assert.equal(await recover(earlierPayment(currentHash)), 'earlier-recorded');
  assert.equal(active().id, id);
  assert.deepEqual(active().earlierPayments, { [originalHash]: currentHash + '#1' });
  await assert.rejects(recover(currentHash), /selected payment differs.*earlier wallet transaction/i);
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
  assert.equal(await recover(earlierPayment(currentHash)), 'earlier-recorded');
  assert.deepEqual(active().earlierPayments, { [originalHash]: currentHash + '#1' });
  assert.equal(dmxPurchases(scope).find(row => row.hash === earlierHash), undefined);
  state.canonical = true;
  saveDmxPurchase(scope, earlierHash, { ...provisional, settled: true, sender: buyer, replacementHash: hash(105) });
  await assert.rejects(recover(earlierPayment(currentHash)), /finalized payment is already assigned/);
  assert.equal(await recover({kind: 'remove', original: originalHash}), 'earlier-removed');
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
  assert.equal(await recover({kind: 'remove', original: originalHash}), 'earlier-removed');
  assert.equal(state.lookedUp.length, lookups);
  assert.deepEqual(dmxPurchases(scope), [original]);
  assert.ok(active());
  assert.equal(await recover(unsent), 'cleared');
  assert.equal(state.sends, 1);
});

test('Clearing an unsent request validates every selection before writing any finalized manual assignment', async () => {
  const { state, recover } = await fixture(1);
  const otherOriginal = hash(104);
  saveDmxPurchase(scope, otherOriginal, { hash: otherOriginal, quantity: 2, submittedAt: 1001, submissionBlock: 21,
    requestId: 'another-older-order', cardIds: [], settled: false });
  const guarded = { ...active(), earlierPayments: { [originalHash]: earlierHash, [otherOriginal]: currentHash } };
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(guarded));
  state.final = 40;
  await assert.rejects(recover(unsent), /not finalized/);
  assert.equal(dmxPurchases(scope).filter(row => row.manualPaymentFor).length, 0);
  assert.deepEqual(active(), guarded);
  state.final = 60;
  assert.equal(await recover(unsent), 'cleared');
  assert.equal(active(), null);
  assert.equal(dmxPurchases(scope).filter(row => row.manualPaymentFor && row.settled).length, 2);
  assert.equal(state.sends, 1);
});

for (const answer of [unsent, currentHash]) {
  test('a finalized conflicting assignment appearing during recovery preserves the guard and both journals: ' + (answer === unsent ? 'unsent' : 'payment'), async () => {
    const { recover, provider, state } = await fixture(1);
    assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
    const guarded = active();
    const conflict = { hash: hash(300), quantity: 1, submittedAt: 1000, manualPaymentFor: originalHash, nonce: '0x7', sender: buyer,
      blockNumber: 39, blockHash: hash(39), cardIds: [88], settled: true };
    const rpc = provider.request;
    let inserted = false;
    provider.request = async args => {
      const result = await rpc(args);
      if (!inserted && args.method === 'eth_getBlockByNumber' && Array.isArray(args.params) && args.params[0] === '0x28') {
        inserted = true;
        saveDmxPurchase(scope, conflict.hash, conflict);
      }
      return result;
    };
    await assert.rejects(recover(answer), /finalized payment.*earlier.*remove/i);
    assert.equal(inserted, true);
    assert.deepEqual(active(), guarded);
    assert.deepEqual(dmxPurchases(scope).find(p => p.hash === conflict.hash), conflict);
    assert.equal(dmxPurchases(scope).length, 2);
    assert.equal(state.sends, 1);
  });
}

test('an explicit finalized earlier choice is recorded after its original sender nonce becomes known', async () => {
  const { recover, state } = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, { ...original, sender: addr(4), nonce: '0x3' });
  assert.equal(await recover(currentHash), 'tracking');
  const payments = dmxPurchases(scope);
  assert.equal(payments.filter(row => row.manualPaymentFor === originalHash).length, 1);
  assert.equal(payments.find(row => row.manualPaymentFor === originalHash)?.hash, earlierHash);
  assert.deepEqual(payments.find(row => row.hash === earlierHash)?.cardIds, [9]);
  assert.equal(active(), null);
  assert.equal(state.sends, 1);
});

test('a different finalized original transaction cannot be overwritten by a saved earlier choice', async () => {
  const { recover, state } = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const [original] = dmxPurchases(scope);
  const final = { ...original, sender: buyer, nonce: '0x6', settled: true, cardIds: [91], blockNumber: 42, blockHash: hash(42) };
  saveDmxPurchase(scope, originalHash, final);
  const guarded = active();
  await assert.rejects(recover(currentHash), /finalized payment.*earlier.*remove/i);
  assert.deepEqual(active(), guarded);
  assert.deepEqual(dmxPurchases(scope), [final]);
  assert.equal(state.sends, 1);
});

test('missing original journal triggers an explicit removal path before a newer paid receipt is linked', async () => {
  const { recover, state } = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  saveDmxPurchase(scope, originalHash, null);
  const guarded = active();
  await assert.rejects(recover(currentHash), /earlier order is missing.*earlier.*remove/i);
  assert.deepEqual(active(), guarded);
  assert.equal(dmxPurchases(scope).length, 0);
  assert.equal(state.sends, 1);
});


test('a newly learned original nonce cannot claim the current candidate after earlier outcomes have been staged', async () => {
  const { recover, provider, state } = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const guarded = active();
  const rpc = provider.request;
  let inserted = false;
  provider.request = async args => {
    const result = await rpc(args);
    if (!inserted && args.method === 'eth_getBlockByNumber' && Array.isArray(args.params) && args.params[0] === '0x28') {
      inserted = true;
      const [original] = dmxPurchases(scope);
      saveDmxPurchase(scope, originalHash, { ...original, nonce: '0x4', sender: addr(5), envelopeHash: dmxEnvelopeHash(buyer, '0x0123', '0x0') });
    }
    return result;
  };
  await assert.rejects(recover(currentHash), /already belongs/);
  assert.equal(inserted, true);
  assert.deepEqual(active(), guarded);
  assert.equal(dmxPurchases(scope).length, 1);
  assert.equal(state.sends, 1);
});


test('Clearing an unsent request reports a conflicting buyer nonce learned after selection without writing either payment', async () => {
  const { recover, state } = await fixture(1);
  state.directEarlier = true;
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const [original] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, { ...original, sender: buyer, nonce: '0x8' });
  const guarded = active();
  await assert.rejects(recover(unsent), /earlier wallet transaction.*earlier.*remove/i);
  assert.deepEqual(active(), guarded);
  assert.equal(dmxPurchases(scope).length, 1);
  assert.equal(state.sends, 1);
});


for (const answer of [unsent, currentHash]) {
  test('recovery checks the original buyer nonce on-chain before accepting an earlier assignment: ' + (answer === unsent ? 'unsent' : 'payment'), async () => {
    const {provider, recover, state} = await fixture(1);
    state.directEarlier = true;
    assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
    const rpc = provider.request;
    const guarded = active();
    provider.request = async args => {
      if (args.method === 'eth_getTransactionByHash' && Array.isArray(args.params) && args.params[0] === originalHash) {
        const tx = dmxBuy(config, 1);
        return {hash: originalHash, from: buyer, to: controller, input: tx.data, value: tx.value, nonce: '0x8'};
      }
      return rpc(args);
    };
    await assert.rejects(recover(answer), /selected payment differs.*earlier wallet transaction/i);
    assert.deepEqual(active(), guarded);
    assert.deepEqual(dmxPurchases(scope).map(row => row.hash), [originalHash]);
    assert.equal(state.sends, 1);
  });
}

test('a finalized RPC-visible original blocks a different frozen selection even without a local poller update', async () => {
  const {provider, recover, state} = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const rpc = provider.request;
  provider.request = async args => {
    if (args.method === 'eth_getTransactionReceipt' && Array.isArray(args.params) && args.params[0] === originalHash) {
      return {transactionHash: originalHash, blockNumber: '0x2a', blockHash: hash(42), status: '0x1', logs: group([77])};
    }
    return rpc(args);
  };
  await assert.rejects(recover(unsent), /different finalized payment.*remove/);
  assert.ok(active());
  assert.deepEqual(dmxPurchases(scope).map(row => row.hash), [originalHash]);
  assert.equal(state.sends, 1);
});

test('legacy buyer-nonce journals can promote a verified replacement without the original envelope hash', async () => {
  const {provider, recover, state} = await fixture(1);
  state.directEarlier = true;
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const [prior] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, {...prior, nonce: '0x3'});
  const rpc = provider.request;
  provider.request = async args => {
    if (args.method === 'eth_getTransactionCount' && Array.isArray(args.params)) {
      return Number(BigInt(String(args.params[1]))) >= 40 ? '0x4' : '0x3';
    }
    if (args.method === 'eth_getBlockByNumber' && Array.isArray(args.params) && args.params[1] === true) {
      assert.equal(args.params[0], '0x28');
      const tx = await rpc({method: 'eth_getTransactionByHash', params: [earlierHash]});
      return {number: '0x28', hash: hash(40), transactions: [tx]};
    }
    return rpc(args);
  };
  assert.equal(await recover(currentHash), 'tracking');
  const original = dmxPurchases(scope).find(row => row.hash === originalHash)!;
  assert.equal(original.replacementHash, earlierHash);
  assert.ok(original.replacementEnvelopeHash);
  assert.equal(original.settled, true);
  assert.equal(active(), null);
  assert.equal(state.sends, 1);
});

test('manual binding needs the saved purchase terms even if the hash has matching card transfers', async () => {
  const {recover, state} = await fixture(1);
  saveDmxPurchase(scope, originalHash, null);
  const missing = active();
  delete missing.transaction;
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(missing));
  await assert.rejects(recover(currentHash), /saved DMX purchase terms/);
  assert.deepEqual(active(), missing);
  assert.equal(state.sends, 1);
});


test('a finalized purchase at the captured height can recover only after its original head hash is replaced', async () => {
  const {provider, recover, state} = await fixture(1);
  saveDmxPurchase(scope, originalHash, null);
  assert.equal(active().firstBlockHash, hash(30));
  state.directCurrent = true;
  state.currentGroups = [group([44, 45])];
  const rpc = provider.request;
  let receiptBlock = hash(30);
  let canonicalBlock = hash(30);
  provider.request = async args => {
    const result = await rpc(args);
    if (args.method === 'eth_getTransactionReceipt' && Array.isArray(args.params) && args.params[0] === currentHash) {
      return {...(result as object), blockNumber: '0x1e', blockHash: receiptBlock};
    }
    if (args.method === 'eth_getBlockByNumber' && Array.isArray(args.params) && args.params[0] === '0x1e') {
      return {number: '0x1e', hash: canonicalBlock};
    }
    return result;
  };
  await assert.rejects(recover(currentHash), /does not match/);
  receiptBlock = hash(3000);
  await assert.rejects(recover(currentHash), /does not match/);
  canonicalBlock = receiptBlock;
  state.final = 29;
  await assert.rejects(recover(currentHash), /does not match/);
  state.final = 60;
  assert.equal(await recover(currentHash), 'tracking');
  const [stored] = dmxPurchases(scope);
  assert.equal(stored.submissionBlockHash, hash(30));
  assert.equal(stored.submissionNonceFloor, '0x3');
  assert.equal(stored.hash, currentHash);
  assert.equal(state.sends, 1);
});


for (const outcome of ['delivery', 'revert', 'inconclusive'] as const) {
  test('a newly mined ' + outcome + ' on the original keeps a distinct earlier assignment tentative', async () => {
    const {provider, recover, state} = await fixture(1);
    assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
    state.final = 40;
    const rpc = provider.request;
    provider.request = async args => {
      if (args.method === 'eth_getTransactionReceipt' && Array.isArray(args.params) && args.params[0] === originalHash) {
        return {transactionHash: originalHash, blockNumber: '0x2a', blockHash: hash(42), status: outcome === 'revert' ? '0x0' : '0x1',
          logs: outcome === 'revert' ? [] : group([77])};
      }
      if (outcome === 'inconclusive' && args.method === 'eth_getBlockByNumber' && Array.isArray(args.params) && args.params[0] === '0x2a') {
        return null;
      }
      return rpc(args);
    };
    const guarded = active();
    await assert.rejects(recover(unsent), outcome === 'inconclusive' ? /could not be verified/ : /different mined outcome/);
    assert.deepEqual(active(), guarded);
    assert.deepEqual(dmxPurchases(scope).map(row => row.hash), [originalHash]);
  });
}


for (const answer of [unsent, currentHash]) test('a finalized original with the exact selection needs no original RPC: ' + (answer === unsent ? 'unsent' : 'payment'), async () => {
  const {recover, state, provider} = await fixture(1);
  state.directEarlier = true;
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const [prior] = dmxPurchases(scope);
  saveDmxPurchase(scope, originalHash, {...prior, replacementHash: earlierHash, nonce: '0x3', sender: buyer,
    blockNumber: 40, blockHash: hash(40), cardIds: [9], settled: true});
  const rpc = provider.request;
  provider.request = async args => {
    if (Array.isArray(args.params) && args.params[0] === originalHash) throw new Error('Original lookup unavailable');
    return rpc(args);
  };
  if (answer === unsent) assert.equal(await recover(answer), 'cleared');
  else assert.equal(await recover(answer), 'tracking');
  assert.equal(active(), null);
  const original = dmxPurchases(scope).find(row => row.hash === originalHash)!;
  assert.equal(original.replacementHash, earlierHash);
  assert.deepEqual(original.cardIds, [9]);
});

test('a finalized companion alone cannot excuse an unavailable original transaction lookup', async () => {
  const {recover, provider} = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  saveDmxPurchase(scope, earlierHash, {hash: earlierHash, manualPaymentFor: originalHash, quantity: 1, submittedAt: 1000,
    blockNumber: 40, blockHash: hash(40), cardIds: [9], settled: true});
  const rpc = provider.request;
  provider.request = async args => {
    if (Array.isArray(args.params) && args.params[0] === originalHash) throw new Error('Original lookup unavailable');
    return rpc(args);
  };
  await assert.rejects(recover(unsent), /Original lookup unavailable/);
  assert.ok(active());
});


test('a failed manual payment write can resume with its ownership check already durable', async t => {
  const {recover, state} = await fixture(1);
  assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
  const guarded = active();
  const ownedKey = 'ethereum111k:' + scope + ':owned';
  const paidKey = 'ethereum111k:' + scope + ':purchase:' + earlierHash;
  const storage = Object.getPrototypeOf(window.localStorage) as Storage;
  const put = storage.setItem;
  let refuse = true;
  let checkAtWrite: unknown;
  t.mock.method(storage, 'setItem', function (this: Storage, key: string, value: string) {
    if (key === paidKey && refuse) {
      refuse = false;
      checkAtWrite = JSON.parse(this.getItem(ownedKey) ?? 'null')?.receiptCheck;
      throw new Error('Storage unavailable');
    }
    put.call(this, key, value);
  });
  await assert.rejects(recover(unsent), /could not save the wallet request/i);
  assert.deepEqual(checkAtWrite, {ids: [9], block: 40});
  assert.equal(window.localStorage.getItem(paidKey), null);
  assert.deepEqual(active(), guarded);
  assert.equal(await recover(unsent), 'cleared');
  assert.equal(active(), null);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(ownedKey)!).receiptCheck, checkAtWrite);
  assert.deepEqual(dmxPurchases(scope).filter(p => p.manualPaymentFor === originalHash).map(p => p.hash), [earlierHash]);
  assert.equal(state.sends, 1);
});

for (const interruptedKey of ['second earlier payment', 'current payment'] as const) {
  test('two earlier purchases sharing a transaction resume after an interrupted write of the ' + interruptedKey, async t => {
    const { state, provider } = await fixture(1);
    const otherOriginal = hash(222);
    const first = readDmxPurchase(scope, originalHash)!;
    saveDmxPurchase(scope, otherOriginal, { ...first, hash: otherOriginal, submittedAt: first.submittedAt - 1, requestId: 'second-earlier' });
    state.earlierGroups = [group([71]), group([72])];
    state.currentGroups = [group([81, 82])];
    const guarded = active().id;
    const submit = (action: DmxRecoveryAction | string) => recoverDmxPurchase({
      scope, config, wallet: () => ({ address: buyer, provider }), check() {},
      intent: dmxRecoveryRequest(scope, buyer).intent, action: recoveryAction(action),
    });
    assert.equal(await submit(earlierPayment(earlierHash + '#1', originalHash)), 'earlier-recorded');
    await assert.rejects(submit(earlierPayment(earlierHash + '#1', otherOriginal)));
    assert.equal(await submit(earlierPayment(earlierHash + '#2', otherOriginal)), 'earlier-recorded');
    const targetKey = 'ethereum111k:' + scope + ':purchase:' + (interruptedKey === 'current payment' ? currentHash : earlierHash + '#2');
    const storage = Object.getPrototypeOf(window.localStorage) as Storage;
    const write = storage.setItem;
    let interrupted = false;
    t.mock.method(storage, 'setItem', function (this: Storage, key: string, value: string) {
      if (!interrupted && key === targetKey) {
        interrupted = true;
        throw new Error('Injected write interruption');
      }
      write.call(this, key, value);
    });
    await assert.rejects(submit(currentHash), /could not save the wallet request/i);
    assert.equal(interrupted, true);
    assert.equal(active().id, guarded);
    const one = readDmxPurchase(scope, earlierHash + '#1');
    assert.deepEqual(one?.cardIds, [71]);
    assert.equal(one?.manualPaymentFor, originalHash);
    if (interruptedKey === 'current payment') assert.deepEqual(readDmxPurchase(scope, earlierHash + '#2')?.cardIds, [72]);
    else assert.equal(readDmxPurchase(scope, earlierHash + '#2'), undefined);
    const interruptedGuard = active();
    await assert.rejects(submit(earlierPayment(earlierHash + '#1', otherOriginal)));
    assert.deepEqual(active(), interruptedGuard);
    assert.deepEqual(readDmxPurchase(scope, earlierHash + '#1'), one);
    assert.equal(await submit(currentHash), 'tracking');
    assert.equal(active(), null);
    assert.deepEqual(readDmxPurchase(scope, earlierHash + '#1'), one);
    assert.equal(readDmxPurchase(scope, earlierHash + '#2')?.manualPaymentFor, otherOriginal);
    assert.deepEqual(readDmxPurchase(scope, earlierHash + '#2')?.cardIds, [72]);
    assert.deepEqual(dmxPurchases(scope).filter(row => row.hash === currentHash).map(row => row.requestId), [guarded]);
    assert.deepEqual(dmxPurchases(scope).filter(row => row.hash === earlierHash).map(dmxPurchaseKey).sort(), [earlierHash + '#1', earlierHash + '#2']);
    assert.equal(state.sends, 1);
  });
}

test('a fee-only executor replacement reserves one equal-sized event for its original order and one for the current order', async () => {
  const { state, provider, recover } = await fixture(2);
  const guard = active().id;
  state.currentGroups = [group([51, 52]), group([53, 54])];
  const sender = addr(5), envelopeHash = dmxEnvelopeHash(buyer, '0x0123', '0x0');
  const prior = readDmxPurchase(scope, originalHash)!;
  saveDmxPurchase(scope, originalHash, {...prior, sender, nonce: '0x4', envelopeHash});
  const rpc = provider.request;
  provider.request = async args => {
    const params = Array.isArray(args.params) ? args.params : [];
    if (args.method === 'eth_getTransactionCount' && params[0] === sender) return BigInt(String(params[1])) >= 41n ? '0x5' : '0x4';
    if (args.method === 'eth_getBlockByNumber' && params[1] === true) {
      assert.equal(params[0], '0x29');
      return {number:'0x29', hash:hash(41), transactions:[{hash:currentHash, from:sender, nonce:'0x4', to:buyer, input:'0x0123', value:'0x0'}]};
    }
    return rpc(args);
  };
  assert.equal(await recover(earlierPayment(currentHash + '#1')), 'earlier-recorded');
  await assert.rejects(recover(currentHash + '#1'));
  assert.equal(active().id, guard);
  assert.equal(await recover(currentHash + '#2'), 'tracking');
  assert.equal(active(), null);
  const delivered = dmxPurchases(scope).filter(p => p.settled && p.cardIds.length);
  assert.equal(delivered.length, 2);
  const previous = delivered.find(row => row.requestId === 'older' || row.manualPaymentFor === originalHash);
  assert.deepEqual(previous?.cardIds, [51, 52]);
  assert.equal(previous?.eventOrdinal, 1);
  const current = delivered.find(row => row.requestId === guard);
  assert.deepEqual(current?.cardIds, [53, 54]);
  assert.equal(current?.eventOrdinal, 2);
  assert.equal(state.sends, 1);
});

for (const selected of [1, 2]) {
  test('a legacy finalized assignment without an ordinal accepts only the receipt group matching its frozen IDs (#' + selected + ')', async () => {
    const { state, recover } = await fixture(2);
    const guard = active().id;
    state.earlierGroups = [group([31, 32]), group([33, 34])];
    state.currentGroups = [group([61, 62])];
    assert.equal(await recover(earlierPayment(earlierHash + '#' + selected)), 'earlier-recorded');
    const prior = readDmxPurchase(scope, originalHash)!;
    const legacy = {hash: earlierHash, quantity: 2, manualPaymentFor: originalHash, submittedAt: prior.submittedAt,
      cardIds: [33, 34], settled: true, blockNumber: 40, blockHash: hash(40), sender: addr(4), nonce: '0x3',
      envelopeHash: dmxEnvelopeHash(buyer, '0x0123', '0x0')};
    saveDmxPurchase(scope, earlierHash, legacy);
    if (selected === 1) {
      const before = active();
      await assert.rejects(recover(currentHash));
      assert.deepEqual(active(), before);
      assert.equal(dmxPurchases(scope).some(p => p.requestId === guard), false);
    } else {
      assert.equal(await recover(currentHash), 'tracking');
      assert.equal(active(), null);
      assert.equal(dmxPurchases(scope).filter(p => p.requestId === guard).length, 1);
    }
    assert.deepEqual(dmxPurchases(scope).filter(p => p.manualPaymentFor === originalHash).map(p => p.cardIds), [[33, 34]]);
    assert.equal(state.sends, 1);
  });
}


for (const legacy of [false, true]) {
  test('an earlier direct payment and later wallet request retain independent quotes after repricing (' + (legacy ? 'legacy' : 'new') + ')', async () => {
    const firstPrice = legacy ? DMX_SALE_PRICE_WEI : '1234567890123456';
    const secondPrice = '3333333333333333';
    const {state, recover, sale} = await fixture(1, secondPrice);
    const prior = readDmxPurchase(scope, originalHash)!;
    if (!legacy) saveDmxPurchase(scope, originalHash, {...prior, unitPriceWei: firstPrice});
    const guard = active();
    assert.equal(guard.transaction.value, dmxBuy({...config, priceWei:secondPrice}, 2).value);
    assert.equal(guard.unitPriceWei, secondPrice);
    if (legacy) {
      delete guard.unitPriceWei;
      window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(guard));
    }
    sale.priceWei = '9999999999999999';
    state.directEarlier = state.directCurrent = true;
    state.earlierPrice = firstPrice;
    state.currentPrice = sale.priceWei;
    state.currentGroups = [group([11, 12])];
    await assert.rejects(recover(currentHash), /does not match/);
    assert.equal(active().id, guard.id);
    assert.equal(await recover(earlierPayment(earlierHash)), 'earlier-recorded');
    state.currentPrice = secondPrice;
    sale.saleOpen = false; sale.priceWei = '0';
    assert.equal(await recover(currentHash), 'tracking');
    const rows = dmxPurchases(scope);
    assert.equal(rows.find(row => row.manualPaymentFor === originalHash)?.unitPriceWei, firstPrice);
    assert.equal(rows.find(row => row.requestId === guard.id)?.unitPriceWei, secondPrice);
    assert.equal(state.sends, 1);
  });
}

test('a newly submitted direct purchase journals its exact quote and wallet total', async () => {
  const {recover, provider} = await fixture(1);
  assert.equal(await recover(unsent), 'cleared');
  const quote = {...config, priceWei:'2370000000000001'};
  const rpc = provider.request;
  let paid: unknown;
  provider.request = async args => {
    if (args.method !== 'eth_sendTransaction') return rpc(args);
    paid = (args.params as Array<{value:string}>)[0].value;
    return currentHash;
  };
  assert.equal(await submitDmxPurchase({scope, config:quote, quantity:3, wallet:() => ({address:buyer, provider}), check() {}}), true);
  assert.equal(paid, '0x' + (3n * BigInt(quote.priceWei)).toString(16));
  assert.equal(readDmxPurchase(scope, currentHash)?.unitPriceWei, quote.priceWei);
});


for (const legacy of [true, false]) {
  test('replacement checks use the ' + (legacy ? 'original Sepolia price for a legacy row' : 'recorded price for a newer row'), async () => {
    const unitPriceWei = legacy ? DMX_SALE_PRICE_WEI : '919191919191919';
    const {provider} = await fixture(2);
    const row = readDmxPurchase(scope, originalHash)!;
    const order = {...row, nonce:'0x3', sender:buyer, ...(legacy ? {} : {unitPriceWei})};
    const expected = dmxBuy({...config, priceWei:unitPriceWei}, order.quantity);
    const current = {...config, priceWei:'7777777777777777'};
    let value = expected.value, status = '0x0';
    const rpc = provider.request;
    provider.request = async args => {
      const params = Array.isArray(args.params) ? args.params : [];
      if (args.method === 'eth_getTransactionCount' && params[0] === buyer) return BigInt(String(params[1])) >= 40n ? '0x4' : '0x3';
      if (args.method === 'eth_getBlockByNumber' && params[1] === true) return {
        number:'0x28', hash:hash(40), transactions:[{hash:earlierHash, from:buyer, to:controller, nonce:'0x3', input:expected.data, value}],
      };
      if (args.method === 'eth_getTransactionReceipt' && params[0] === earlierHash) return {
        transactionHash:earlierHash, blockNumber:'0x28', blockHash:hash(40), status, logs:status === '0x1' ? group([61, 62]) : [],
      };
      return rpc(args);
    };
    const old = await dmxPurchaseReceipt(provider, current, buyer, order);
    assert.equal(old?.replacementHash, earlierHash);
    assert.equal(old?.settled, true);
    assert.equal(old?.failed, true);
    value = dmxBuy(current, 2).value;
    status = '0x1';
    const repriced = await dmxPurchaseReceipt(provider, current, buyer, order);
    assert.equal(repriced?.consumedBy, earlierHash);
    assert.equal(repriced?.replacementHash, undefined);
    assert.deepEqual(repriced?.cardIds, []);
  });
}

test('a mismatch between the saved unit price and original wallet value keeps the request protected', async () => {
  const {recover, state, sale} = await fixture(1, '33333333333333');
  const damaged = {...active(), unitPriceWei: '11111111111111'};
  window.localStorage.setItem('ethereum111k:' + scope + ':purchase:wallet-intent', JSON.stringify(damaged));
  sale.priceWei = damaged.unitPriceWei;
  await assert.rejects(recover(currentHash), /saved DMX purchase price/);
  assert.deepEqual(active(), damaged);
  assert.equal(state.sends, 1);
});

test('recovery rejects invalid nonce floors and preserves a valid 16-digit floor across reloads', async () => {
  const {recover, state} = await fixture(1);
  saveDmxPurchase(scope, originalHash, null);
  const key = 'ethereum111k:' + scope + ':purchase:wallet-intent';
  const intent = {...active(), nonceFloor: '0x0000000000000004'};
  for (const nonceFloor of ['0x10000000000000000', '0x00010000000000000000', '0x0000000000000000g', '0x', null, 4]) {
    const damaged = {...intent, nonceFloor};
    window.localStorage.setItem(key, JSON.stringify(damaged));
    assert.throws(() => dmxRecoveryRequest(scope, buyer), /wallet request is unreadable/);
    assert.deepEqual(active(), damaged);
    assert.deepEqual(dmxPurchases(scope), []);
  }

  window.localStorage.setItem(key, JSON.stringify(intent));
  state.directCurrent = state.pendingCurrent = true;
  assert.equal(await recover(currentHash), 'tracking');
  assert.equal(active(), null);
  const [purchase] = dmxPurchases(scope);
  assert.equal(purchase.requestId, intent.id);
  assert.equal(purchase.submissionNonceFloor, intent.nonceFloor);
  assert.equal(state.sends, 1);
});

test('legacy padded nonce floors open recovery without changing storage or weakening the nonce check', async () => {
  const {recover, state} = await fixture(1);
  saveDmxPurchase(scope, originalHash, null);
  const key = 'ethereum111k:' + scope + ':purchase:wallet-intent';
  const legacy = active();
  delete legacy.firstBlockHash;
  state.directCurrent = state.pendingCurrent = true;
  for (const floor of ['0', 'ffffffffffffffff', '5', '4']) {
    const stored = {...legacy, nonceFloor: '0x' + floor.padStart(64, '0')};
    window.localStorage.setItem(key, JSON.stringify(stored));
    assert.equal(dmxRecoveryRequest(scope, buyer).intent.nonceFloor, '0x' + floor);
    if (floor === '5') await assert.rejects(recover(currentHash), /does not match/);
    assert.deepEqual(active(), stored);
  }
  assert.equal(await recover(currentHash), 'tracking');
  assert.equal(active(), null);
  const [purchase] = dmxPurchases(scope);
  assert.equal(purchase.requestId, legacy.id);
  assert.equal(purchase.submissionNonceFloor, '0x4');
  assert.equal(state.sends, 1);
});

test('existing purchases with padded nonce floors remain visible without rewriting the journal', async () => {
  await fixture(1);
  const key = 'ethereum111k:' + scope + ':purchase:' + originalHash;
  const stored = {...readDmxPurchase(scope, originalHash), submissionNonceFloor: '0x00000000000000004'};
  window.localStorage.setItem(key, JSON.stringify(stored));
  assert.equal(dmxPurchases(scope)[0]?.submissionNonceFloor, '0x4');
  assert.equal(window.localStorage.getItem(key), JSON.stringify(stored));
  for (const submissionNonceFloor of ['0x010000000000000000', null, 4]) {
    window.localStorage.setItem(key, JSON.stringify({...stored, submissionNonceFloor}));
    assert.equal(dmxPurchases(scope).length, 0);
  }
});

test('an oversized nonce cannot distinguish an unresolved earlier purchase from the current payment', async () => {
  const {recover, state, provider} = await fixture(2);
  state.directCurrent = state.pendingCurrent = true;
  const intent = active();
  const rpc = provider.request;
  provider.request = async args => {
    if (args.method === 'eth_getTransactionByHash' && Array.isArray(args.params) && args.params[0] === originalHash) {
      return {...dmxBuy(config, 2), chainId: '0xaa36a7', hash: originalHash, from: buyer, nonce: '0x10000000000000000'};
    }
    return rpc(args);
  };
  await assert.rejects(recover(currentHash), /invalid DMX purchase/i);
  assert.deepEqual(active(), intent);
  assert.deepEqual(dmxPurchases(scope).map(row => row.hash), [originalHash]);
});

test('pending and mined lookups cannot overwrite a saved nonce for the same hash', async () => {
  const {provider, state} = await fixture(1);
  const purchase = {...readDmxPurchase(scope, originalHash)!, hash: earlierHash, nonce: '0x2'};
  state.directEarlier = true;
  const rpc = provider.request;
  for (const pending of [true, false]) {
    provider.request = args => pending && args.method === 'eth_getTransactionReceipt' ? Promise.resolve(null) : rpc(args);
    await assert.rejects(dmxPurchaseReceipt(provider, config, buyer, purchase), /invalid DMX purchase/i);
  }
});

test('a malformed pending transaction cannot replace the saved request with an unreadable purchase', async () => {
  const {recover, state, provider} = await fixture(1);
  saveDmxPurchase(scope, originalHash, null);
  state.directCurrent = state.pendingCurrent = true;
  const intent = active();
  const rpc = provider.request;
  provider.request = async args => {
    const result = await rpc(args);
    return args.method === 'eth_getTransactionByHash' ? {...(result as object), nonce: '0x10000000000000000'} : result;
  };
  await assert.rejects(recover(currentHash), /invalid DMX purchase/i);
  assert.deepEqual(active(), intent);
  assert.equal(window.localStorage.getItem('ethereum111k:' + scope + ':purchase:' + currentHash), null);
  assert.equal(state.sends, 1);
});

test('stale recovery cannot clear an updated request or submit a fresh purchase', async () => {
  const {state, provider} = await fixture(1);
  const {intent} = dmxRecoveryRequest(scope, buyer);
  const attempt = () => recoverDmxPurchase({scope, config, wallet: () => ({address: buyer, provider}), check() {}, intent, action: unsent});
  const key = 'ethereum111k:' + scope + ':purchase:wallet-intent';
  for (const changed of [{...intent, walletHash: currentHash}, {...intent, id: 'another'}, null]) {
    if (changed) window.localStorage.setItem(key, JSON.stringify(changed));
    else window.localStorage.removeItem(key);
    await assert.rejects(attempt(), /request changed/);
    assert.deepEqual(active(), changed);
    assert.equal(state.sends, 1);
  }
});

test('recovery resumes an interrupted journal without asking for another payment', async () => {
  const {state, provider} = await fixture(1);
  const saved = active();
  saveDmxPurchase(scope, currentHash, {hash: currentHash, requestId: saved.id, submittedAt: saved.submittedAt, quantity: 2, settled: false, cardIds: []});
  const {intent, tracked} = dmxRecoveryRequest(scope, buyer);
  assert.equal(tracked?.hash, currentHash);
  assert.equal(await recoverDmxPurchase({scope, config, wallet: () => ({address: buyer, provider}), check() {}, intent,
    action: {kind: 'resume'}}), 'tracking');
  assert.equal(active(), null);
  assert.deepEqual(readDmxPurchase(scope, currentHash), tracked);
  assert.equal(state.sends, 1);
});
