import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseAbi, toEventSelector, toFunctionSelector, toFunctionSignature } from 'viem';
import deployedInterface from '../../../onchain/ethereum/fixtures/nft111k-interface.json' with { type: 'json' };
import { generateBindings } from '../../../onchain/ethereum/scripts/generate-abi.mjs';
import * as tools from '../../../scripts/shared/nft111k.generated.ts';
import * as nft from '../../../shared/ethereum/nft111k.generated.ts';
import { encodeAbi, decodeReturn, encodeCall, decodeEventLogs, ETHEREUM_EVENT_TOPICS } from '../../../shared/ethereum/abi.ts';
import { crateClaimDigest, deliveryDigest, ethereumReceiptIdsHash, ethereumTokenIdsHash, ethereumSignerAddress, personalMessageHash, recoverEthereumAddress, signDigest } from '../../../shared/ethereum/crypto.ts';
import { ethereumCrateFromTokenId, isEthereumCrateTokenId, parseEthereumCrateBatch, ETHEREUM_MAX_UNBOX_QUANTITY,
  physicalCrateArtworkIds, ethereumAssetId, ethereumReceiptTokenId, ethereumMetadataTokenId,
  ethereumItemDisplayIdMaximum, ethereumItemKind, formatEtherAmount, isEthereumDeliveryKind, ETHEREUM_ITEM_KINDS } from '../../../shared/ethereum/protocol.ts';
import { ethereumMetadataBaseUri, resolveEthereum111kConfig } from '../../../shared/ethereum/config.ts';
import { nft111KAbi } from '../../../shared/ethereum/abi.generated.ts';
import { ETHEREUM_FUNCTIONS } from '../../../shared/ethereum/protocol.ts';

const deployed = parseAbi(deployedInterface);

test('client signatures match the deployed interface and the contract retains collection metadata', () => {
  const expected = deployed.filter(entry => entry.type === 'function').map(entry => toFunctionSignature(entry));
  assert.deepEqual(Object.values(ETHEREUM_FUNCTIONS).sort(), expected.sort());
  const signatures = new Set(nft111KAbi.filter(entry => entry.type === 'function').map(entry => toFunctionSignature(entry)));
  assert.ok(signatures.has('baseURI()'));
  assert.ok(signatures.has('setBaseURI(string)'));
  assert.equal(signatures.has('renderer()'), false);
  assert.equal(signatures.has('setRenderer(address)'), false);
});

