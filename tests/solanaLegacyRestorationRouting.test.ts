import { SOLANA_LEGACY_RESTORATION_ADMIN } from '../scripts/shared/retiredDropImport.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, type Connection } from '@solana/web3.js';
import { DEPLOYMENT_DROPS } from '../shared/deploymentRegistry.ts';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_SHARED_MINTER_PROGRAM, SOLANA_LEGACY_RETIREMENT_SLOT } from '../shared/solanaLegacyRestoration.ts';
import { transformShopInventoryItem } from '../shared/shopDomain.ts';
import { FRONTEND_DROPS } from '../src/config/deployment.ts';
import { buildStartOpenBoxTxWithPending, type BoxMinterConfigAccount } from '../src/lib/boxMinter.ts';
import { runtimeForDrop as revealRuntimeForDrop } from '../cloud/workers/api/src/revealDudesDomain.ts';
import { runtimeForDrop } from '../cloud/workers/api/src/deliveryReceiptOnchain.ts';
import { deliveryRuntimeForOrder } from '../cloud/workers/api/src/deliveryProgramLineage.ts';
import { deriveDeliveryAddress, encodeDeliverInstruction } from '../cloud/workers/api/src/deliveryProtocol.ts';
import { parseDeliveryOrderReceiptView } from '../cloud/workers/api/src/deliveryOrderReceiptView.ts';
import { verifyReceiptIssuanceBySignature, verifyReceiptIssuanceByDeliveryRecord } from '../cloud/workers/api/src/deliveryReceiptVerification.ts';
import { assetMatchesReceiptDropIdentity } from '../cloud/workers/api/src/receiptProof.ts';

