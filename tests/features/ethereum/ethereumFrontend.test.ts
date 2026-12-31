import { mockMethod } from '../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import relicPublication from '../../../releases/111k-relic-names-2026-11-11/verification.json' with { type: 'json' };
import { resolveEthereum111kConfig } from '../../../shared/ethereum/config.ts';
import { ethereumAssetId } from '../../../shared/ethereum/protocol.ts';
import { encodeAbi, encodeCall, ETHEREUM_EVENT_TOPICS, type EthereumLog } from '../../../shared/ethereum/abi.ts';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ethereumReceiptIdsHash, ethereumTokenIdsHash } from '../../../shared/ethereum/crypto.ts';
import { ethereumApi, EthereumApiError } from '../../../src/ethereum/api.ts';
import { fetchEthereumInventory } from '../../../src/ethereum/inventoryQuery.ts';
import { ethereumInventoryQueryKey, ethereumInventoryScope, ethereumInventoryView, toggleEthereumSelection } from '../../../src/ethereum/state.ts';
import { ethereumChainId, ethereumOperation, ethereumWalletError } from '../../../src/ethereum/wallet.ts';
import { resolveAppRoute } from '../../../src/routes.ts';
import type { EthereumInventoryItem } from '../../../shared/ethereum/api.ts';
import type { EthereumSubmission } from '../../../src/ethereum/state.ts';
import type { EIP1193Provider, EthereumProviderListener } from '../../../src/wallet/injectedEthereumProviders.ts';

const deliveryConfigId = 1;
const owner = '0x1111111111111111111111111111111111111111';
const other = '0x2222222222222222222222222222222222222222';
const contract = '0x3333333333333333333333333333333333333333';
const config = resolveEthereum111kConfig({ contractAddress: contract });
const hash = `0x${'ab'.repeat(32)}`;

test('wallet diagnostics preserve provider messages and identify code-only rejections', () => {
  assert.equal(ethereumWalletError({code: 4200, message: 'Unsupported method eth_getBlockByNumber'}), 'Unsupported method eth_getBlockByNumber');
  assert.equal(ethereumWalletError('Wallet timed out'), 'Wallet timed out');
  assert.match(ethereumWalletError({code: '4001'}), /cancelled/);
  assert.match(ethereumWalletError({code: 4900}), /disconnected/);
  assert.match(ethereumWalletError({code: '-32602'}), /-32602/);
  assert.equal(ethereumWalletError(null), 'The Ethereum request failed. Please try again.');
  const replacement = 'Original transaction already submitted, insufficient funds for replacement';
  assert.equal(ethereumWalletError({ code: -32000, message: replacement }), replacement);
  const unreadable = { get originalError() { throw new Error('Unavailable'); } };
  assert.equal(ethereumWalletError({ code: -32603, message: 'RPC failed', data: unreadable }), 'RPC failed');
  assert.equal(ethereumWalletError({ get data() { throw new Error('Unavailable'); } }), ethereumWalletError(null));
});

const mintOperation: EthereumSubmission = { scope: ethereumInventoryScope(config, owner)!, action: 'mint', submittedAt: 1,
  intent: { to: contract, data: encodeCall('mintCrates(uint256)', ['uint256'], [1]), value: `0x${BigInt(config.cratePriceWei).toString(16)}` } };
const mintLog = { address: contract,
  topics: [`0x${bytesToHex(keccak_256(new TextEncoder().encode('CratesPurchased(address,uint256,uint256,uint256)')))}`, encodeAbi(['address'], [owner])],
  data: encodeAbi(['uint256', 'uint256', 'uint256'], [111112, 1, config.cratePriceWei]) };

test('batch opening confirmation requires one complete ordered summary including the bonus artwork count', async t => {
  const ids = [...Array.from({ length: 14 }, (_, index) => String(111125 - index)), '116666'];
  const operation: EthereumSubmission = { ...mintOperation, action: 'unbox', intent: {
    to: contract, data: encodeCall('unboxCrates(uint256[])', ['uint256[]'], [ids]), value: '0x0',
  } };
  const summary = { address: contract, topics: [
    `0x${bytesToHex(keccak_256(new TextEncoder().encode('CratesUnboxed(address,bytes32,uint256,uint256)')))}`,
    encodeAbi(['address'], [owner]), ethereumTokenIdsHash(ids),
  ], data: encodeAbi(['uint256', 'uint256'], [1, 311]) };
  const individual = { address: contract, topics: [
    `0x${bytesToHex(keccak_256(new TextEncoder().encode('CrateUnboxed(uint256,address,uint256,uint256)')))}`,
    encodeAbi(['uint256'], [ids[0]]), encodeAbi(['address'], [owner]),
  ], data: encodeAbi(['uint256', 'uint256'], [1, 20]) };
  let logs = [individual];
  let confirmations = 1;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations, items: [], burnedTokenIds: ids, logs }));
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined, operation)).status, 'pending');
  confirmations = 3;
  for (const invalid of [
    [individual],
    [{ ...summary, topics: [summary.topics[0], encodeAbi(['address'], [other]), summary.topics[2]] }],
    [{ ...summary, topics: [summary.topics[0], summary.topics[1], ethereumTokenIdsHash([...ids].reverse())] }],
    [{ ...summary, topics: [summary.topics[0], summary.topics[1], ethereumTokenIdsHash(ids.slice(1))] }],
    [{ ...summary, data: encodeAbi(['uint256', 'uint256'], [1, 300]) }],
    [{ ...summary, data: encodeAbi(['uint256', 'uint256'], [0, 311]) }],
    [{ ...summary, data: encodeAbi(['uint256', 'uint256'], [111000, 311]) }],
  ]) {
    logs = invalid;
    await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, operation),
      error => error instanceof EthereumApiError && error.code === 'operation-failed');
  }
  logs = [individual, summary];
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined, operation)).status, 'confirmed');
  logs = [summary, summary];
  await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, operation),
    error => error instanceof EthereumApiError && error.code === 'operation-ambiguous');
});