test('committed bindings reproduce from the ABI without a Foundry build', () => {
  for (const [path, source] of Object.entries(generateBindings(nft111KAbi))) {
    assert.equal(readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8'), source, path);
  }
  const mint = nft111KAbi.find(entry => entry.type === 'function' && entry.name === 'mintCrates')!;
  assert.throws(() => generateBindings(nft111KAbi.filter(entry => entry !== mint)), /mintCrates/);
  assert.throws(() => generateBindings([...nft111KAbi, mint]), /mintCrates/);
});

test('generated selectors and event topics match deployed contracts, including the three-argument transfer overload', () => {
  for (const [name, method] of Object.entries({ ...nft, ...tools })) {
    const entry = deployed.find(item => item.type === 'function' && item.name === name);
    assert.ok(entry?.type === 'function');
    assert.equal(method.selector, toFunctionSelector(entry), name);
  }
  const events = deployed.filter(entry => entry.type === 'event');
  assert.deepEqual(ETHEREUM_EVENT_TOPICS, Object.fromEntries(events.map(event => [event.name, toEventSelector(event)])));
});

test('regenerating bindings rejects selector changes even when the TypeScript argument remains bigint', () => {
  const changed = nft111KAbi.map(entry => entry.type === 'function' && entry.name === 'unboxWarehouse'
    ? { ...entry, inputs: [{ name: 'tokenId', type: 'uint128', internalType: 'uint128' }] } : entry);
  assert.throws(() => generateBindings(changed), /unboxWarehouse/);
});

test('regenerating bindings rejects indexed field changes even when the event topic stays the same', () => {
  const delivery = nft111KAbi.find(entry => entry.type === 'event' && entry.name === 'DeliveryRedeemed')!;
  const changed = { ...delivery, inputs: delivery.inputs.map(input => ({
    ...input, indexed: input.name === 'orderId' || input.name === 'fee',
  })) };
  assert.equal(toEventSelector(changed), toEventSelector(delivery));
  assert.throws(() => generateBindings(nft111KAbi.map(entry => entry === delivery ? changed : entry)), /DeliveryRedeemed/);
});

test('bindings distinguish unrelated calls from invalid data and retain ABI bounds', () => {
  assert.equal(nft.unboxCrate.decodeInput(nft.unboxCrates.encode([111112])), null);
  assert.deepEqual(nft.unboxCrate.decodeInput(nft.unboxCrate.encode(111112).toUpperCase()), [111112n]);
  assert.throws(() => nft.unboxCrate.decodeInput(nft.unboxCrate.selector));
  assert.throws(() => nft.mintCrates.encode(Number.MAX_SAFE_INTEGER + 1));
  assert.throws(() => tools.previewTokenURIs.encode([256], [1]));
  assert.throws(() => nft.usedDeliveryOrders.decodeResult(encodeAbi(['uint256'], [2])));
  assert.throws(() => nft.getTokenInfos.decodeResult('0x'));
});

const WALLET = '0x1111111111111111111111111111111111111111';
const CONTRACT = '0x2222222222222222222222222222222222222222';
const CONFIG_ID = 2;
const CAST_RECEIPTS_HASH = '0x3135a7cb738129654bbf3ba3ce5d9f682fa58813bbda9dfa4e7b1e5bfc8cc71b';
const CAST_DELIVERY_VECTOR = '0x0000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000002a000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000005af3107a400000000000000000000000000000000000000000000000000000000000773594003135a7cb738129654bbf3ba3ce5d9f682fa58813bbda9dfa4e7b1e5bfc8cc71b00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000180000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000001400000000000000000000000000000000000000000000000000000000000000031234560000000000000000000000000000000000000000000000000000000000';
const CAST_NESTED_VECTOR = '0x00000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000015b3000000000000000000000000000000000000000000000000000000000001b207000000000000000000000000000000000000000000000000000000000000000c3131316b2072656365697074000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000056372617465000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000977617265686f7573650000000000000000000000000000000000000000000000';

test('ABI delivery tuple and calldata match independent Foundry cast encoding', () => {
  const types = ['uint256[]', '(uint256,address,uint256,uint256,bytes32,uint256)', 'bytes'];
  const receiptIdsHash = ethereumReceiptIdsHash([1000001, 1000002, 1000020]);
  assert.equal(receiptIdsHash, CAST_RECEIPTS_HASH);
  const args = [[1n, 2n, 20n], [42n, WALLET, 100000000000000n, 2000000000n, receiptIdsHash, BigInt(CONFIG_ID)], '0x123456'];
  assert.equal(encodeAbi(types, args), CAST_DELIVERY_VECTOR);
  assert.deepEqual(decodeReturn(types, CAST_DELIVERY_VECTOR), args);
  assert.equal(encodeCall('mintCrates(uint256)', ['uint256'], [15]), '0x38aa175c' + 'f'.padStart(64, '0'));
});

test('ABI nested dynamic arrays, strings, and fixed arrays match Foundry cast', () => {
  const types = ['string', 'string[]', 'uint24[3]'];
  const args = ['111k receipt', ['crate', 'warehouse'], [1n, 5555n, 111111n]];
  assert.equal(encodeAbi(types, args), CAST_NESTED_VECTOR);
  assert.deepEqual(decodeReturn(types, CAST_NESTED_VECTOR), args);
  const nested = ['(uint256,string)[]'];
  const values = [[[1n, 'one'], [2n, 'two']]];
  assert.deepEqual(decodeReturn(nested, encodeAbi(nested, values)), values);
});

test('batch token-info tuples and ordered crate commitments match Foundry cast', () => {
  const castInfos = '0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000003350000000000000000000000001111111111111111111111111111111111111111000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000000015b30000000000000000000000002222222222222222222222222222222222222222';
  const infos = [[1n, 821n, WALLET], [0n, 0n, `0x${'0'.repeat(40)}`], [5n, 5555n, CONTRACT]];
  assert.equal(encodeAbi(['(uint8,uint256,address)[]'], [infos]), castInfos);
  assert.deepEqual(nft.getTokenInfos.decodeResult(castInfos), [infos]);
  const ids = [111112, 116666, 111113];
  assert.equal(ethereumTokenIdsHash(ids), '0x9b86e2acc7b70d77172ef248460e61b40ff43b920fa8cb4e27fb3640849e7b3c');
  assert.notEqual(ethereumTokenIdsHash([...ids].reverse()), ethereumTokenIdsHash(ids));
  assert.notEqual(ethereumTokenIdsHash(ids.slice(0, -1)), ethereumTokenIdsHash(ids));
  assert.throws(() => decodeReturn(['(uint8,uint256,address)[]'], castInfos.slice(0, -64)));
});

test('ABI rejects unsafe inputs and malformed provider output', () => {
  assert.throws(() => encodeAbi(['uint256'], [Number.MAX_SAFE_INTEGER + 1]));
  assert.throws(() => encodeAbi(['uint8'], [256]));
  assert.throws(() => encodeAbi(['address'], ['not-a-wallet']));
  assert.throws(() => encodeAbi(['bytes32'], ['0x1234']));
  assert.throws(() => decodeReturn(['uint256'], '0x12'));
  assert.throws(() => decodeReturn(['bool'], encodeAbi(['uint256'], [2])));
  assert.throws(() => decodeReturn(['address'], encodeAbi(['uint256'], [1n << 200n])));
  assert.throws(() => decodeReturn(['bytes'], encodeAbi(['uint256'], [0])));
  assert.throws(() => decodeReturn(['bytes'], encodeAbi(['uint256'], [33])));
  assert.throws(() => decodeReturn(['bytes'], encodeAbi(['uint256', 'uint256'], [32, 1000000])));
  assert.throws(() => decodeReturn(['uint256[]'], encodeAbi(['uint256', 'uint256'], [32, 10001])));
  assert.deepEqual(decodeReturn(['int8', 'int256'], encodeAbi(['int8', 'int256'], [-128n, -1n])), [-128n, -1n]);
});

test('delivery signatures bind the exact order, wallet, tokens, artwork identities, amount, domain and expiry', () => {
  const key = '01'.padStart(64, '0');
  const args = { chainId: 31337, contractAddress: CONTRACT, wallet: WALLET, tokenIds: ['1', '2'], orderId: 42,
    fee: '100000000000000', deadline: 2000000000, receiptIdsHash: ethereumReceiptIdsHash([1000001, 1000002]),
    configId: CONFIG_ID };
  const digest = deliveryDigest(args);
  const signature = signDigest(key, digest);
  const signer = ethereumSignerAddress(key);
  assert.equal(signer, '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf');
  assert.equal(recoverEthereumAddress(digest, signature), signer);
  for (const changed of [
    { chainId: 11155111 }, { contractAddress: WALLET }, { wallet: CONTRACT },
    { tokenIds: ['2', '1'] }, { tokenIds: ['1', '2', '3'] }, { orderId: 43 },
    { receiptIdsHash: ethereumReceiptIdsHash([1000021, 1000002]) },
    { receiptIdsHash: ethereumReceiptIdsHash([1000002, 1000001]) },
    { fee: '0' }, { deadline: 2000000001 },
    { configId: 1 }, { configId: 3 },
  ]) assert.notEqual(recoverEthereumAddress(deliveryDigest({ ...args, ...changed }), signature), signer);
  assert.equal(recoverEthereumAddress(digest, signature.slice(0, -2) + 'ff'), null);
});

test('claim authorization is separate from delivery and signing a message is recoverable', () => {
  const key = '02'.padStart(64, '0');
  const claim = { chainId: 31337, contractAddress: CONTRACT, wallet: WALLET, receiptId: '2005555', claimId: '0x' + 'ab'.repeat(32), deadline: 2000000000 };
  const digest = crateClaimDigest(claim);
  const signature = signDigest(key, digest);
  assert.equal(recoverEthereumAddress(digest, signature), ethereumSignerAddress(key));
  assert.notEqual(crateClaimDigest({ ...claim, receiptId: '2000001' }), digest);
  assert.notEqual(crateClaimDigest({ ...claim, wallet: CONTRACT }), digest);
  const personal = personalMessageHash('Sign in to 111k');
  assert.equal(recoverEthereumAddress(personal, signDigest(key, personal)), ethereumSignerAddress(key));
});

test('delivery and claim digests and calldata match Solidity-generated fixtures', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../onchain/ethereum/fixtures/eip712.json', import.meta.url), 'utf8')) as {
    chainId: number; verifyingContract: string; wallet: string; signer: string;
    delivery: { tokenIds: number[]; receiptIds: number[]; receiptIdsHash: string; orderId: string; fee: string; deadline: number; configId: number; digest: string; signature: string; calldata: string };
    claim: { receiptId: string; claimId: string; deadline: number; digest: string; signature: string; calldata: string };
  };
  const domain = { chainId: fixture.chainId, contractAddress: fixture.verifyingContract, wallet: fixture.wallet };
  assert.equal(ethereumReceiptIdsHash(fixture.delivery.receiptIds), fixture.delivery.receiptIdsHash);
  assert.equal(deliveryDigest({ ...domain, ...fixture.delivery }), fixture.delivery.digest);
  assert.equal(crateClaimDigest({ ...domain, ...fixture.claim }), fixture.claim.digest);
  assert.equal(recoverEthereumAddress(fixture.delivery.digest, fixture.delivery.signature), fixture.signer);
  assert.equal(recoverEthereumAddress(fixture.claim.digest, fixture.claim.signature), fixture.signer);
  const { delivery, claim, wallet } = fixture;
  const quote = { wallet, configId: delivery.configId, receiptIdsHash: delivery.receiptIdsHash,
    fee: delivery.fee, deadline: delivery.deadline, orderId: delivery.orderId };
  assert.equal(nft.redeemForDelivery.encode(delivery.tokenIds, quote, delivery.signature), delivery.calldata);
  assert.deepEqual(nft.redeemForDelivery.decodeInput(delivery.calldata), [delivery.tokenIds.map(BigInt), {
    ...quote, orderId: BigInt(quote.orderId), fee: BigInt(quote.fee),
    configId: BigInt(quote.configId), deadline: BigInt(quote.deadline),
  }, delivery.signature]);
  assert.equal(nft.claimCrateReceipt.encode(claim.receiptId, claim.claimId, claim.deadline, claim.signature), claim.calldata);
  assert.deepEqual(nft.claimCrateReceipt.decodeInput(claim.calldata),
    [BigInt(claim.receiptId), claim.claimId, BigInt(claim.deadline), claim.signature]);
});