const OWNER = new PublicKey(Buffer.alloc(32, 71));
const ASSET = new PublicKey(Buffer.alloc(32, 72));
const ADMIN = new PublicKey(SOLANA_LEGACY_RESTORATION_ADMIN);
const CORE = new PublicKey('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
const NOOP = new PublicKey('noopb9bkMVfRPU8AsbpTUg8AQkHtKwMYZiFUjNRtMmV');

for (const spec of SOLANA_LEGACY_RESTORATION_SPECS) {
  test(`${spec.dropId} preserves asset identity while routing unpack and redemption to its shared config`, async () => {
    const registry = DEPLOYMENT_DROPS[spec.dropId];
    const expectedPda = PublicKey.findProgramAddressSync([Buffer.from('config'), createHash('sha256').update(spec.dropId).digest()], new PublicKey(SOLANA_SHARED_MINTER_PROGRAM))[0];
    assert.equal(expectedPda.toBase58(), spec.sharedConfig);
    assert.equal(registry.boxMinterConfigPda, spec.sharedConfig);
    assert.equal(registry.boxMinterProgramId, SOLANA_SHARED_MINTER_PROGRAM);
    assert.equal(registry.collectionMint, spec.collection);
    assert.equal(registry.receiptsMerkleTree, spec.tree);
    assert.equal(registry.deliveryLookupTable, spec.lookupTable);
    assert.equal(registry.forceSoldOut, true);
    assert.equal(registry.maxSupply, spec.maxSupply);
    assert.equal(registry.itemsPerBox, spec.itemsPerBox);
    assert.equal(registry.metadataPathFormat, 'compact');
    assert.deepEqual(registry.metadataBaseAliases, [spec.legacyMetadataBase, spec.historicalMetadataBase]);
    for (const runtime of [runtimeForDrop(spec.dropId), revealRuntimeForDrop(spec.dropId)]) {
      assert.equal(runtime.boxMinterProgramId.toBase58(), SOLANA_SHARED_MINTER_PROGRAM);
      assert.equal(runtime.boxMinterConfigPda.toBase58(), spec.sharedConfig);
      assert.equal(runtime.collectionMint.toBase58(), spec.collection);
    }
    const cfg = { pubkey: expectedPda, admin: ADMIN, coreCollection: new PublicKey(spec.collection), itemsPerBox: spec.itemsPerBox } as BoxMinterConfigAccount;
    const built = await buildStartOpenBoxTxWithPending({ getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58() }) } as unknown as Connection, cfg, OWNER, ASSET, FRONTEND_DROPS[spec.dropId]);
    const instruction = built.tx.message.compiledInstructions[1];
    const keys = built.tx.message.staticAccountKeys;
    assert.equal(keys[instruction.programIdIndex].toBase58(), SOLANA_SHARED_MINTER_PROGRAM);
    assert.equal(keys[instruction.accountKeyIndexes[0]].toBase58(), spec.sharedConfig);
    assert.equal(instruction.accountKeyIndexes.length, 9 + spec.itemsPerBox);
  });

  test(`${spec.dropId} keeps both historical receipt URL roots usable alongside compact receipts`, () => {
    const drop = DEPLOYMENT_DROPS[spec.dropId];
    const identity = { collectionMintStr: spec.collection, metadataBase: spec.metadataBase, metadataBaseAliases: drop.metadataBaseAliases, receiptsMerkleTree: new PublicKey(spec.tree), receiptMaxId: spec.maxSupply };
    const uris = [
      `${spec.legacyMetadataBase}/json/receipts/boxes/1.json`,
      `${spec.legacyMetadataBase}/json/receipts/figures/1.json`,
      `${spec.historicalMetadataBase}/json/receipts/boxes/1.json`,
      `${spec.historicalMetadataBase}/json/receipts/figures/1.json`,
      `${spec.metadataBase}/rb1.json`, `${spec.metadataBase}/rf1.json`,
    ];
    for (const uri of uris) {
      const asset = { id: ASSET.toBase58(), interface: 'MplBubblegumV2', burnt: false,
        grouping: [{ group_key: 'collection', group_value: spec.collection }], content: { json_uri: uri }, compression: { tree: spec.tree } };
      assert.equal(assetMatchesReceiptDropIdentity(asset, { tree_id: spec.tree }, identity), true, uri);
      assert.equal(transformShopInventoryItem(asset, 'mainnet-beta')?.dropId, spec.dropId, uri);
      assert.equal(transformShopInventoryItem(asset, 'mainnet-beta')?.kind, 'certificate', uri);
      assert.equal(assetMatchesReceiptDropIdentity(asset, { tree_id: PublicKey.default.toBase58() }, identity), false);
      assert.equal(assetMatchesReceiptDropIdentity({ ...asset, grouping: [{ group_key: 'collection', group_value: PublicKey.default.toBase58() }] }, { tree_id: spec.tree }, identity), false);
      assert.equal(assetMatchesReceiptDropIdentity({ ...asset, content: { json_uri: uri.replace('https://', 'https://wrong.') } }, { tree_id: spec.tree }, identity), false);
    }
  });

  test(`${spec.dropId} verifies historical paid-delivery proof without routing cleanup to the shared program`, async () => {
    const runtime = runtimeForDrop(spec.dropId);
    const legacy = { ...runtime, boxMinterProgramId: new PublicKey(spec.legacyProgramId), boxMinterConfigPda: new PublicKey(spec.legacyConfig) };
    const [deliveryPda, bump] = deriveDeliveryAddress(legacy, 123);
    const order = parseDeliveryOrderReceiptView({ status: 'processing', owner: OWNER.toBase58(), deliveryPda: deliveryPda.toBase58(), deliveryLamports: 25, itemIds: [ASSET.toBase58()] });
    const instruction = new TransactionInstruction({ programId: legacy.boxMinterProgramId,
      keys: [legacy.boxMinterConfigPda, new PublicKey(spec.treasury), OWNER, ADMIN, legacy.collectionMint, CORE, SystemProgram.programId, NOOP, deliveryPda, ASSET].map((pubkey, index) => ({ pubkey, isSigner: index === 2 || index === 3, isWritable: index !== 0 })),
      data: encodeDeliverInstruction(123, 25n, bump) });
    const message = new TransactionMessage({ payerKey: OWNER, recentBlockhash: PublicKey.default.toBase58(), instructions: [instruction] }).compileToV0Message();
    const transaction = { slot: SOLANA_LEGACY_RETIREMENT_SLOT - 1, transaction: { message }, meta: { err: null } };
    const connection = { getTransaction: async () => transaction } as unknown as Connection;
    const verified = await verifyReceiptIssuanceBySignature({ connection, deliveryId: 123, order, ownerWallet: OWNER.toBase58(), runtime, signature: 'historical-signature' });
    assert.equal(verified.expectedDeliveryPda.toBase58(), deliveryPda.toBase58());
    assert.equal(verified.retiredDeliveryRecord, true);
    assert.deepEqual(verified.targetAssetIds, [ASSET.toBase58()]);
    await assert.rejects(verifyReceiptIssuanceBySignature({ connection: { getTransaction: async () => ({ ...transaction, slot: SOLANA_LEGACY_RETIREMENT_SLOT + 1 }) } as unknown as Connection,
      deliveryId: 123, order, ownerWallet: OWNER.toBase58(), runtime, signature: 'late-signature' }), /outside the retired program lifetime/);
    let requested = '';
    await assert.rejects(verifyReceiptIssuanceByDeliveryRecord({ connection: { getAccountInfoAndContext: async (address: PublicKey) => { requested = address.toBase58(); return { value: null }; } } as unknown as Connection,
      deliveryId: 123, order, ownerWallet: OWNER.toBase58(), runtime }), /Delivery record PDA not found/);
    assert.equal(requested, deliveryPda.toBase58());
    assert.throws(() => deliveryRuntimeForOrder(runtime, 124, deliveryPda.toBase58()), /supported delivery lineage/);
    assert.throws(() => deliveryRuntimeForOrder({ ...runtime, cluster: 'devnet' }, 123, deliveryPda.toBase58()), /supported delivery lineage/);
    assert.throws(() => deliveryRuntimeForOrder({ ...runtime, collectionMint: PublicKey.default }, 123, deliveryPda.toBase58()), /supported delivery lineage/);
    assert.equal(deliveryRuntimeForOrder(runtime, 123, deriveDeliveryAddress(runtime, 123)[0].toBase58()), runtime);
  });
}
