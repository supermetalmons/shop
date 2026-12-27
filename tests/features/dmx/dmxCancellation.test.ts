import assert from 'node:assert/strict';
import test, {after, afterEach, type TestContext} from 'node:test';
import {DMX_SALE_PRICE_WEI, type DmxSaleConfig} from '../../../shared/ethereum/dmxSale.ts';
import {dmxBuy, dmxControllerScope, dmxPurchases, saveDmxPurchase} from '../../../src/ethereum/dmxSale.ts';
import { submitDmxPurchase } from '../../../src/ethereum/dmxSubmission.ts';
import { recoverDmxPurchase, dmxRecoveryRequest } from '../../../src/ethereum/dmxPurchaseRecovery.ts';
import { hasDmxIntent } from '../../../src/ethereum/dmxPurchaseJournal.ts';
import {installBrowserLocks} from '../../helpers/browserLocks.ts';
import {setupFrontendDom} from '../../helpers/frontendDom.ts';

const {dom} = setupFrontendDom();
afterEach(() => window.localStorage.clear());
after(() => dom.window.close());
const addr = (i: number) => '0x' + i.toString(16).padStart(40, '0');
const hash = (i: number) => '0x' + i.toString(16).padStart(64, '0');
const buyer = addr(1), controller = addr(2), collection = addr(3), cancel = hash(5), original = hash(6);
const config: DmxSaleConfig = {chainId: 11155111, collectionAddress: collection, controllerAddress: controller,
  priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15, saleOpen: true, remaining: 499};
const scope = `dmx-sale:11155111:${collection}:${controller}:${buyer}`;
const intentKey = 'ethereum111k:' + scope + ':purchase:wallet-intent';
async function fixture(t: TestContext, initialPrice = config.priceWei, base = config) {
  const sale = { ...base, priceWei: initialPrice };
  const scope = dmxControllerScope(sale) + ':' + buyer;
  const terms = dmxBuy(sale, 2);
  installBrowserLocks(t);
  const outer = {hash: cancel, from: buyer, to: buyer, nonce:'0xc', input:'0x', value:'0x0', chainId:'0x' + sale.chainId.toString(16)};
  const purchase = {...outer, hash: original, to: controller, input: terms.data, value: terms.value};
  const state = {sends:0, head:50, block:60, finalized:65, exists:true, code:'0x', canonical:true, liveNonce:'0xd', pendingNonce:'0xd',
    pending:false, status:'0x1', originalUnavailable:false, readError:false, beforeCommit:() => {}, confirmations:[] as Array<[string, string | undefined]>};
  const provider = {request: async ({method, params}: {method:string;params?:unknown[] | Record<string, unknown>}) => {
    const args = Array.isArray(params) ? params : [];
    switch (method) {
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return outer.chainId;
      case 'eth_getTransactionCount': return args[1] === 'latest' ? state.liveNonce : args[1] === 'pending' ? state.pendingNonce : '0x3';
      case 'eth_getBlockByNumber': {
        const number = args[0] === 'finalized' ? state.finalized : args[0] === 'latest' ? state.head : Number(BigInt(String(args[0])));
        return {number:'0x' + number.toString(16), hash:hash(number + (number === state.block && !state.canonical ? 1000 : 0))};
      }
      case 'eth_estimateGas': return '0x18000';
      case 'eth_sendTransaction': ++state.sends; throw new Error('Response lost.');
      case 'eth_getTransactionByHash':
        if (args[0] === original && state.readError) throw new Error('Temporary RPC failure');
        if (args[0] === original) return state.originalUnavailable ? null : purchase;
        return args[0] === cancel && state.exists ? outer : null;
      case 'eth_getTransactionReceipt':
        return args[0] === cancel && !state.pending ? {transactionHash:cancel, from:outer.from, to:outer.to, blockNumber:'0x' + state.block.toString(16),
          blockHash:hash(state.block), status:state.status, logs:[], type:'0x2', logsBloom:'0x'+'00'.repeat(256)} : null;
      case 'eth_getCode':
        assert.deepEqual(args, [buyer, '0x' + state.block.toString(16)]); return state.code;
      default: throw new Error(method);
    }
  }};
  const options = {scope, config: sale, wallet: () => ({address: buyer, provider}), check() {}};
  await assert.rejects(submitDmxPurchase({...options, quantity: 2}), /Check your wallet activity/);
  const submit = async (original?: string, confirm = true) => {
    const action = {kind: 'cancelled', hash: cancel, original} as const;
    const request = {...options, intent: dmxRecoveryRequest(scope, buyer).intent, action};
    const confirmation = await recoverDmxPurchase(request);
    assert.ok(typeof confirmation === 'object' && confirmation.kind === 'cancelled');
    state.confirmations.push([confirmation.hash, confirmation.verifiedOriginal]);
    if (!confirm) return confirmation;
    state.beforeCommit();
    return recoverDmxPurchase({...request, confirmation});
  };
  return {state, outer, purchase, submit, sale, scope};
}

