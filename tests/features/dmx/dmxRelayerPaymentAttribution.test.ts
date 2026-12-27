import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { createElement } from 'react';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet';
import { encodeAbi, ETHEREUM_EVENT_TOPICS } from '../../../shared/ethereum/abi.ts';
import { DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { dmxBuy, dmxEnvelopeHash, dmxOwnsPayment, dmxPurchaseReceipt, dmxPurchases, saveDmxPurchase, type DmxPurchase } from '../../../src/ethereum/dmxSale.ts';
import { submitDmxPurchase } from '../../../src/ethereum/dmxSubmission.ts';
import { recoverDmxPurchase, dmxRecoveryRequest } from '../../../src/ethereum/dmxPurchaseRecovery.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

const {dom} = setupFrontendDom();
Object.defineProperty(navigator, 'locks', {configurable: true, value: {
  request: (_scope: string, _options: unknown, run: (lock: object) => Promise<unknown>) => run({}),
}});
afterEach(() => window.localStorage.clear());
after(() => dom.window.close());

const address = (id: number) => '0x' + id.toString(16).padStart(40, '0');
const hash = (id: number) => '0x' + id.toString(16).padStart(64, '0');
const collection = address(1), controller = address(2), buyer = address(3), relayer = address(4);
const firstHash = hash(1), minedHash = hash(2), blockHash = hash(32);
const scope = `dmx-sale:11155111:${collection}:${controller}:${buyer}`;
const config: DmxSaleConfig = {chainId: 11155111, collectionAddress: collection, controllerAddress: controller,
  priceWei: DMX_SALE_PRICE_WEI, saleOpen: true, remaining: 499, maxQuantity: 15};
const purchaseTopic = '0x' + bytesToHex(keccak_256(utf8ToBytes('CardsPurchased(address,uint256[])')));
const word = (value: string) => encodeAbi(['address'], [value]);
const ids = [14, 77];

function purchaseLogs(cardIds: number[]) {
  return [
    ...cardIds.map(id => ({address: collection, topics: [ETHEREUM_EVENT_TOPICS.Transfer, word(controller), word(buyer), encodeAbi(['uint256'], [id])], data: '0x'})),
    {address: controller, topics: [purchaseTopic, word(buyer)], data: encodeAbi(['uint256[]'], [cardIds])},
  ];
}

function fixture(earlierQuantity: number, exactEnvelope = false, currentHead = 16) {
  const prior: DmxPurchase = {hash: firstHash, quantity: earlierQuantity, nonce: '0x5', sender: relayer,
    envelopeHash: dmxEnvelopeHash(buyer, '0xaaaa', '0x0'), submittedAt: 1000, submissionBlock: 15, settled: false, cardIds: []};
  const mined = {hash: minedHash, from: relayer, to: buyer, nonce: '0x5', chainId: '0xaa36a7',
    input: exactEnvelope ? '0xaaaa' : '0xbbbb', value: '0x0'};
  const identity = {sender: relayer, nonce: mined.nonce, envelopeHash: dmxEnvelopeHash(mined.to, mined.input, mined.value)};
  const receipt = {transactionHash: minedHash, blockHash, blockNumber: '0x20', status: '0x1', logs: purchaseLogs(ids)};
  const laterBlock = '0x30';
  const direct = dmxBuy(config, 2);
  const laterTransactions = [
    {hash: hash(3), from: buyer, to: controller, nonce: '0x1', chainId: '0xaa36a7', input: direct.data, value: direct.value},
    {...mined, hash: hash(4), nonce: '0x6', input: '0xcc'},
    {...mined, hash: hash(5), from: address(5), input: '0xdd'},
    {hash: hash(6), from: buyer, to: controller, nonce: '0x2', chainId: '0xaa36a7', input: direct.data, value: direct.value},
  ];
  let sends = 0;
  const provider = {request: async ({method, params}: {method: string; params?: unknown[] | Record<string, unknown>}) => {
    const args = Array.isArray(params) ? params : [];
    switch (method) {
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return '0xaa36a7';
      case 'eth_blockNumber': return '0x' + currentHead.toString(16);
      case 'eth_estimateGas': return '0x30000';
      case 'eth_sendTransaction': ++sends; throw new Error('Wallet disconnected after submission');
      case 'eth_getTransactionByHash': return args[0] === minedHash ? mined : laterTransactions.find(tx => tx.hash === args[0]) ?? null;
      case 'eth_getTransactionReceipt': return args[0] === minedHash ? receipt :
        laterTransactions.slice(0, 3).some(tx => tx.hash === args[0]) ? {...receipt, transactionHash: args[0], blockNumber: laterBlock, blockHash: hash(48), logs: purchaseLogs([21, 43])} : null;
      case 'eth_getTransactionCount': return args[0] === buyer ? '0x0' : BigInt(String(args[1])) < 32n ? '0x5' : '0x6';
      case 'eth_getBlockByNumber': return args[0] === 'latest' ? {number: '0x' + currentHead.toString(16), hash: currentHead === 48 ? hash(48) : blockHash} : args[0] === 'finalized' ? {number: '0x39'} :
        {number: args[0], hash: args[0] === laterBlock ? hash(48) : blockHash, ...(args[1] ? {transactions: [mined]} : {})};
      default: throw new Error(method);
    }
  }};
  const options = {scope, config, wallet: () => ({address: buyer, provider}), check() {}};
  const submit = (payment: string | null) => payment === null ? submitDmxPurchase({...options, quantity: 2}) :
    recoverDmxPurchase({...options, intent: dmxRecoveryRequest(scope, buyer).intent, action: {kind: 'payment', hash: payment}});
  return {prior, identity, provider, submit, sends: () => sends};
}

for (const state of ['before observation', 'after finality', 'from a legacy consumed alias']) {
  for (const [kind, id] of [['a buyer-direct payment', 3], ['a different relayer nonce', 4], ['a different relayer', 5], ['a pending buyer-direct payment', 6]] as const) {
    test(`same-quantity recovery accepts ${kind} ${state}`, async () => {
      const f = fixture(2, false, state === 'before observation' ? 16 : 40);
      let earlier = f.prior;
      if (state === 'after finality') earlier = {...earlier, ...await dmxPurchaseReceipt(f.provider, config, buyer, earlier)};
      if (state === 'from a legacy consumed alias') earlier = {...earlier, replacementHash: minedHash, blockHash, blockNumber: 32, settled: true};
      saveDmxPurchase(scope, firstHash, earlier);
      await assert.rejects(f.submit(null), /Check your wallet activity/);
      const paidHash = hash(id);
      assert.equal(await f.submit(paidHash), 'tracking');
      const orders = dmxPurchases(scope);
      assert.ok(orders.find(order => order.hash === paidHash)?.requestId);
      assert.deepEqual(orders.find(order => order.hash === firstHash)?.cardIds, []);
      assert.equal(f.sends(), 1);
    });
  }
}

test('an already mined payment cannot overlap an order recorded after its inclusion block', async () => {
  const f = fixture(2);
  saveDmxPurchase(scope, firstHash, {...f.prior, submissionBlock: 33});
  await assert.rejects(f.submit(null), /Check your wallet activity/);
  assert.equal(await f.submit(minedHash), 'tracking');
  assert.ok(dmxPurchases(scope).find(order => order.hash === minedHash)?.requestId);
  assert.equal(f.sends(), 1);
});

test('a wallet purchase remains distinct from a known relayer even when its earlier nonce is missing', async () => {
  const f = fixture(2);
  saveDmxPurchase(scope, firstHash, {...f.prior, nonce: undefined});
  await assert.rejects(f.submit(null), /Check your wallet activity/);
  assert.equal(await f.submit(hash(3)), 'tracking');
  assert.equal(f.sends(), 1);
});

for (const recovery of ['before observation', 'after observation', 'legacy empty alias']) {
  test('a distinct two-card order can recover the changed relayer transaction ' + recovery, async () => {
    const f = fixture(1);
    const {prior} = f;
    if (recovery === 'after observation') {
      const outcome = await dmxPurchaseReceipt(f.provider, config, buyer, prior);
      assert.equal(outcome?.consumedBy, minedHash);
      assert.equal(outcome?.settled, true);
      assert.deepEqual(outcome?.cardIds, []);
      assert.equal(outcome?.replacementHash, undefined);
      saveDmxPurchase(scope, firstHash, {...prior, ...outcome});
    } else if (recovery === 'legacy empty alias') {
      saveDmxPurchase(scope, firstHash, {...prior, replacementHash: minedHash, blockHash, blockNumber: 32, settled: true});
    } else saveDmxPurchase(scope, firstHash, prior);
    const [saved] = dmxPurchases(scope);
    assert.equal(dmxOwnsPayment(saved, minedHash, buyer, f.identity), false);
    if (recovery !== 'before observation') {
      assert.equal(saved.consumedBy, minedHash);
      assert.equal(saved.replacementHash, undefined);
      assert.equal(saved.settled, true);
    }
    await assert.rejects(f.submit(null), /Check your wallet activity/);
    assert.equal(await f.submit(minedHash), 'tracking');
    const current = dmxPurchases(scope).find(p => p.hash === minedHash);
    assert.ok(current?.requestId);
    assert.deepEqual((await dmxPurchaseReceipt(f.provider, config, buyer, current))?.cardIds, ids);
    assert.equal(f.sends(), 1);
  });
}

test('same-quantity requests remain separate until their payments are independently identified', async () => {
  const f = fixture(2);
  saveDmxPurchase(scope, firstHash, {...f.prior, replacementHash: minedHash, blockHash, blockNumber: 32, cardIds: ids, settled: true});
  const [older] = dmxPurchases(scope);
  assert.deepEqual(older.cardIds, []);
  assert.equal(older.settled, false);
  const outcome = await dmxPurchaseReceipt(f.provider, config, buyer, older);
  assert.deepEqual(outcome?.cardIds, []);
  assert.equal(outcome?.consumedBy, minedHash);
  assert.equal(outcome?.settled, true);
  saveDmxPurchase(scope, firstHash, {...older, ...outcome});
  await assert.rejects(f.submit(null), /Check your wallet activity/);
  await assert.rejects(f.submit(minedHash), /earlier purchase|check previous mint/i);
  assert.equal(f.sends(), 1);
  assert.equal(dmxPurchases(scope).length, 1);
});

test('legacy exact-envelope replacements retain ownership after canonical verification', async () => {
  const f = fixture(2, true);
  saveDmxPurchase(scope, firstHash, {...f.prior, replacementHash: minedHash, blockHash, blockNumber: 32, cardIds: ids, settled: true});
  const [older] = dmxPurchases(scope);
  const outcome = await dmxPurchaseReceipt(f.provider, config, buyer, older);
  assert.equal(outcome?.replacementHash, minedHash);
  assert.equal(outcome?.replacementEnvelopeHash, f.identity.envelopeHash);
  assert.deepEqual(outcome?.cardIds, ids);
  saveDmxPurchase(scope, firstHash, {...older, ...outcome});
  const [restored] = dmxPurchases(scope);
  assert.equal(restored.settled, true);
  assert.equal(dmxOwnsPayment(restored, firstHash, buyer), true);
  assert.equal(dmxOwnsPayment(restored, minedHash, buyer), true);
  assert.equal(dmxOwnsPayment(restored, minedHash, buyer, f.identity), true);
  await assert.rejects(f.submit(null), /Check your wallet activity/);
  await assert.rejects(f.submit(minedHash), /already belongs/);
});


test('the page persists a verified legacy manual payment even when its old storage record was settled', async t => {
  const {render, waitFor} = await import('@testing-library/react');
  const {QueryClient, QueryClientProvider} = await import('@tanstack/react-query');
  const {default: DmxSalePage} = await import('../../helpers/dmxSalePage.tsx');
  const f = fixture(2, true);
  const parent = hash(55);
  saveDmxPurchase(scope, firstHash, {...f.prior, manualPaymentFor: parent, replacementHash: minedHash,
    blockNumber: 32, blockHash, settled: true, cardIds: ids});
  assert.equal(dmxPurchases(scope)[0].settled, false);
  t.mock.method(globalThis, 'fetch', async (input: string) => new URL(input).pathname.endsWith('/config')
    ? Response.json(config) : Response.json({items: ids.map(tokenId => ({tokenId})), nextCursor: null, observedBlock: 40}));
  const wallet: EthereumWallet = {address: buyer, provider: f.provider, ready: true, status: 'connected', providerAvailability: 'available',
    wallets: [], error: null, connect() {}, chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {}};
  const inventory = {inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false, inventoryEmptyStateVisibility: 'visible' as const};
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  const view = render(createElement(QueryClientProvider, {client}, createElement(DmxSalePage, {
    wallet, inventory, header: null, suspended: false, blocked: false, showToast() {},
  })));
  try {
    await waitFor(() => assert.equal(dmxPurchases(scope)[0]?.replacementEnvelopeHash, f.identity.envelopeHash));
    const [stored] = dmxPurchases(scope);
    assert.equal(stored.manualPaymentFor, parent);
    assert.equal(stored.replacementHash, minedHash);
    assert.equal(stored.settled, true);
    assert.deepEqual(stored.cardIds, ids);
  } finally { view.unmount(); client.clear(); }
});