for (const action of ['mint', 'relic-claim', 'unbox', 'transfer', 'delivery', 'claim'] as const) {
  test(`${action} confirmation waits for finality before reporting a caught inner failure`, async t => {
    let confirmations = 1;
    t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations, items: [], burnedTokenIds: [], logs: [] }));
    const operation = { ...mintOperation, action };
    assert.deepEqual(await ethereumApi.confirm(hash, config, owner, undefined, operation),
      { status: 'pending', confirmations: 1, items: [], burnedTokenIds: [] });
    confirmations = config.confirmationBlocks;
    await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, operation),
      error => error instanceof EthereumApiError && error.code === 'operation-failed');
  });
}

test('mint confirmation checks the event even when minted tokens have already moved', async t => {
  let logs = [mintLog];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations: 3, items: [], burnedTokenIds: [], logs }));
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined, mintOperation)).status, 'confirmed');
  for (const invalidLogs of [
    [{ ...mintLog, topics: [mintLog.topics[0], encodeAbi(['address'], [other])] }],
    [{ ...mintLog, data: encodeAbi(['uint256', 'uint256', 'uint256'], [111112, 2, config.cratePriceWei]) }],
    [{ ...mintLog, data: encodeAbi(['uint256', 'uint256', 'uint256'], [111112, 1, 0]) }],
  ]) {
    logs = invalidLogs;
    await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, mintOperation),
      error => error instanceof EthereumApiError && error.code === 'operation-failed');
  }
});

test('discounted crate confirmation matches the saved discounted payment and quantity', async t => {
  const discounted = { ...mintOperation, intent: { ...mintOperation.intent!,
    data: encodeCall('mintCratesDiscounted(uint256,bytes32[])', ['uint256', 'bytes32[]'], [1, []]), value: '0x3' } };
  let logs = [{ ...mintLog, data: encodeAbi(['uint256', 'uint256', 'uint256'], [111112, 1, 3]) }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations: 3, items: [], burnedTokenIds: [], logs }));
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined, discounted)).status, 'confirmed');
  for (const [quantity, paid] of [[1, BigInt(config.cratePriceWei)], [2, 3]]) {
    logs = [{ ...mintLog, data: encodeAbi(['uint256', 'uint256', 'uint256'], [111112, quantity, paid]) }];
    await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, discounted),
      error => error instanceof EthereumApiError && error.code === 'operation-failed');
  }
});

test('multiple successful matching mints remain ambiguous instead of failing', async t => {
  let confirmations = 1;
  const logs = [111112, 111113].map((firstToken, index) => ({ ...mintLog, logIndex: `0x${index}`,
    data: encodeAbi(['uint256', 'uint256', 'uint256'], [firstToken, 1, config.cratePriceWei]) }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations, items: [], burnedTokenIds: [], logs }));
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined, mintOperation)).status, 'pending');
  confirmations = config.confirmationBlocks;
  await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, mintOperation),
    error => error instanceof EthereumApiError && error.code === 'operation-ambiguous');
});

test('receipt transfers and verified cancellations do not require minted items', async t => {
  const receiptId = '2000001';
  let logs = [{ address: contract, topics: [ETHEREUM_EVENT_TOPICS.Transfer, encodeAbi(['address'], [owner]),
    encodeAbi(['address'], [other]), encodeAbi(['uint256'], [receiptId])], data: '0x' }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations: 3, items: [], burnedTokenIds: [], logs }));
  const operation: EthereumSubmission = { ...mintOperation, action: 'transfer', intent: { to: contract,
    data: encodeCall('safeTransferFrom(address,address,uint256)', ['address', 'address', 'uint256'], [owner, other, receiptId]), value: '0x0' } };
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined, operation)).status, 'confirmed');
  logs = [];
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined,
    { ...operation, action: 'cancel', actionBeforeCancellation: 'transfer' })).status, 'confirmed');
});

test('missing event data or a legacy request keeps confirmation recoverable', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations: 3, items: [], burnedTokenIds: [] }));
  await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, mintOperation),
    error => !(error instanceof EthereumApiError) && /invalid response/.test(String(error)));
  await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, { ...mintOperation, intent: undefined }), /missing its original request/);
});

function providerFixture() {
  let chainId = 1;
  let address = owner;
  const calls: string[] = [];
  const listeners = new Map<string, Set<EthereumProviderListener>>();
  const emit = (event: string, value: unknown) => { for (const listener of listeners.get(event) ?? []) listener(value); };
  const provider: EIP1193Provider = {
    request: async ({ method, params }) => {
      calls.push(method);
      if (method === 'eth_accounts') return [address];
      if (method === 'eth_chainId') return `0x${chainId.toString(16)}`;
      if (method === 'wallet_switchEthereumChain') {
        chainId = Number(BigInt((params as [{ chainId: string }])[0].chainId));
        emit('chainChanged', `0x${chainId.toString(16)}`);
        return null;
      }
      if (method === 'eth_sendTransaction') return hash;
      throw new Error(`Unexpected method ${method}`);
    },
    on(event, listener) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event)!.add(listener); },
    removeListener(event, listener) { listeners.get(event)?.delete(listener); },
  };
  return { provider, calls, listeners, emit,
    setAccount(next: string) { address = next; emit('accountsChanged', [next]); },
    snapshot: () => ({ address, provider }),
  };
}
function item(tokenId: string, kind: EthereumInventoryItem['kind'] = 'artwork'): EthereumInventoryItem {
  return { id: ethereumAssetId(config.chainId, contract, tokenId), tokenId, chainId: config.chainId, contractAddress: contract,
    owner, displayId: Number(tokenId), kind, name: `Artwork #${tokenId}`, image: 'data:image/svg+xml,%3Csvg/%3E' };
}

test('111k routes independently of Solana deployments and preserves its URL', () => {
  const route = resolveAppRoute({ pathname: '/111k_devnet' });
  assert.equal(route.kind, 'ethereum-drop');
  assert.equal(route.ethereum?.dropId, '111k_devnet');
  assert.equal(route.path, '/111k_devnet');
  assert.equal(route.drop, null);
  assert.equal(route.replacementHref, null);
  assert.equal(resolveAppRoute({ pathname: '/' }).ethereum, undefined);
});