test('a verified V3 cancellation distinguishes a dropped discount from a regular buy of the same size', async t => {
  const {state, submit, sale, scope} = await fixture(t, config.priceWei, {...config, chainId: 1, v3: true});
  const discount = {tierId: 0, revision: '1', unitPriceWei: '100', proof: []};
  const earlier = {hash: hash(99), quantity: 2, submittedAt: 1, cardIds: [], settled: false};
  for (const transaction of [undefined, dmxBuy(sale, 2)]) {
    saveDmxPurchase(scope, earlier.hash, {...earlier, transaction});
    await assert.rejects(submit(original), /earlier purchase is still unresolved/i);
  }
  const dropped = {...earlier, discount, transaction: dmxBuy(sale, 2, discount)};
  saveDmxPurchase(scope, earlier.hash, dropped);
  await assert.rejects(submit(), /earlier purchase is still unresolved/i);
  assert.equal(await submit(original), 'cancellation-acknowledged');
  assert.equal(hasDmxIntent(scope), false);
  assert.deepEqual(dmxPurchases(scope), [dropped]);
  assert.equal(state.sends, 1);
});

test('an identified same-nonce cancellation uses the exact saved buy and requires a fresh separate mint', async t => {
  const {state, submit} = await fixture(t);
  assert.equal(await submit(original), 'cancellation-acknowledged');
  assert.deepEqual(state.confirmations, [[cancel, original]]);
  assert.equal(hasDmxIntent(scope), false);
  assert.deepEqual(dmxPurchases(scope), []);
  assert.equal(state.sends, 1);
});

for (const supplied of [false,true]) {
  test('when the original is unavailable cancellation requires explicit acceptance of duplicate-payment risk (hash supplied '+supplied+')', async t => {
    const {state, submit} = await fixture(t);
    const answer = supplied ? original : undefined;
    state.originalUnavailable = true;
    assert.deepEqual(await submit(answer, false), {kind: 'cancelled', hash: cancel, verifiedOriginal: undefined});
    assert.ok(hasDmxIntent(scope)); assert.deepEqual(state.confirmations, [[cancel,undefined]]);
    assert.equal(await submit(answer), 'cancellation-acknowledged');
    assert.equal(hasDmxIntent(scope), false);
    assert.deepEqual(state.confirmations.at(-1), [cancel, undefined]);
    assert.equal(state.sends, 1);
  });
}

