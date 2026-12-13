import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, type Connection } from '@solana/web3.js';
import completion from '../../releases/solana-legacy-restoration-2026-12-11/completion.json' with { type: 'json' };
import { MAINNET_URI_DROPS } from '../../scripts/shared/mainnetUriMigrationVerification.ts';
import { DEPLOYMENT_DROPS } from '../../shared/deploymentRegistry.ts';
import { MPL_CORE_PROGRAM_ADDRESS, SPL_NOOP_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { SOLANA_RETIRED_PROGRAMS, SOLANA_SHARED_MINTER_PROGRAM, SOLANA_LEGACY_RETIREMENT_SLOT } from '../../shared/solanaProgramLineage.ts';
import { transformShopInventoryItem } from '../../shared/shopDomain.ts';
import { FRONTEND_DROPS } from '../../src/config/deployment.ts';
import { buildStartOpenBoxTxWithPending, type BoxMinterConfigAccount } from '../../src/lib/boxMinter.ts';
import { runtimeForDrop as revealRuntimeForDrop } from '../../cloud/workers/api/src/revealDudesDomain.ts';
import { runtimeForDrop } from '../../cloud/workers/api/src/deliveryReceiptOnchain.ts';
import { deliveryTargetsForOrder } from '../../cloud/workers/api/src/deliveryProgramLineage.ts';
import { deriveDeliveryAddress, encodeDeliverInstruction } from '../../cloud/workers/api/src/deliveryProtocol.ts';
import { parseDeliveryOrderReceiptView } from '../../cloud/workers/api/src/deliveryOrderReceiptView.ts';
import { verifyReceiptIssuanceBySignature, verifyReceiptIssuanceByDeliveryRecord } from '../../cloud/workers/api/src/deliveryReceiptVerification.ts';
import { assetMatchesReceiptDropIdentity } from '../../cloud/workers/api/src/receiptProof.ts';

const OWNER = new PublicKey(Buffer.alloc(32, 71));
const ASSET = new PublicKey(Buffer.alloc(32, 72));
const ADMIN = new PublicKey(completion.program.authority);
const CORE = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);
const NOOP = new PublicKey(SPL_NOOP_PROGRAM_ADDRESS);