test('batch calldata and ordered crate hashes match Solidity-generated fixtures', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../onchain/ethereum/fixtures/eip712.json', import.meta.url), 'utf8')) as {
    calls: { unboxCratesUnsorted: string; allocateRelics2: string; claimRelic18: string; unboxRelic18: string; getTokenInfos: string; previewTokenURIs: string };
    batchUnbox: { tokenIds: number[]; artworkCount: number; tokenIdsHash: string };
  };
  assert.equal(nft.unboxCrates.encode(fixture.batchUnbox.tokenIds), fixture.calls.unboxCratesUnsorted);
  assert.equal(encodeCall(ETHEREUM_FUNCTIONS.allocateRelics, ['uint256'], [2]), fixture.calls.allocateRelics2);
  assert.equal(nft.claimRelic.encode(18), fixture.calls.claimRelic18);
  assert.equal(nft.unboxRelic.encode(117189), fixture.calls.unboxRelic18);
  assert.equal(ethereumTokenIdsHash(fixture.batchUnbox.tokenIds), fixture.batchUnbox.tokenIdsHash);
  assert.equal(parseEthereumCrateBatch(fixture.batchUnbox.tokenIds.map(String))?.artworkCount, fixture.batchUnbox.artworkCount);
  assert.equal(fixture.batchUnbox.tokenIds.flatMap(id => physicalCrateArtworkIds(id - 111111)).length, fixture.batchUnbox.artworkCount);
  assert.equal(nft.getTokenInfos.encode([1, 0, 111112]), fixture.calls.getTokenInfos);
  assert.equal(tools.previewTokenURIs.encode([4, 1, 5], [111111, 42, 5555]), fixture.calls.previewTokenURIs);
});