for (const reason of ['unrelated sender','unrelated target','nonzero value','calldata','failed receipt','orphan','pending','unfinalized','early','old nonce','contract','original sender','original nonce','original target','original value','original quantity','RPC failure'] as const) {
  test('cancellation refuses '+reason+' without clearing the guard', async t => {
    const {state, outer, purchase, submit} = await fixture(t);
    switch (reason) {
      case 'unrelated sender': outer.from = addr(44); break;
      case 'unrelated target': outer.to = addr(44); break;
      case 'nonzero value': outer.value = '0x1'; break;
      case 'calldata': outer.input = '0x1234'; break;
      case 'failed receipt': state.status = '0x0'; break;
      case 'orphan': state.canonical = false; break;
      case 'pending': state.pending = true; break;
      case 'unfinalized': state.finalized = 59; break;
      case 'early': state.block = 49; break;
      case 'old nonce': outer.nonce = '0x2'; break;
      case 'contract': state.code = '0x1234'; break;
      case 'original sender': purchase.from = addr(44); break;
      case 'original nonce': purchase.nonce = '0xe'; break;
      case 'original target': purchase.to = buyer; break;
      case 'original value': purchase.value = '0x1'; break;
      case 'original quantity': purchase.input = dmxBuy(config,1).data; break;
      case 'RPC failure': state.readError = true; break;
    }
    const guard = window.localStorage.getItem(intentKey);
    await assert.rejects(submit(original));
    assert.equal(window.localStorage.getItem(intentKey), guard);
    assert.deepEqual(dmxPurchases(scope), []); assert.deepEqual(state.confirmations, []); assert.equal(state.sends, 1);
  });
}

test('the original hash cannot already be assigned to an earlier buy or be claimed during acknowledgement', async t => {
  const {state, submit} = await fixture(t);
  const prior = {hash: original, quantity:2, submittedAt:1, cardIds:[], settled:false, requestId:'older'};
  state.beforeCommit = () => saveDmxPurchase(scope, original, prior);
  await assert.rejects(submit(original), /earlier purchase/);
  assert.ok(hasDmxIntent(scope));
  assert.deepEqual(dmxPurchases(scope), [prior]);
  await assert.rejects(submit(original), /earlier purchase/);
  assert.equal(state.confirmations.length, 1);
  assert.equal(state.sends, 1);
});

test('cancellation preserves an unresolved earlier selection and sends nothing', async t => {
  const {state, submit} = await fixture(t);
  const active = JSON.parse(window.localStorage.getItem(intentKey)!);
  active.earlierPayments = {[hash(99)]: original};
  window.localStorage.setItem(intentKey, JSON.stringify(active));
  await assert.rejects(submit(original), /earlier purchase/);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(intentKey)!), active);
  assert.deepEqual(state.confirmations, []);
  assert.equal(state.sends, 1);
});


test('an unrelated outstanding buyer nonce prevents acknowledging an unlinked cancellation', async t => {
  const {state, submit} = await fixture(t);
  state.originalUnavailable = true;
  state.pendingNonce = '0xe';
  const guard = window.localStorage.getItem(intentKey);
  await assert.rejects(submit(), /pending or unverified transactions/);
  assert.equal(window.localStorage.getItem(intentKey), guard);
  assert.deepEqual(state.confirmations, []);
  state.originalUnavailable = false;
  assert.equal(await submit(original), 'cancellation-acknowledged');
  assert.deepEqual(state.confirmations, [[cancel, original]]);
  assert.equal(state.sends, 1);
});

test('verified cancellation preserves distinct finalized earlier payments and never attributes its hash to a purchase', async t => {
  const {state, submit} = await fixture(t);
  const old = hash(110), paid = hash(111);
  saveDmxPurchase(scope, old, {hash:old, quantity:1, submittedAt:100, settled:true, cardIds:[17],
    replacementHash:paid, nonce:'0x2', sender:buyer, blockNumber:14, blockHash:hash(14)});
  const earlier = dmxPurchases(scope);
  assert.equal(await submit(original), 'cancellation-acknowledged');
  assert.deepEqual(dmxPurchases(scope), earlier);
  assert.equal(state.sends, 1);
});


test('a cancellation matches its original quote after the current sale price changes', async t => {
  const {state, sale, purchase, submit} = await fixture(t, '123456789012345');
  const originalValue = purchase.value;
  sale.priceWei = '456789012345678';
  purchase.value = dmxBuy(sale, 2).value;
  await assert.rejects(submit(original), /saved card quantity, price/);
  assert.equal(hasDmxIntent(scope), true);
  assert.equal(state.confirmations.length, 0);
  purchase.value = originalValue;
  sale.priceWei = '0'; sale.saleOpen = false;
  assert.equal(await submit(original), 'cancellation-acknowledged');
  assert.deepEqual(state.confirmations, [[cancel, original]]);
  assert.equal(state.sends, 1);
});