test('Ethereum transactions switch network, recheck identity, and use the captured provider', async () => {
  const wallet = providerFixture();
  const operation = ethereumOperation(wallet.snapshot, config);
  assert.deepEqual(await operation.send({ to: contract, data: '0x12345678', value: '0x0', chainId: config.chainId }), { status: 'submitted', hash });
  assert.equal(wallet.calls.filter(method => method === 'eth_sendTransaction').length, 1);
  assert.ok(wallet.calls.indexOf('wallet_switchEthereumChain') < wallet.calls.indexOf('eth_sendTransaction'));
  assert.equal(wallet.calls.filter(method => method === 'eth_accounts').length, 2);
  operation.dispose();
  assert.equal([...wallet.listeners.values()].reduce((sum, set) => sum + set.size, 0), 0);
});

test('wallet cancellation never sends a transaction', async () => {
  const wallet = providerFixture();
  const original = wallet.provider.request;
  wallet.provider.request = async args => {
    if (args.method === 'wallet_switchEthereumChain') throw Object.assign(new Error('Cancelled'), { code: 4001 });
    return original(args);
  };
  const operation = ethereumOperation(wallet.snapshot, config);
  const result = await operation.send({ to: contract, data: '0x', value: '0x0', chainId: config.chainId });
  assert.equal(result.status, 'not-sent');
  assert.match(String(result.error), /Cancelled/);
  assert.ok(!wallet.calls.includes('eth_sendTransaction'));
  operation.dispose();
});

test('Ethereum sends distinguish user cancellation, definitive refusal and uncertain submission', async () => {
  const wallet = providerFixture();
  const original = wallet.provider.request;
  let failure: unknown;
  wallet.provider.request = async args => {
    if (args.method === 'eth_sendTransaction') throw failure;
    return original(args);
  };
  const operation = ethereumOperation(wallet.snapshot, config);
  const tx = { to: contract, data: '0x', value: '0x0', chainId: config.chainId };
  const funds = 'insufficient funds for gas * price + value';
  const diagnostic = `${funds}: balance 0, tx cost 200000, overshot 200000`;
  assert.equal(ethereumWalletError({ code: -32000, message: diagnostic }), ethereumWalletError({ code: -32000, message: funds }));
  for (const [status, errors] of [
    ['cancelled', [{ code: 4001 }, { code: '4001' }]],
    ['rejected', [
      ...[4100, 4200, -32600, -32601, -32602, '-32602'].map(code => ({ code })),
      { code: -32000, message: 'Insufficient funds.' },
      { code: -32003, message: 'insufficient funds for transfer' },
      { code: -32000, message: funds },
      { code: -32000, message: diagnostic },
      { code: '-32003', message: `${funds}: balance 300000, queued cost 150000, tx cost 200000, overshot 50000` },
      { code: -32003, message: 'Intrinsic gas too low' },
      { code: '-32003', message: 'intrinsic gas too low: gas 21000, minimum needed 53000' },
      { code: -32003, message: 'Intrinsic gas too low: have 21000, want 53000.' },
      { code: '-32000', message: ' Exceeds block gas limit. ' },
      { code: '-32003', message: 'invalid sender' },
      { code: -32003, message: 'invalid sender: invalid chain id for signer: have 11155111 want 1' },
      { code: '-32003', message: 'invalid sender: invalid transaction v, r, s values' },
      { code: -32003, message: 'Invalid transaction' },
      { code: '-32000', message: '  Invalid transaction.  ' },
    ]],
    ['unknown', [
      { code: -32000, message: 'nonce too low' }, { code: -32000, message: 'request timed out' },
      { code: -32000, message: 'Invalid transaction hash returned by provider' },
      { code: '-32003', message: 'Invalid transaction receipt' },
      { code: -32003, message: 'Failed to read response: invalid transaction' },
      { code: -32000, message: 'Invalid sender in returned transaction receipt' },
      { code: '-32003', message: 'Original transaction already submitted, insufficient funds for replacement' },
      { code: -32000, message: 'Insufficient funds for gas * price + value on replacement' },
      { code: -32000, message: `${funds}: balance 300000, queued cost 150000, tx bumped 200000, overshot 50000` },
      { code: -32003, message: `${diagnostic} on replacement` },
      { code: -32603, message: diagnostic },
      { code: -32003, message: 'Previous attempt: intrinsic gas too low' },
      { code: -32000, message: 'intrinsic gas too low: gas 21000, minimum needed 53000 on replacement' },
      { code: -32003, message: 'intrinsic gas too low: have 21000, want unknown' },
      { code: -32000, message: 'invalid sender: invalid chain id for signer: have 1 want 11155111 on retry' },
      { code: -32003, message: 'Receipt error: invalid sender: invalid transaction v, r, s values' },
      { code: -32603, message: 'intrinsic gas too low: have 21000, want 53000' },
      { code: '-32000', message: 'Exceeds block gas limit on retry' },
      { code: -32603, data: { originalError: { code: 4001 } } }, { code: [4001] }, { code: '4001.0' },
      new Error('Network disconnected'),
    ]],
  ] as const) {
    for (failure of errors) assert.deepEqual(await operation.send(tx), { status, error: failure });
  }
  operation.dispose();
});

test('the last dispatch check runs after reservation and verifies the account before sending', async () => {
  const wallet = providerFixture();
  const operation = ethereumOperation(wallet.snapshot, config);
  const tx = { to: contract, data: '0x', value: '0x0', chainId: config.chainId };
  let reserved = false;
  const result = await operation.send(tx, {
    async beforeSend() { await Promise.resolve(); reserved = true; },
    beforeDispatch() { assert.ok(reserved); wallet.setAccount(other); },
  });
  assert.equal(result.status, 'not-sent');
  assert.match(String(result.error), /wallet changed/);
  assert.ok(!wallet.calls.includes('eth_sendTransaction'));
  operation.dispose();
});

test('a malformed Ethereum wallet reply stays unresolved', async () => {
  const wallet = providerFixture();
  const operation = ethereumOperation(wallet.snapshot, config);
  const original = wallet.provider.request;
  wallet.provider.request = async args => args.method === 'eth_sendTransaction' ? '0x123' : original(args);
  const result = await operation.send({ to: contract, data: '0x', value: '0x0', chainId: config.chainId });
  assert.equal(result.status, 'unknown');
  assert.match(String(result.error), /transaction hash/);
  operation.dispose();
});

