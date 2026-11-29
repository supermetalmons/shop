import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, realpath, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeAbi, encodeCall, decodeReturn } from '../shared/ethereum/abi.ts';
import { deliveryDigest, ethereumReceiptIdsHash, ethereumSignerAddress, signDigest } from '../shared/ethereum/crypto.ts';
import { approvedPreset, placementFor } from '../scripts/111k-receipts/render.mjs';
import { prepareReceiptOperation } from '../scripts/ethereum-receipts/operation.ts';
import { preflightPreparedReceiptMetadata, readReceiptMetadataJournal, requireReceiptMetadataPlan } from '../scripts/ethereum-receipts/metadata.ts';
import { validateReceiptRedemptionEvents, receiptRedemptionData } from '../scripts/ethereum-receipts/chain.ts';
import { RECEIPT_COLLECTION, ZERO_ADDRESS, receiptSha256, type ReceiptChainSnapshot } from '../scripts/ethereum-receipts/model.ts';
import { receiptMetadataFixture } from './helpers/ethereumReceiptMetadataFixture.ts';

const holder = `0x${'22'.repeat(20)}`, signer = `0x${'33'.repeat(20)}`;
test('preparation binds rendering evidence and resumes only the same selected operation', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-prepare-')));
  try {
    const manifestPath = join(directory, 'render.json');
    const manifest = { version: 1, collection: RECEIPT_COLLECTION, preset: approvedPreset().identity, renderedAt: new Date().toISOString(),
      images: [{ tokenId: '1', receiptTokenId: '1000001', assetId: 1, metadataUrl: `${RECEIPT_COLLECTION.metadataBaseUri}1.json`,
        metadataSha256: '1'.repeat(64), sourceUrl: 'https://cdn.lil.org/nft/111k/paintings/alt/1.webp', sourceSha256: '2'.repeat(64),
        imageUrl: 'https://cdn.lil.org/nft/111k/receipts/1.png', outputPath: join(directory, '1.png'), outputSha256: '3'.repeat(64),
        width: 2000, height: 2000, placement: placementFor(1038, 1038) }] };
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
    const state: ReceiptChainSnapshot = { blockNumber: 100, blockHash: `0x${'aa'.repeat(32)}`, timestamp: 1000, baseFeeWei: '10',
      quoteSigner: signer, redemptionsPaused: false, holderCode: '0x', deliveryConfig: [holder, ZERO_ADDRESS, '0', '0', '0', '0'],
      orderUsed: false, nonce: 4, pendingNonce: 4, etherBalanceWei: '1000000000000000000',
      tokens: [{ tokenId: '1', kind: 1, displayId: '1', owner: holder }, { tokenId: '1000001', kind: 0, displayId: '0', owner: ZERO_ADDRESS }] };
    let preparations = 0;
    const dependencies = { chain: { readSnapshot: async () => state }, orderId: () => 2 ** 32 + 11,
      prepareMetadata: async () => { preparations++; return { scope: { ...RECEIPT_COLLECTION, registryRevision: 1, catalogRevision: 0 },
        journalSha256: '4'.repeat(64) }; } };
    const input = { directory: join(directory, 'operation'), network: 'mainnet' as const, deploymentId: 'mainnet-v1' as const,
      holder, tokenIds: ['1'], renderManifestPath: manifestPath, maximumFeeWei: '100000000000000' };
    const first = await prepareReceiptOperation(input, dependencies);
    const again = await prepareReceiptOperation(input, dependencies);
    assert.deepEqual(again, first); assert.equal(preparations, 1);
    assert.equal(first.imageManifestSha256, receiptSha256(await readFile(manifestPath)));
    await assert.rejects(prepareReceiptOperation({ ...input, maximumFeeWei: '200000000000000' }, dependencies), /inputs differ/);
    await assert.rejects(prepareReceiptOperation({ ...input, tokenIds: ['2'] }, dependencies), /does not contain/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('preparation uses one manifest snapshot when the file changes during chain checks', async t => {
  const fixture = await receiptMetadataFixture(t);
  const original = await readFile(fixture.renderManifestPath);
  const changed = { ...fixture.manifest, renderedAt: new Date(fixture.state.now + 1000).toISOString() };
  const directory = join(fixture.temporary, 'concurrent-prepare');
  const plan = await prepareReceiptOperation({ directory, network: 'mainnet', deploymentId: 'mainnet-v1',
    holder: fixture.plan.holder, tokenIds: fixture.plan.tokenIds, renderManifestPath: fixture.renderManifestPath,
    maximumFeeWei: fixture.plan.maximumFeeWei }, {
    metadata: fixture.dependencies, orderId: () => fixture.plan.orderId + 1,
    chain: { readSnapshot: async () => {
      await writeFile(fixture.renderManifestPath, JSON.stringify(changed));
      return fixture.plan.before;
    } },
  });
  const journal = await readReceiptMetadataJournal(directory);
  assert.equal(plan.imageManifestSha256, receiptSha256(original));
  assert.equal(journal.imageManifestSha256, plan.imageManifestSha256);
  assert.notEqual(receiptSha256(await readFile(fixture.renderManifestPath)), plan.imageManifestSha256);
  assert.deepEqual(journal.objects.map(object => object.image), plan.images);
  requireReceiptMetadataPlan(journal, plan);
  await preflightPreparedReceiptMetadata(directory, fixture.dependencies);
});

test('local Anvil redeems eight artworks atomically while preserving unrelated holdings', { timeout: 180000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-anvil-')));
  const contractRoot = fileURLToPath(new URL('../onchain/ethereum/', import.meta.url));
  let anvil: ReturnType<typeof spawn> | undefined;
  try {
    execFileSync('forge', ['build', 'src/NFT111K.sol', '--offline', '--out', join(directory, 'out'), '--cache-path', join(directory, 'cache')],
      { cwd: contractRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    const artifact = JSON.parse(await readFile(join(directory, 'out/NFT111K.sol/NFT111K.json'), 'utf8'));
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
    const endpoint = `http://127.0.0.1:${port}`;
    async function rpc(method: string, params: unknown[] = []): Promise<any> {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5000) });
      const result = await response.json();
      if (result.error) throw new Error(result.error.message);
      return result.result;
    }
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { assert.equal(await rpc('eth_chainId'), '0x7a69'); ready = true; break; } catch { await delay(100); }
    }
    assert.ok(ready, 'Local Anvil did not start');
    assert.match(String(await rpc('web3_clientVersion')), /anvil/i);
    const accounts = await rpc('eth_accounts') as string[];
    const mined = async (hash: string) => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const receipt = await rpc('eth_getTransactionReceipt', [hash]);
        if (receipt) return receipt;
        await delay(100);
      }
      throw new Error('Local Anvil transaction was not mined');
    };
    const owner = accounts[0].toLowerCase(), recipient = accounts[3].toLowerCase();
    const syntheticKey = `0x${'a11ce'.padStart(64, '0')}`, auth = ethereumSignerAddress(syntheticKey);
    const constructor = encodeAbi(['address', 'address', 'address', 'string', 'bytes32', 'address[]', 'uint256[]', '(address,uint16,uint16,uint16)[]', 'uint256'],
      [owner, auth, owner, RECEIPT_COLLECTION.metadataBaseUri, `0x${'00'.repeat(32)}`, [accounts[1], accounts[2]], [5000, 5000], [[owner, 1, 0, 0]], 0]);
    const deploymentHash = await rpc('eth_sendTransaction', [{ from: owner, data: artifact.bytecode.object + constructor.slice(2), gas: '0xe00000' }]);
    const deployment = await mined(deploymentHash);
    assert.equal(deployment.status, '0x1');
    const contract = deployment.contractAddress.toLowerCase();
    const send = async (data: string) => {
      const hash = await rpc('eth_sendTransaction', [{ from: owner, to: contract, data, value: '0x0', gas: '0x500000' }]);
      const receipt = await mined(hash);
      assert.equal(receipt.status, '0x1'); return receipt;
    };
    const call = async (signature: string, types: string[], values: unknown[], outputs: string[]) =>
      decodeReturn(outputs, await rpc('eth_call', [{ to: contract, data: encodeCall(signature, types, values) }, 'latest']));
    await send(encodeCall('setSaleActive(bool)', ['bool'], [true]));
    await send(encodeCall('mintFree(uint8,uint256)', ['uint8', 'uint256'], [2, 1]));
    await send(encodeCall('unboxCrate(uint256)', ['uint256'], [111112]));
    assert.deepEqual(await call('balanceOf(address)', ['address'], [owner], ['uint256']), [20n]);
    const tokenIds = ['1', '3', '5', '7', '9', '11', '13', '15'];
    const receiptIds = tokenIds.map(id => String(1000000 + Number(id)));
    const latest = await rpc('eth_getBlockByNumber', ['latest', false]);
    const quote = { orderId: 2 ** 32 + 20, wallet: owner, fee: '0' as const, deadline: Number(BigInt(latest.timestamp)) + 600,
      receiptIdsHash: ethereumReceiptIdsHash(receiptIds), configId: 1 as const };
    const sign = (override = quote, key = syntheticKey) => signDigest(key, deliveryDigest({ ...override, chainId: 31337, contractAddress: contract, tokenIds }));
    const data = receiptRedemptionData({ tokenIds }, quote, sign());
    await assert.rejects(rpc('eth_call', [{ from: owner, to: contract, value: '0x0', data: receiptRedemptionData({ tokenIds }, quote, sign(quote, `0x${'44'.repeat(32)}`)) }, 'latest']));
    const wrong = { ...quote, receiptIdsHash: ethereumReceiptIdsHash([...receiptIds].reverse()) };
    await assert.rejects(rpc('eth_call', [{ from: owner, to: contract, value: '0x0', data: receiptRedemptionData({ tokenIds }, wrong, sign(wrong)) }, 'latest']));
    const receipt = await send(data);
    validateReceiptRedemptionEvents({ holder: owner, tokenIds, receiptIds, orderId: quote.orderId, configId: 1 }, receipt.logs, contract);
    assert.deepEqual(await call('balanceOf(address)', ['address'], [owner], ['uint256']), [20n]);
    assert.deepEqual(await call('usedDeliveryOrders(uint256)', ['uint256'], [quote.orderId], ['bool']), [true]);
    assert.deepEqual((await call('deliveryConfigs(uint256)', ['uint256'], [1], ['address', 'address', 'uint16', 'uint256', 'uint256', 'uint256'])).slice(3), [0n, 0n, 0n]);
    assert.deepEqual(await call('ownerOf(uint256)', ['uint256'], [2], ['address']), [owner]);
    await assert.rejects(rpc('eth_call', [{ from: owner, to: contract, value: '0x0', data }, 'latest']));
    await send(encodeCall('safeTransferFrom(address,address,uint256)', ['address', 'address', 'uint256'], [owner, recipient, receiptIds[0]]));
    assert.deepEqual(await call('ownerOf(uint256)', ['uint256'], [receiptIds[0]], ['address']), [recipient]);
    assert.deepEqual(await call('getTokenInfo(uint256)', ['uint256'], [tokenIds[0]], ['uint8', 'uint256', 'address']), [0n, 0n, ZERO_ADDRESS]);
    validateReceiptRedemptionEvents({ holder: owner, tokenIds, receiptIds, orderId: quote.orderId, configId: 1 }, receipt.logs, contract);
  } finally {
    if (anvil && anvil.exitCode === null) { anvil.kill('SIGTERM'); await new Promise<void>(resolve => anvil!.once('exit', () => resolve())); }
    await rm(directory, { recursive: true, force: true });
  }
});