test('crate token IDs are canonical decimal strings and batch counts preserve the ordered selection', () => {
  const first = ethereumMetadataTokenId('crate', 1);
  const last = ethereumMetadataTokenId('crate', ethereumItemDisplayIdMaximum('crate'));
  assert.deepEqual(ethereumCrateFromTokenId(first), { displayId: 1, artworkCount: 20 });
  assert.deepEqual(ethereumCrateFromTokenId(last), { displayId: 5555, artworkCount: 31 });
  assert.deepEqual(parseEthereumCrateBatch([last, first]), { tokenIds: [last, first], artworkCount: 51 });
  const full = Array.from({ length: ETHEREUM_MAX_UNBOX_QUANTITY }, (_, i) => ethereumMetadataTokenId('crate', i + 1));
  assert.equal(parseEthereumCrateBatch(full)?.artworkCount, 300);
  assert.equal(parseEthereumCrateBatch([last, ...full.slice(1)])?.artworkCount, 311);
  for (const id of ['1', '5555', '111111', '116667', '0111112', '111112.0', '111112 ', '0x1b208', 111112, 111112n, null]) {
    assert.equal(isEthereumCrateTokenId(id), false);
    assert.equal(parseEthereumCrateBatch([last, id]), null);
  }
  for (const batch of [first, [], [first, first], [...full, last], new Array(1)]) {
    assert.equal(parseEthereumCrateBatch(batch), null);
  }
});

