import assert from 'node:assert/strict';
import { mkdtemp, realpath, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { approvedPreset, placementFor } from '../../../../scripts/111k-receipts/render.mjs';
import { prepareReceiptOperation } from '../../../../scripts/ethereum-receipts/operation.ts';
import { preflightPreparedReceiptMetadata, readReceiptMetadataJournal, requireReceiptMetadataPlan } from '../../../../scripts/ethereum-receipts/metadata.ts';
import { RECEIPT_COLLECTION, ZERO_ADDRESS, receiptSha256, type ReceiptChainSnapshot } from '../../../../scripts/ethereum-receipts/model.ts';
import { receiptMetadataFixture } from '../../../helpers/ethereumReceiptMetadataFixture.ts';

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
