import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAbiItem, parseAbi, toEventSelector, toFunctionSelector,
} from 'viem';
import declarations from '../../../onchain/ethereum/fixtures/dmx-interface.json' with { type: 'json' };
import { generateDmxBindings } from '../../../onchain/ethereum/scripts/generate-abi.mjs';
import * as tools from '../../../onchain/ethereum/scripts/dmx.generated.ts';
import { collectionAbi, saleV1Abi, saleV2Abi, saleV3Abi } from '../../../scripts/shared/dmxAbi.ts';
import * as sale from '../../../shared/ethereum/dmxSale.generated.ts';
import * as cards from '../../../shared/ethereum/tarotCards.generated.ts';

const contracts = {
  TarotCards: collectionAbi, DMXSaleController: saleV1Abi, DMXSaleControllerV2: saleV2Abi, DMXSaleControllerV3: saleV3Abi,
  IDMXRenderer: parseAbi(declarations.IDMXRenderer),
};
const wallet = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';
const hash = `0x${'ab'.repeat(32)}` as const;

test('DMX and Tarot bindings reproduce from the checked interfaces without a Foundry build', () => {
  for (const [path, source] of Object.entries(generateDmxBindings(contracts))) {
    assert.equal(readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8'), source, path);
  }
});

test('adding a renderer method cannot silently keep the previous ERC-165 interface ID', () => {
  const IDMXRenderer = parseAbi([...declarations.IDMXRenderer, 'function previewURI(uint256 tokenId) view returns (string)']);
  assert.throws(() => generateDmxBindings({ ...contracts, IDMXRenderer }), /IDMXRenderer interface changed/);
});

test('operator ABIs expose only the methods and events available on each deployed controller', () => {
  const names = (abi: typeof saleV1Abi) => new Set(abi.flatMap(item => 'name' in item ? [item.name] : []));
  const versions = [saleV1Abi, saleV2Abi, saleV3Abi].map(names);
  for (const name of ['PriceUpdated', 'PaidOrderAllocated', 'allocationOperator']) {
    assert.deepEqual(versions.map(version => version.has(name)), [false, true, true], name);
  }
  for (const name of ['buyDiscounted', 'DiscountApplied', 'discountState']) {
    assert.deepEqual(versions.map(version => version.has(name)), [false, false, true], name);
  }
});

test('generation rejects drift in prior controllers, struct field order, fixed arrays and event indexing', () => {
  const without = (abi: typeof collectionAbi, name: string) => abi.filter(item => !('name' in item) || item.name !== name);
  assert.throws(() => generateDmxBindings({ ...contracts, DMXSaleController: without(saleV1Abi, 'buy') }), /buy/);
  assert.throws(() => generateDmxBindings({ ...contracts, DMXSaleControllerV2: without(saleV2Abi, 'allocatedCards') }), /allocatedCards/);
  const tiers = saleV3Abi.map(item => item.type === 'function' && item.name === 'discountState'
    ? { ...item, outputs: item.outputs.map(field => ({ ...field, type: field.type.replace('[8]', '[7]') })) } : item);
  assert.throws(() => generateDmxBindings({ ...contracts, DMXSaleControllerV3: tiers }), /discountState/);
  const change = (from: string, to: string) => parseAbi(declarations.TarotCards.map(row => row.replace(from, to)));
  const swapped = change('uint256 orderId, address wallet, address recipient', 'uint256 orderId, address recipient, address wallet');
  assert.throws(() => generateDmxBindings({ ...contracts, TarotCards: swapped }), /redeem\(/);
  const unindexed = change('uint256 indexed receiptTokenId', 'uint256 receiptTokenId');
  assert.throws(() => generateDmxBindings({ ...contracts, TarotCards: unindexed }), /TarotClaimed/);
});

test('every DMX and Tarot selector and event topic matches viem', () => {
  const abi = [...collectionAbi, ...saleV3Abi];
  for (const [key, binding] of Object.entries({ ...sale, ...cards, ...tools })) {
    if (typeof binding !== 'object' || !('selector' in binding || 'topic' in binding)) continue;
    const entry = key === 'rendererContractURI'
      ? getAbiItem({abi: contracts.IDMXRenderer, name: 'contractURI'}) : getAbiItem({abi, name: key});
    if ('selector' in binding) {
      assert.ok(entry?.type === 'function', key);
      assert.equal(binding.selector, toFunctionSelector(entry), key);
    } else {
      assert.ok(entry?.type === 'event', key);
      assert.equal(binding.topic, toEventSelector(entry), key);
    }
  }
  assert.equal(toFunctionSelector(tools.setRendererSignature), tools.setRenderer.selector);
  assert.equal(tools.rendererInterfaceId, '0xe9582e66');
});

test('named DMX quotes, allocations and V3 proofs produce the same calldata as viem', () => {
  const quote = { deadline: 9000n, recipient, orderId: 7n, fee: 3n, configId: 2n, wallet };
  const args = [[1n, 999999n], [778n], quote, '0xdeadbeef'] as const;
  const data = encodeFunctionData({ abi: collectionAbi, functionName: 'redeem', args });
  assert.equal(cards.redeem.encode(...args), data);
  assert.deepEqual(cards.redeem.decodeInput(data), args);
  assert.equal(cards.claimTo.decodeInput(data), null);
  assert.equal(sale.allocatePaidOrder.encode(hash, 2),
    encodeFunctionData({ abi: saleV2Abi, functionName: 'allocatePaidOrder', args: [hash, 2n] }));
  assert.equal(sale.buyDiscounted.encode(1, 3, 7, [hash]),
    encodeFunctionData({ abi: saleV3Abi, functionName: 'buyDiscounted', args: [1n, 3n, 7n, [hash]] }));
});

test('V3 discount state decodes all eight tier tuples and rejects a truncated response', () => {
  const method = saleV3Abi.find(entry => entry.type === 'function' && entry.name === 'discountState');
  assert.ok(method?.type === 'function');
  const tiers = Array.from({length: 8}, (_, i) => [hash, BigInt(200 - i), 18n, i % 2 === 0, BigInt(i)]);
  const values = [7n, 30n, 3n, 90n, 28n, false, tiers];
  const data = encodeAbiParameters(method.outputs, values);
  assert.deepEqual(sale.discountState.decodeResult(data), values);
  assert.throws(() => sale.discountState.decodeResult(data.slice(0, -64)), /Truncated/);
});

test('redemption evidence separates indexed fields from the ordered arrays of card and receipt IDs', () => {
  const event = collectionAbi.find(entry => entry.type === 'event' && entry.name === 'CardsRedeemed');
  assert.ok(event?.type === 'event');
  assert.deepEqual(cards.CardsRedeemed.encodeTopics(7, wallet, recipient),
    encodeEventTopics({abi: collectionAbi, eventName: event.name, args: {orderId: 7n, wallet, recipient}}));
  const values = [3n, [1n, 2n], [778n], [1000777n, 1000778n], 2n] as const;
  const data = encodeAbiParameters(event.inputs.filter(input => !input.indexed), values);
  assert.equal(cards.CardsRedeemed.encodeData(...values), data);
  assert.deepEqual(cards.CardsRedeemed.decodeData(data), values);
  assert.deepEqual(cards.TarotClaimed.encodeTopics(null, 7, 1000006),
    encodeEventTopics({abi: collectionAbi, eventName: 'TarotClaimed', args: {tokenId: 7n, receiptTokenId: 1000006n}}));
});