test('events decode only the configured contract and retain exact uint256 token identities', () => {
  const logs = [{
    address: CONTRACT, topics: [ETHEREUM_EVENT_TOPICS.Transfer, encodeAbi(['address'], [WALLET]), encodeAbi(['address'], [CONTRACT]), encodeAbi(['uint256'], [2005555])], data: '0x',
  }, {
    address: CONTRACT, topics: [ETHEREUM_EVENT_TOPICS.DeliveryRedeemed, encodeAbi(['uint256'], [42]), encodeAbi(['address'], [WALLET])],
    data: encodeAbi(['uint256', 'uint256[]', 'uint256[]', 'uint256'],
      [5, [111112n, 1n], [2000001n, 1000001n], CONFIG_ID]),
  }];
  const events = decodeEventLogs(logs, CONTRACT);
  assert.equal(events.length, 2);
  assert.equal(events[0].name, 'Transfer');
  assert.equal(events[1].name, 'DeliveryRedeemed');
  if (events[1].name === 'DeliveryRedeemed') {
    assert.equal(events[1].orderId, 42);
    assert.equal(events[1].wallet, WALLET);
    assert.equal(events[1].fee, '5');
    assert.deepEqual(events[1].tokenIds, ['111112', '1']);
    assert.deepEqual(events[1].receiptIds, ['2000001', '1000001']);
    assert.equal(events[1].configId, CONFIG_ID);
  }
  assert.equal(decodeEventLogs(logs, WALLET).length, 0);
  assert.equal(decodeEventLogs([{ ...logs[0], removed: true }], CONTRACT).length, 0);
});