for (const spec of SOLANA_RETIRED_PROGRAMS) {
  const registry = DEPLOYMENT_DROPS[spec.dropId];
  const historical = MAINNET_URI_DROPS.find((drop) => drop.dropId === spec.dropId);
  assert.ok(historical);
  const { canonicalBase, legacyBase } = historical;
  const itemsPerBox = spec.dropId === 'little_swag_boxes' ? 3 : 1;

  test(`${spec.dropId} preserves asset identity while routing unpack and redemption to its shared config`, async () => {
    assert.equal(completion.status, 'completed');
    assert.equal(completion.program.address, SOLANA_SHARED_MINTER_PROGRAM);
    const recorded = completion.drops.find((drop) => drop.dropId === spec.dropId);
    assert.ok(recorded);
    assert.equal(recorded.sharedConfig, spec.sharedConfig);
    assert.equal(recorded.collection, spec.collection);
    assert.equal(recorded.receiptTree, spec.tree);
    const expectedPda = PublicKey.findProgramAddressSync([Buffer.from('config'), createHash('sha256').update(spec.dropId).digest()], new PublicKey(SOLANA_SHARED_MINTER_PROGRAM))[0];
    assert.equal(expectedPda.toBase58(), spec.sharedConfig);
    assert.equal(registry.boxMinterConfigPda, spec.sharedConfig);
    assert.equal(registry.boxMinterProgramId, SOLANA_SHARED_MINTER_PROGRAM);
    assert.equal(registry.collectionMint, spec.collection);
    assert.equal(registry.receiptsMerkleTree, spec.tree);
    assert.equal(registry.deliveryLookupTable, recorded.lookupTable);
    assert.equal(registry.forceSoldOut, true);
    assert.equal(registry.maxSupply, recorded.maxSupply);
    assert.equal(registry.itemsPerBox, itemsPerBox);
    assert.equal(registry.metadataPathFormat, 'compact');
    assert.equal(registry.metadataBase, `${canonicalBase}/json`);
    assert.deepEqual(registry.metadataBaseAliases, [canonicalBase, legacyBase]);
    for (const runtime of [runtimeForDrop(spec.dropId), revealRuntimeForDrop(spec.dropId)]) {
      assert.equal(runtime.boxMinterProgramId.toBase58(), SOLANA_SHARED_MINTER_PROGRAM);
      assert.equal(runtime.boxMinterConfigPda.toBase58(), spec.sharedConfig);
      assert.equal(runtime.collectionMint.toBase58(), spec.collection);
    }
    const cfg = { pubkey: expectedPda, admin: ADMIN, coreCollection: new PublicKey(spec.collection), itemsPerBox } as BoxMinterConfigAccount;
    const built = await buildStartOpenBoxTxWithPending({ getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58() }) } as unknown as Connection, cfg, OWNER, ASSET, FRONTEND_DROPS[spec.dropId]);
    const instruction = built.tx.message.compiledInstructions[1];
    const keys = built.tx.message.staticAccountKeys;
    assert.equal(keys[instruction.programIdIndex].toBase58(), SOLANA_SHARED_MINTER_PROGRAM);
    assert.equal(keys[instruction.accountKeyIndexes[0]].toBase58(), spec.sharedConfig);
    assert.equal(instruction.accountKeyIndexes.length, 9 + itemsPerBox);
  });

  test(`${spec.dropId} keeps both historical receipt URL roots usable alongside compact receipts`, () => {
    const identity = { collectionMintStr: spec.collection, metadataBase: registry.metadataBase, metadataBaseAliases: registry.metadataBaseAliases, receiptsMerkleTree: new PublicKey(spec.tree), receiptMaxId: registry.maxSupply };
    const uris = [
      `${canonicalBase}/json/receipts/boxes/1.json`,
      `${canonicalBase}/json/receipts/figures/1.json`,
      `${legacyBase}/json/receipts/boxes/1.json`,
      `${legacyBase}/json/receipts/figures/1.json`,
      `${registry.metadataBase}/rb1.json`, `${registry.metadataBase}/rf1.json`,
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

  const runtime = runtimeForDrop(spec.dropId);
  const legacy = { ...runtime, boxMinterProgramId: new PublicKey(spec.legacyProgramId), boxMinterConfigPda: new PublicKey(spec.legacyConfig) };
  const [historicalPda, bump] = deriveDeliveryAddress(legacy, 123);
  const [sharedPda, sharedBump] = deriveDeliveryAddress(runtime, 123);
  const order = { status: 'processing', owner: OWNER.toBase58(), deliveryLamports: 25, itemIds: [ASSET.toBase58()] };

  test(`${spec.dropId} verifies historical paid-delivery proof without routing cleanup to the shared program`, async () => {
    assert.ok(registry.treasury);
    const instruction = new TransactionInstruction({
      programId: legacy.boxMinterProgramId,
      keys: [
        { pubkey: legacy.boxMinterConfigPda, isSigner: false, isWritable: false },
        { pubkey: ADMIN, isSigner: true, isWritable: false },
        { pubkey: OWNER, isSigner: true, isWritable: true },
        { pubkey: new PublicKey(registry.treasury), isSigner: false, isWritable: true },
        { pubkey: legacy.collectionMint, isSigner: false, isWritable: false },
        { pubkey: CORE, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: NOOP, isSigner: false, isWritable: false },
        { pubkey: historicalPda, isSigner: false, isWritable: true },
        { pubkey: ASSET, isSigner: false, isWritable: true },
      ],
      data: encodeDeliverInstruction(123, 25n, bump),
    });
    const verify = (ix: TransactionInstruction, stored?: PublicKey, slot = SOLANA_LEGACY_RETIREMENT_SLOT - 1) => {
      const message = new TransactionMessage({
        payerKey: OWNER, recentBlockhash: PublicKey.default.toBase58(), instructions: [ix],
      }).compileToV0Message();
      const transaction = { slot, transaction: { message }, meta: { err: null } };
      return verifyReceiptIssuanceBySignature({
        connection: { getTransaction: async () => transaction } as unknown as Connection,
        deliveryId: 123, ownerWallet: OWNER.toBase58(), runtime, signature: 'historical-signature',
        order: parseDeliveryOrderReceiptView({ ...order, deliveryPda: stored?.toBase58() }),
      });
    };
    for (const stored of [historicalPda, undefined]) {
      const verified = await verify(instruction, stored);
      assert.equal(verified.expectedDeliveryPda.toBase58(), historicalPda.toBase58());
      assert.equal(verified.retiredDeliveryRecord, true);
      assert.deepEqual(verified.targetAssetIds, [ASSET.toBase58()]);
      await assert.rejects(verify(instruction, stored, SOLANA_LEGACY_RETIREMENT_SLOT + 1), /outside the retired program lifetime/);
    }
    await assert.rejects(verify(instruction, sharedPda), /missing a deliver instruction/);
    const wrongProgram = new TransactionInstruction({ ...instruction, programId: runtime.boxMinterProgramId });
    await assert.rejects(verify(wrongProgram), /missing a deliver instruction/);
    for (const index of [0, 4, 8]) {
      const keys = instruction.keys.map((key, i) => i === index ? { ...key, pubkey: PublicKey.default } : key);
      await assert.rejects(verify(new TransactionInstruction({ ...instruction, keys })), /missing a deliver instruction/);
    }
    const shared = new TransactionInstruction({
      programId: runtime.boxMinterProgramId,
      keys: instruction.keys.map((key, i) => ({
        ...key, pubkey: i === 0 ? runtime.boxMinterConfigPda : i === 8 ? sharedPda : key.pubkey,
      })),
      data: encodeDeliverInstruction(123, 25n, sharedBump),
    });
    await assert.rejects(verify(shared, historicalPda), /missing a deliver instruction/);
    assert.equal((await verify(shared, undefined, SOLANA_LEGACY_RETIREMENT_SLOT + 1)).retiredDeliveryRecord, undefined);
    assert.throws(() => deliveryTargetsForOrder(runtime, 124, historicalPda.toBase58()), /supported delivery lineage/);
    assert.throws(() => deliveryTargetsForOrder({ ...runtime, cluster: 'devnet' }, 123, historicalPda.toBase58()), /supported delivery lineage/);
    for (const key of ['boxMinterProgramId', 'boxMinterConfigPda', 'collectionMint', 'receiptsMerkleTree']) {
      assert.throws(() => deliveryTargetsForOrder({ ...runtime, [key]: PublicKey.default }, 123, historicalPda.toBase58()), /supported delivery lineage/);
    }
    assert.deepEqual(deliveryTargetsForOrder(runtime, 123, sharedPda.toBase58()).map((target) => target.runtime), [runtime]);
  });

  test(`${spec.dropId} recovers only an unambiguous matching delivery record when the stored PDA is absent`, async () => {
    const data = Buffer.alloc(50);
    data.write('2b0f869afad50393', 'hex');
    OWNER.toBuffer().copy(data, 8);
    data.writeBigUInt64LE(25n, 40);
    data.writeUInt16LE(1, 48);
    const verify = (owners: (PublicKey | null)[]) => verifyReceiptIssuanceByDeliveryRecord({
      connection: { getMultipleAccountsInfo: async (keys: PublicKey[]) => {
        assert.deepEqual(keys, [sharedPda, historicalPda]);
        return owners.map((owner) => owner && { owner, data });
      } } as unknown as Connection,
      deliveryId: 123, order: parseDeliveryOrderReceiptView(order), ownerWallet: OWNER.toBase58(), runtime,
    });
    const historical = await verify([null, legacy.boxMinterProgramId]);
    assert.equal(historical.expectedDeliveryPda.toBase58(), historicalPda.toBase58());
    assert.equal(historical.retiredDeliveryRecord, true);
    assert.equal((await verify([runtime.boxMinterProgramId, null])).retiredDeliveryRecord, undefined);
    await assert.rejects(verify([runtime.boxMinterProgramId, legacy.boxMinterProgramId]), /unique delivery record/);
    await assert.rejects(verify([null, runtime.boxMinterProgramId]), /wrong program/);
    await assert.rejects(verify([null, null]), /Delivery record PDA not found/);
    for (const stored of [historicalPda, sharedPda]) {
      await assert.rejects(verifyReceiptIssuanceByDeliveryRecord({
        connection: { getAccountInfoAndContext: async (key: PublicKey) => {
          assert.ok(key.equals(stored));
          return { value: null };
        } } as unknown as Connection,
        deliveryId: 123, ownerWallet: OWNER.toBase58(), runtime,
        order: parseDeliveryOrderReceiptView({ ...order, deliveryPda: stored.toBase58() }),
      }), /Delivery record PDA not found/);
    }
  });
}