test('account replacement, disconnect and unexpected chain changes cancel captured intent', async () => {
  for (const event of ['accountsChanged', 'chainChanged', 'disconnect']) {
    const wallet = providerFixture();
    const operation = ethereumOperation(wallet.snapshot, config);
    await operation.ensureNetwork();
    if (event === 'accountsChanged') wallet.setAccount(other);
    else wallet.emit(event, event === 'chainChanged' ? '0x1' : undefined);
    assert.throws(operation.assertCurrent, /wallet changed/);
    assert.equal((await operation.send({ to: contract, data: '0x', value: '0x0', chainId: config.chainId })).status, 'not-sent');
    assert.ok(!wallet.calls.includes('eth_sendTransaction'));
    operation.dispose();
  }
});

test('transaction and config validation reject unrelated networks and unsafe local RPC settings', async t => {
  const wallet = providerFixture();
  const operation = ethereumOperation(wallet.snapshot, config);
  const result = await operation.send({ to: contract, data: '0x', value: '0x0', chainId: 1 });
  assert.equal(result.status, 'not-sent');
  assert.match(String(result.error), /network/);
  operation.dispose();
  let response = { ...config, chainId: 1 };
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  await assert.rejects(ethereumApi.config());
  response = { ...config, walletRpcUrl: 'http://untrusted.example' };
  await assert.rejects(ethereumApi.config());
  response = { ...config, chainId: 31337, walletRpcUrl: 'http://untrusted.example' };
  await assert.rejects(ethereumApi.config());
  response = { ...config, walletRpcUrl: 'http://[::1]:8545' };
  await assert.rejects(ethereumApi.config());
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    response = resolveEthereum111kConfig({ chainId: 31337, contractAddress: contract, walletRpcUrl: `http://${host}:8545` });
    assert.equal((await ethereumApi.config()).walletRpcUrl, response.walletRpcUrl);
  }
  response = config;
  assert.equal((await ethereumApi.config()).chainId, 11155111);
  assert.equal(ethereumChainId('0xaa36a7'), 11155111);
  assert.equal(ethereumChainId('11155111'), null);
});

test('Ethereum inventory isolates chain, contract and owner, without changing NFT display numbers', async t => {
  const scope = ethereumInventoryScope(config, owner)!;
  assert.notDeepEqual(ethereumInventoryQueryKey(scope), ethereumInventoryQueryKey(ethereumInventoryScope(config, other)));
  assert.notEqual(scope, ethereumInventoryScope({ ...config, chainId: 31337 }, owner));
  assert.notEqual(scope, ethereumInventoryScope({ ...config, contractAddress: other }, owner));
  const receipt = { ...item('1000841', 'artwork_receipt'), displayId: 841 };
  const view = ethereumInventoryView(receipt);
  assert.equal(view.dudeId, 841);
  assert.equal(view.ethereum.tokenId, '1000841');
  assert.equal(view.id, ethereumAssetId(config.chainId, contract, '1000841'));
  let response = { ...receipt, owner: other };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [response], nextCursor: null, observedBlock: 1 }));
  await assert.rejects(ethereumApi.inventory(config, owner, null));
  response = { ...receipt, chainId: 1 };
  await assert.rejects(ethereumApi.inventory(config, owner, null));
});

test('inventory and confirmation keep exact numeric trait display values without changing unrelated fields', async t => {
  const artwork = { ...item('1'), description: '"value":9007199254740993 [{"attributes":[]}]', attributes: '__traits__' };
  const traits = '[{"value":9007199254740993,"trait_type":"seed","extra":{"value":1.20}},' +
    '{"trait_type":"ratio","value":1.234567890123456789},{"trait_type":"tiny","v\\u0061lue":1e-999},' +
    '{"trait_type":"count","value":27},{"trait_type":"label","value":"0042"}]';
  const json = JSON.stringify({ items: [artwork], nextCursor: null, observedBlock: 1, status: 'confirmed', confirmations: 3, burnedTokenIds: [] })
    .replace('"__traits__"', traits);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(json));
  fetch.mock.mockImplementationOnce(async () => new Response(json.replaceAll('"value":', '"\\u0076alue":')));
  for (const response of [await ethereumApi.inventory(config, owner, null), await ethereumApi.confirm(hash, config, owner)]) {
    const [result] = response.items;
    assert.equal(result.description, artwork.description);
    assert.deepEqual(result.attributes, [{ trait_type: 'seed', value: '9007199254740993', extra: { value: 1.2 } },
      { trait_type: 'ratio', value: '1.234567890123456789' }, { trait_type: 'tiny', value: '1e-999' },
      { trait_type: 'count', value: 27 }, { trait_type: 'label', value: '0042' }]);
    assert.equal(ethereumInventoryView(result).attributes?.[0].value, '9007199254740993');
  }
});

test('Ethereum inventory and confirmations preserve metadata while container previews use dimensioned overrides', async t => {
  const artwork = { ...item('1'), name: 'Updated artwork #1', description: '',
    image: 'https://future-cdn.example/artwork.webp', attributes: [{ trait_type: 'type', value: 'artwork' }] };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    items: [artwork], nextCursor: null, observedBlock: 1, status: 'confirmed', confirmations: 3, burnedTokenIds: [],
  }));
  assert.deepEqual((await ethereumApi.inventory(config, owner, null)).items, [artwork]);
  assert.deepEqual((await ethereumApi.confirm(hash, config, owner)).items, [artwork]);
  assert.deepEqual(ethereumInventoryView(artwork).attributes, artwork.attributes);
  for (const kind of ['artwork', 'artwork_receipt', 'crate_receipt', 'relic', 'relic_receipt'] as const) {
    const view = ethereumInventoryView({ ...artwork, kind });
    assert.equal(view.image, artwork.image);
    assert.equal(view.imageDimensions, undefined);
  }
  for (const container of [
    { kind: 'crate', width: 1448, height: 1086 },
    { kind: 'warehouse', width: 1536, height: 1024 },
  ] as const) {
    const view = ethereumInventoryView({ ...artwork, kind: container.kind });
    assert.equal(view.image, `https://cdn.lil.org/nft/111k/${container.kind}.webp`);
    assert.deepEqual(view.imageDimensions, { width: container.width, height: container.height });
    assert.equal(view.ethereum.image, artwork.image);
  }
  for (const image of ['http://wip.lil.org/artwork.webp', 'https://user@wip.lil.org/artwork.webp', 'javascript:alert(1)']) {
    artwork.image = image;
    await assert.rejects(ethereumApi.inventory(config, owner, null), /invalid response/);
    await assert.rejects(ethereumApi.confirm(hash, config, owner), /invalid response/);
  }
});