test('digital and physical-only receipt identities occupy separate complete ranges', () => {
  assert.equal(ethereumReceiptTokenId('crate', 5555), '2005555');
  assert.equal(ethereumReceiptTokenId('artwork', 111111), '1111111');
  assert.equal(ethereumReceiptTokenId('relic', 1), '3000001');
  assert.equal(ethereumReceiptTokenId('relic', 18), '3000018');
  for (const id of [0, 19]) assert.throws(() => ethereumReceiptTokenId('relic', id));
  assert.throws(() => ethereumReceiptTokenId('artwork', 111112));
  assert.deepEqual(physicalCrateArtworkIds(1), Array.from({ length: 20 }, (_, i) => 111112 + i));
  assert.deepEqual(physicalCrateArtworkIds(5555), Array.from({ length: 31 }, (_, i) => 222192 + i));
  assert.equal(ethereumMetadataTokenId('artwork_receipt', 111112), '1111112');
  assert.equal(ethereumMetadataTokenId('artwork_receipt', 222222), '1222222');
  assert.equal(ethereumMetadataTokenId('warehouse', 505), '117171');
  assert.equal(ethereumItemDisplayIdMaximum('artwork'), 111111);
  assert.equal(ethereumItemDisplayIdMaximum('artwork_receipt'), 222222);
  assert.equal(ethereumItemDisplayIdMaximum('relic_receipt'), 18);
  assert.equal(ethereumMetadataTokenId('relic_receipt', 18), '3000018');
  assert.equal(ethereumItemKind(7), 'relic_receipt');
  assert.equal(ethereumItemKind(8), null);
  assert.deepEqual(ETHEREUM_ITEM_KINDS.filter(isEthereumDeliveryKind), ['artwork', 'crate', 'relic']);
  assert.throws(() => ethereumMetadataTokenId('relic_receipt', 19));
  assert.throws(() => ethereumMetadataTokenId('artwork_receipt', 222223));
  assert.throws(() => ethereumMetadataTokenId('artwork', 111112));
  assert.throws(() => physicalCrateArtworkIds(5556));
  assert.equal(ethereumAssetId(31337, CONTRACT.toUpperCase().replace('0X', '0x'), '0x1'), `eip155:31337:${CONTRACT}:1`);
  assert.equal(formatEtherAmount('1100000000000000'), '0.0011');
  assert.equal(resolveEthereum111kConfig().enabled, false);
  assert.throws(() => resolveEthereum111kConfig({ chainId: 1 }));
});

test('metadata base URIs accept only the published CDN namespaces', () => {
  assert.equal(resolveEthereum111kConfig().metadataBaseUri, 'https://cdn.mons.shop/111k-sepolia/v17/');
  assert.equal(resolveEthereum111kConfig({ chainId: 31337, metadataBaseUri: 'https://cdn.mons.shop/111k/' }).metadataBaseUri,
    'https://cdn.mons.shop/111k/');
  assert.throws(() => resolveEthereum111kConfig({ metadataBaseUri: 'https://cdn.mons.shop/111k/' }));
  assert.equal(ethereumMetadataBaseUri('https://cdn.mons.shop/111k/', 1), 'https://cdn.mons.shop/111k/');
  assert.throws(() => ethereumMetadataBaseUri('https://cdn.mons.shop/111k-sepolia/', 1));
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const metadataBaseUri = `http://${host}:8788/111k-sepolia/`;
    assert.throws(() => resolveEthereum111kConfig({ chainId: 31337, metadataBaseUri }));
    assert.throws(() => resolveEthereum111kConfig({ metadataBaseUri }));
  }
  assert.throws(() => resolveEthereum111kConfig({ chainId: 31337, metadataBaseUri: 'http://localhost:8788/other/' }));
  assert.throws(() => resolveEthereum111kConfig({ chainId: 31337, metadataBaseUri: 'https://localhost:8788/111k-sepolia/' }));
  for (const metadataBaseUri of ['https://cdn.mons.shop.evil.test/111k-sepolia/', 'https://cdn.mons.shop/other/',
    'https://cdn.mons.shop/111k-sepolia', 'https://cdn.mons.shop/111k-sepolia/?version=1',
    'https://user@cdn.mons.shop/111k-sepolia/', 'http://cdn.mons.shop/111k-sepolia/',
    'https://cdn.mons.shop:443/111k-sepolia/', 'https://cdn.mons.shop/../111k-sepolia/']) {
    assert.throws(() => resolveEthereum111kConfig({ metadataBaseUri }), metadataBaseUri);
  }
});
