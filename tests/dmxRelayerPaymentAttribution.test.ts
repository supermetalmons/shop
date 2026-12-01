import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { encodeAbi, ETHEREUM_EVENT_TOPICS } from '../shared/ethereum/abi.ts';
import { DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { dmxEnvelopeHash, dmxOwnsPayment, dmxPurchaseReceipt, dmxPurchases, saveDmxPurchase, type DmxPurchase } from '../src/ethereum/dmxSale.ts';
import { submitDmxPurchase } from '../src/ethereum/dmxSubmission.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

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

function fixture(earlierQuantity: number, exactEnvelope = false) {
  const prior: DmxPurchase = {hash: firstHash, quantity: earlierQuantity, nonce: '0x5', sender: relayer,
    envelopeHash: dmxEnvelopeHash(buyer, '0xaaaa', '0x0'), submittedAt: 1000, submissionBlock: 15, settled: false, cardIds: []};
  const mined = {hash: minedHash, from: relayer, to: buyer, nonce: '0x5', chainId: '0xaa36a7',
    input: exactEnvelope ? '0xaaaa' : '0xbbbb', value: '0x0'};
  const identity = {sender: relayer, nonce: mined.nonce, envelopeHash: dmxEnvelopeHash(mined.to, mined.input, mined.value)};
  const receipt = {transactionHash: minedHash, blockHash, blockNumber: '0x20', status: '0x1', logs: [
    ...ids.map(id => ({address: collection, topics: [ETHEREUM_EVENT_TOPICS.Transfer, word(controller), word(buyer), encodeAbi(['uint256'], [id])], data: '0x'})),
    {address: controller, topics: [purchaseTopic, word(buyer)], data: encodeAbi(['uint256[]'], [ids])},
  ]};
  let sends = 0;
  const provider = {request: async ({method, params}: {method: string; params?: unknown[] | Record<string, unknown>}) => {
    const args = Array.isArray(params) ? params : [];
    switch (method) {
      case 'eth_accounts': return [buyer];
      case 'eth_chainId': return '0xaa36a7';
      case 'eth_blockNumber': return '0x10';
      case 'eth_estimateGas': return '0x30000';
      case 'eth_sendTransaction': ++sends; throw new Error('Wallet disconnected after submission');
      case 'eth_getTransactionByHash': return args[0] === minedHash ? mined : null;
      case 'eth_getTransactionReceipt': return args[0] === minedHash ? receipt : null;
      case 'eth_getTransactionCount': return args[0] === buyer ? '0x0' : BigInt(String(args[1])) < 32n ? '0x5' : '0x6';
      case 'eth_getBlockByNumber': return args[0] === 'finalized' ? {number: '0x28'} :
        {number: args[0], hash: blockHash, ...(args[1] ? {transactions: [mined]} : {})};
      default: throw new Error(method);
    }
  }};
  const submit = (reply: string | null) => submitDmxPurchase({scope, config, quantity: 2, wallet: () => ({address: buyer, provider}),
    check() {}, recover: () => reply});
  return {prior, identity, provider, submit, sends: () => sends};
}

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
    assert.equal(await f.submit(minedHash), false);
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