test('Ethereum inventory reads all live and rollback IDs in two parallel bounded requests', async t => {
  const liveIds = Array.from({ length: 100 }, (_, index) => String(index + 1));
  const rollbackIds = Array.from({ length: 100 }, (_, index) => String(index + 1001));
  const controller = new AbortController();
  const requests: Array<{ url: URL; signal: AbortSignal; resolve: (response: Response) => void }> = [];
  mockMethod(t, globalThis, 'fetch', (input, init) => new Promise<Response>(resolve => {
    requests.push({ url: new URL(String(input)), signal: init!.signal!, resolve });
  }));
  const response = fetchEthereumInventory(config, owner, controller.signal,
    [...liveIds, ...rollbackIds, liveIds[0], rollbackIds[0]]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(entry => entry.url.searchParams.get('expectedOnly')), [null, 'true']);
  assert.deepEqual(requests.map(entry => entry.url.searchParams.get('expectedTokenIds')?.split(',')), [liveIds, rollbackIds]);
  for (const entry of requests) {
    assert.equal(entry.url.pathname, '/ethereum/111k/inventory');
    assert.equal(entry.url.searchParams.get('owner'), owner);
    assert.equal(entry.url.searchParams.has('cursor'), false);
  }
  const indexed = item('9999');
  requests[1].resolve(Response.json({ items: rollbackIds.map(id => item(id)), nextCursor: null, observedBlock: 20 }));
  requests[0].resolve(Response.json({ items: [indexed, ...liveIds.map(id => item(id))], nextCursor: null, observedBlock: 21 }));
  const result = await response;
  assert.equal(result.items.length, 201);
  assert.deepEqual(new Set(result.items.map(entry => entry.tokenId)), new Set(['9999', ...liveIds, ...rollbackIds]));
  assert.equal(result.nextCursor, null);
  assert.equal(result.observedBlock, 20);
  controller.abort();
  assert.ok(requests.every(entry => entry.signal.aborted));
});

test('a relic opening recovers all 111 crates across the inventory request boundary', async t => {
  const crates = Array.from({ length: 111 }, (_, index) => ({
    ...item(String(111112 + index), 'crate'), displayId: index + 1, name: `Crate #${index + 1}`,
  }));
  const requested: string[][] = [];
  mockMethod(t, globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    const ids = url.searchParams.get('expectedTokenIds')!.split(',');
    requested.push(ids);
    return Response.json({ items: crates.filter(crate => ids.includes(crate.tokenId)), nextCursor: null, observedBlock: 42 });
  });
  const result = await fetchEthereumInventory(config, owner, new AbortController().signal, crates.map(crate => crate.tokenId));
  assert.deepEqual(requested.map(ids => ids.length), [100, 11]);
  assert.deepEqual(requested.flat(), crates.map(crate => crate.tokenId));
  assert.deepEqual(result.items, crates);
  assert.equal(result.observedBlock, 42);
});

test('Ethereum inventory cursor pages use one request without repeating expected IDs', async t => {
  const requests: URL[] = [];
  mockMethod(t, globalThis, 'fetch', async input => {
    requests.push(new URL(String(input)));
    return Response.json({ items: [item('151')], nextCursor: null, observedBlock: 22 });
  });
  const result = await ethereumApi.inventory(config, owner, 'page-two', undefined,
    Array.from({ length: 200 }, (_, index) => String(index + 1)));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].searchParams.get('cursor'), 'page-two');
  assert.equal(requests[0].searchParams.has('expectedTokenIds'), false);
  assert.deepEqual(result.items.map(entry => entry.tokenId), ['151']);
  assert.equal(result.nextCursor, null);
});

test('one thousand expected IDs use one owner page and nine supplemental requests with at most two running', async t => {
  const ids = Array.from({ length: 1000 }, (_, index) => String(index + 1));
  const chunks: string[][] = [];
  let active = 0;
  let maximum = 0;
  mockMethod(t, globalThis, 'fetch', async input => {
    const params = new URL(String(input)).searchParams;
    const chunk = params.get('expectedTokenIds')!.split(',');
    assert.equal(params.get('expectedOnly'), chunks.length ? 'true' : null);
    assert.equal(params.has('cursor'), false);
    chunks.push(chunk);
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setTimeout(resolve, 0));
    active--;
    const items = chunk.map(id => item(id));
    if (!params.has('expectedOnly')) items.unshift(item('9999'));
    return Response.json({ items, nextCursor: null, observedBlock: 20 });
  });
  const result = await fetchEthereumInventory(config, owner, new AbortController().signal, [...ids, ids[0]]);
  assert.equal(maximum, 2);
  assert.equal(chunks.length, 10);
  assert.ok(chunks.every(chunk => chunk.length === 100));
  assert.deepEqual(chunks.flat(), ids);
  assert.equal(result.items.length, 1001);
  assert.equal(result.nextCursor, null);
});

test('aborting expected-ID inventory stops before another chunk starts', async t => {
  const controller = new AbortController();
  let requests = 0;
  mockMethod(t, globalThis, 'fetch', async (_input, init) => {
    requests++;
    return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
  });
  const inventory = fetchEthereumInventory(config, owner, controller.signal,
    Array.from({ length: 311 }, (_, index) => String(index + 1)));
  assert.equal(requests, 2);
  controller.abort();
  await assert.rejects(inventory, /abort/i);
  assert.equal(requests, 2);
});

test('Ethereum inventory validates supplemental ownership and rejects excess IDs without truncation', async t => {
  const ids = Array.from({ length: 200 }, (_, index) => String(index + 1));
  const fetch = mockMethod(t, globalThis, 'fetch', async input => {
    const expected = new URL(String(input)).searchParams.get('expectedTokenIds')!.split(',');
    return Response.json({ items: [{ ...item(expected[0]), owner: expected[0] === '101' ? other : owner }],
      nextCursor: null, observedBlock: 20 });
  });
  await assert.rejects(ethereumApi.inventory(config, owner, null, undefined, ids.slice(0, 101)), /Too many expected/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(fetchEthereumInventory(config, owner, new AbortController().signal, ids), /invalid response/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('Ethereum inventory selects only the latest item and lets it be deselected', () => {
  const rows = [item('1'), item('2'), item('111112', 'crate'), item('111113', 'crate'),
    item('116667', 'warehouse'), item('117172', 'relic'), item('117173', 'relic')];
  let selected = new Set<string>();
  for (const row of rows) {
    selected = toggleEthereumSelection(selected, row);
    assert.deepEqual([...selected], [row.id]);
    assert.deepEqual([...toggleEthereumSelection(selected, row)], []);
  }
});

test('Ethereum receipts remain unselectable and preserve the current selection', () => {
  const selected = new Set([item('117172', 'relic').id]);
  for (const receipt of [item('1000001', 'artwork_receipt'), item('2000001', 'crate_receipt'), item('3000001', 'relic_receipt')]) {
    assert.deepEqual(toggleEthereumSelection(selected, receipt), selected);
    assert.deepEqual([...toggleEthereumSelection(new Set(), receipt)], []);
  }
});

test('delivery authorization bytes must match the selected IDs, wallet, order, signature and exact fee', async () => {
  const { checkedEthereumDelivery } = await import('../../../src/ethereum/prepared.ts');
  const { encodeCall } = await import('../../../shared/ethereum/abi.ts');
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const signature = `0x${'ab'.repeat(65)}`;
  const selected = [item('1'), item('2')];
  const receiptIdsHash = ethereumReceiptIdsHash(['1000001', '1000002']);
  const quote = { orderId: 42, wallet: owner, fee: config.deliveryFeeWei, deadline, receiptIdsHash, configId: deliveryConfigId };
  const prepared = { orderId: 42, quote, expiresAtMs: deadline * 1000, signature,
    transaction: { chainId: config.chainId, to: contract, value: `0x${BigInt(config.deliveryFeeWei).toString(16)}`,
      data: encodeCall('redeemForDelivery(uint256[],(uint256,address,uint256,uint256,bytes32,uint256),bytes)', ['uint256[]', '(uint256,address,uint256,uint256,bytes32,uint256)', 'bytes'], [['1', '2'], [42, owner, config.deliveryFeeWei, deadline, receiptIdsHash, deliveryConfigId], signature]) } };
  assert.equal(checkedEthereumDelivery(prepared, config, owner, selected), prepared.transaction);
  assert.throws(() => checkedEthereumDelivery(prepared, config, owner, [...selected].reverse()), /does not match/);
  assert.throws(() => checkedEthereumDelivery({ ...prepared, quote: { ...quote, wallet: other } }, config, owner, selected), /wallet or fee/);
  assert.throws(() => checkedEthereumDelivery({ ...prepared, signature: `0x${'cd'.repeat(65)}` }, config, owner, selected), /does not match/);
  assert.throws(() => checkedEthereumDelivery({ ...prepared, transaction: { ...prepared.transaction, value: '0x1' } }, config, owner, selected), /does not match/);
  assert.throws(() => checkedEthereumDelivery(prepared, config, owner, [{ ...selected[0], displayId: 3 }, selected[1]]), /selected items/);
  assert.throws(() => checkedEthereumDelivery(prepared, config, owner, [{ ...selected[0], kind: 'crate' }, selected[1]]), /selected items/);
  assert.throws(() => checkedEthereumDelivery({ ...prepared, quote: { ...quote, receiptIdsHash: ethereumReceiptIdsHash(['1000002', '1000001']) } }, config, owner, selected), /selected items/);
  assert.throws(() => checkedEthereumDelivery({ ...prepared, quote: { ...quote, configId: 2 } }, config, owner, selected), /does not match/);
  for (const configId of [0, -1, 33, 1.5, NaN, Infinity]) {
    assert.throws(() => checkedEthereumDelivery({ ...prepared, quote: { ...quote, configId } }, config, owner, selected), /invalid payment configuration/);
  }
  const split = { ...quote, configId: 2 };
  const splitPrepared = { ...prepared, quote: split, transaction: { ...prepared.transaction,
    data: encodeCall('redeemForDelivery(uint256[],(uint256,address,uint256,uint256,bytes32,uint256),bytes)',
      ['uint256[]', '(uint256,address,uint256,uint256,bytes32,uint256)', 'bytes'],
      [['1', '2'], [42, owner, config.deliveryFeeWei, deadline, receiptIdsHash, split.configId], signature]),
  } };
  assert.equal(checkedEthereumDelivery(splitPrepared, config, owner, selected), splitPrepared.transaction);
});

test('only authenticated 401 responses identify the session token to invalidate', async t => {
  const session = { token: 'rejected-token', address: owner, chainId: config.chainId, dropId: config.dropId, expiresAtMs: Date.now() + 60_000 };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'Expired' }, { status: 401 }));
  await assert.rejects(ethereumApi.profile(session), cause => cause instanceof EthereumApiError && cause.rejectedSessionToken === session.token);
  await assert.rejects(ethereumApi.challenge(owner, config), cause => cause instanceof EthereumApiError && cause.rejectedSessionToken === null);
});

test('crate claims reject another receipt, mismatched calldata and expired authorization', async () => {
  const { checkedEthereumClaim } = await import('../../../src/ethereum/prepared.ts');
  const { encodeCall } = await import('../../../shared/ethereum/abi.ts');
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const signature = `0x${'ab'.repeat(65)}`;
  const claimId = `0x${'cd'.repeat(32)}`;
  const prepared = { receiptId: '2000001', claimId, deadline, expiresAtMs: deadline * 1000, signature,
    transaction: { chainId: config.chainId, to: contract, value: '0x0',
      data: encodeCall('claimCrateReceipt(uint256,bytes32,uint256,bytes)', ['uint256', 'bytes32', 'uint256', 'bytes'], ['2000001', claimId, deadline, signature]) } };
  assert.equal(checkedEthereumClaim(prepared, config, '2000001'), prepared.transaction);
  assert.throws(() => checkedEthereumClaim(prepared, config, '2000002'), /does not match/);
  assert.throws(() => checkedEthereumClaim({ ...prepared, transaction: { ...prepared.transaction, data: '0x' } }, config, '2000001'), /does not match/);
  assert.throws(() => checkedEthereumClaim({ ...prepared, expiresAtMs: Date.now() - 1 }, config, '2000001'), /expired/);
});

test('replacement recovery verifies sender, nonce, chain and the exact original intent', async () => {
  const { recoverEthereumTransaction } = await import('../../../src/ethereum/recovery.ts');
  const replacementHash = `0x${'cd'.repeat(32)}`;
  const intent = { to: contract, data: '0x12345678', value: '0x123' };
  const pending = { scope: ethereumInventoryScope(config, owner)!, hash, action: 'mint' as const, submittedAt: Date.now(), nonce: '0x7', intent };
  let candidate = { hash: replacementHash, from: owner, to: contract, input: intent.data, value: intent.value, nonce: '0x7', chainId: '0xaa36a7' };
  const provider: EIP1193Provider = { request: async () => candidate };
  const args = { provider, config, owner, pending, transactionHash: replacementHash, assertCurrent() {} };
  const replacement = await recoverEthereumTransaction(args);
  assert.equal(replacement.hash, replacementHash);
  assert.equal(replacement.action, 'mint');
  candidate = { ...candidate, nonce: '0x8' };
  await assert.rejects(recoverEthereumTransaction(args), /does not replace/);
  candidate = { ...candidate, nonce: '0x7', value: '0x456' };
  await assert.rejects(recoverEthereumTransaction(args), /changes the original/);
  candidate = { ...candidate, value: intent.value, from: other };
  await assert.rejects(recoverEthereumTransaction(args), /wallet or network/);
  candidate = { ...candidate, from: owner, chainId: '0x1' };
  await assert.rejects(recoverEthereumTransaction(args), /wallet or network/);
});

test('replacement recovery can recover the original nonce and recognizes only a matching self-transfer as cancellation', async () => {
  const { recoverEthereumTransaction } = await import('../../../src/ethereum/recovery.ts');
  const replacementHash = `0x${'cd'.repeat(32)}`;
  const original = { hash, from: owner, to: contract, input: '0x12345678', value: '0x123', nonce: '0x7', chainId: '0xaa36a7' };
  const candidate = { ...original, hash: replacementHash, to: owner, input: '0x', value: '0x0' };
  const provider: EIP1193Provider = { request: async ({ params }) => (params as string[])[0] === hash ? original : candidate };
  const pending = { scope: ethereumInventoryScope(config, owner)!, hash, action: 'mint' as const, submittedAt: Date.now() };
  const replacement = await recoverEthereumTransaction({ provider, config, owner, pending, transactionHash: replacementHash, assertCurrent() {} });
  assert.equal(replacement.action, 'cancel');
  assert.equal(replacement.nonce, '0x7');
  assert.equal(replacement.actionBeforeCancellation, 'mint');
  const resumedHash = `0x${'ef'.repeat(32)}`;
  provider.request = async () => ({ ...original, hash: resumedHash });
  const resumed = await recoverEthereumTransaction({ provider, config, owner, pending: replacement, transactionHash: resumedHash, assertCurrent() {} });
  assert.equal(resumed.action, 'mint');
  provider.request = async () => null;
  await assert.rejects(recoverEthereumTransaction({ provider, config, owner, pending, transactionHash: replacementHash, assertCurrent() {} }), /cannot be verified/);
});

test('a local address encryption public key is accepted only in development on chain 31337', async () => {
  const { ethereumAddressEncryptionKey } = await import('../../../src/ethereum/addressEncryption.ts');
  assert.equal(ethereumAddressEncryptionKey('production', 31337, true, ' local '), 'local');
  assert.equal(ethereumAddressEncryptionKey('production', 11155111, true, 'local'), 'production');
  assert.equal(ethereumAddressEncryptionKey('production', 31337, false, 'local'), 'production');
  assert.equal(ethereumAddressEncryptionKey('production', 31337, true, undefined), 'production');
});

test('relic availability validates scope, lifetime usage and the complete claimed mask', async t => {
  const valid = { chainId: config.chainId, contractAddress: contract, owner: owner as string | null, observedBlock: 12,
    blockHash: `0x${'cd'.repeat(32)}`, saleActive: true, relicsAllocated: 12, relicsMinted: 2,
    remainingRelics: 10, claimedMask: (1 << 17) | 1, relicLimit: 0, relicsUsed: 2, remainingAllowance: 0 };
  let value = valid;
  const requests: string[] = [];
  mockMethod(t, globalThis, 'fetch', async input => { requests.push(String(input)); return Response.json(value); });
  assert.deepEqual(await ethereumApi.relics(config, owner), { ...valid, publicRelicsMinted: 0, publicSale: null });
  assert.ok(requests[0].endsWith(`/ethereum/111k/relics?chainId=${config.chainId}&contractAddress=${contract}&owner=${owner}`));
  for (const patch of [
    { owner: other }, { contractAddress: other }, { chainId: 1 }, { observedBlock: -1 }, { blockHash: '0x00' },
    { saleActive: 1 }, { claimedMask: 2 ** 18 }, { claimedMask: 1 }, { relicsAllocated: 19 },
    { relicsMinted: 13 }, { relicLimit: 19 }, { relicsUsed: 19 }, { relicsUsed: 3 }, { remainingAllowance: 2 }, { remainingRelics: 11 },
  ]) {
    value = { ...valid, ...patch } as typeof valid;
    await assert.rejects(ethereumApi.relics(config, owner), /invalid response/);
  }
  value = { ...valid, owner: null };
  assert.equal((await ethereumApi.relics(config, null)).owner, null);
  assert.ok(requests.at(-1)!.endsWith(`/ethereum/111k/relics?chainId=${config.chainId}&contractAddress=${contract}`));
  value = { ...valid, chainId: 1 };
  assert.equal((await ethereumApi.relics({ ...config, chainId: 1 }, owner)).chainId, 1);
  assert.ok(requests.at(-1)!.endsWith(`/ethereum/111k/relics?chainId=1&contractAddress=${contract}&owner=${owner}`));
  const before = requests.length;
  await assert.rejects(ethereumApi.relics(config, 'bad'), /invalid response/);
  for (const contractAddress of [null, 'bad', `0x${'0'.repeat(40)}`]) {
    await assert.rejects(ethereumApi.relics({ ...config, contractAddress }, owner), /invalid response/);
  }
  assert.equal(requests.length, before);
});

test('relic availability validates public issuance without consuming reserved allowances', async t => {
  const valid = { chainId: config.chainId, contractAddress: contract, owner, observedBlock: 12,
    blockHash: `0x${'cd'.repeat(32)}`, saleActive: true, relicsAllocated: 10, relicsMinted: 1,
    remainingRelics: 9, claimedMask: 7, relicLimit: 3, relicsUsed: 1, remainingAllowance: 2,
    publicRelicsMinted: 2, publicSale: { limit: 5, minted: 2, priceWei: '1000', active: true, mintable: 3,
      freeLimit: 0, freeUsed: 1, remainingFreeAllowance: 0 } };
  let value: unknown = valid;
  t.mock.method(globalThis, 'fetch', async () => Response.json(value));
  assert.deepEqual(await ethereumApi.relics(config, owner), valid);
  for (const patch of [{ publicRelicsMinted: -1 }, { publicRelicsMinted: 3 }, { publicSale: null },
    { claimedMask: 3 }, { relicsAllocated: 17, remainingRelics: 16 }]) {
    value = { ...valid, ...patch };
    await assert.rejects(ethereumApi.relics(config, owner), /invalid response/);
  }
  for (const patch of [{ limit: 9 }, { minted: 1 }, { priceWei: '-1' }, { active: 1 }, { mintable: 4 },
    { active: false }, { freeLimit: 19 }, { freeUsed: 3 }, { remainingFreeAllowance: 1 }]) {
    value = { ...valid, publicSale: { ...valid.publicSale, ...patch } };
    await assert.rejects(ethereumApi.relics(config, owner), /invalid response/);
  }
  value = { ...valid, saleActive: false, publicSale: { ...valid.publicSale, mintable: 0 } };
  assert.equal((await ethereumApi.relics(config, owner)).publicSale?.mintable, 0);
});

test('Sepolia relic previews use local metadata while availability stays live', async t => {
  const sepolia = { ...config, ...relicPublication.deployments.find(({ scope }) => scope.chainId === 11155111)!.scope };
  const requests: string[] = [];
  mockMethod(t, globalThis, 'fetch', async input => {
    requests.push(new URL(String(input)).pathname);
    return Response.json({ chainId: sepolia.chainId, contractAddress: sepolia.contractAddress, owner,
      observedBlock: 12, blockHash: hash, saleActive: true, relicsAllocated: 18, relicsMinted: 1,
      remainingRelics: 17, claimedMask: 1, relicLimit: 3, relicsUsed: 1, remainingAllowance: 2 });
  });
  const metadata = await ethereumApi.relicMetadata(sepolia);
  assert.deepEqual(metadata.map(item => item.image), Array.from({ length: 18 }, (_, index) =>
    `https://cdn.lil.org/nft/111k/relics/${index + 1}.png`));
  assert.deepEqual(requests, []);
  assert.equal((await ethereumApi.relics(sepolia, owner)).claimedMask, 1);
  assert.deepEqual(requests, ['/ethereum/111k/relics']);
});

test('fallback relic metadata requests stay bounded and preserve ID order across out-of-order completions', async t => {
  let active = 0;
  let maximum = 0;
  const requested: number[] = [];
  mockMethod(t, globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/ethereum/111k/metadata');
    assert.equal(url.searchParams.get('kind'), 'relic');
    const id = Number(url.searchParams.get('displayId'));
    requested.push(id);
    active++;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, (19 - id) % 4));
    active--;
    return Response.json({ name: `Relic #${id}`, image: `https://cdn.lil.org/nft/111k/relics/${id}.png` });
  });
  const metadata = await ethereumApi.relicMetadata(resolveEthereum111kConfig({ chainId: 31337, contractAddress: contract }));
  assert.equal(maximum, 4);
  assert.deepEqual(requested.sort((a, b) => a - b), Array.from({ length: 18 }, (_, index) => index + 1));
  assert.deepEqual(metadata.map(item => item.name), Array.from({ length: 18 }, (_, index) => `Relic #${index + 1}`));
  assert.deepEqual(metadata.map(item => item.image), Array.from({ length: 18 }, (_, index) => `https://cdn.lil.org/nft/111k/relics/${index + 1}.png`));
});

test('relic confirmation requires the exact zero-value ID claim event even after the NFT moves', async t => {
  const operation: EthereumSubmission = { ...mintOperation, action: 'relic-claim', intent: {
    to: contract, data: encodeCall('claimRelic(uint256)', ['uint256'], [18]), value: '0x0',
  } };
  const log: EthereumLog = { address: contract, topics: [
    `0x${bytesToHex(keccak_256(new TextEncoder().encode('RelicClaimed(address,uint256,uint256)')))}`,
    encodeAbi(['address'], [owner]), encodeAbi(['uint256'], [18]),
  ], data: encodeAbi(['uint256'], [117189]) };
  let logs = [log];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'confirmed', confirmations: 3, items: [], burnedTokenIds: [], logs }));
  assert.equal((await ethereumApi.confirm(hash, config, owner, undefined, operation)).status, 'confirmed');
  for (const invalid of [
    { ...log, topics: [log.topics[0], encodeAbi(['address'], [other]), log.topics[2]] },
    { ...log, topics: [log.topics[0], log.topics[1], encodeAbi(['uint256'], [17])] },
    { ...log, data: encodeAbi(['uint256'], [117188]) },
    { ...log, data: `${log.data}${'0'.repeat(64)}` },
    { ...log, removed: true },
  ]) {
    logs = [invalid];
    await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, operation),
      error => error instanceof EthereumApiError && error.code === 'operation-failed');
  }
  logs = [log];
  await assert.rejects(ethereumApi.confirm(hash, config, owner, undefined, {
    ...operation, intent: { ...operation.intent!, value: '0x1' },
  }), error => error instanceof EthereumApiError && error.code === 'operation-failed');
});
