import { deploymentRegistryFixture } from '../../helpers/deploymentRegistryFixture.ts';
import { mockMethod } from '../../helpers/mockMethod.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { Connection, PublicKey, SolanaJSONRPCError, type Commitment } from '@solana/web3.js';
import {
  assertMplCoreCollectionHasUpdateDelegates,
  buildCreateMplCoreCollectionV2Ix,
  decodeMplCoreCollectionUpdateDelegates,
  parseCollectionRoyaltyCreators,
} from '../../../scripts/shared/mplCoreCollection.ts';
import {
  assertCollectionRoyaltyCreatorsUnchanged,
  assertReceiptPoolCapacity,
  assertReceiptMetadataRange,
  commitDeploymentRegistry,
  commitFundedDeployment,
  formatFreshProgramKeypairNotice,
  prepareDeploymentRegistry,
  prepareStripeCheckoutConfig,
  revalidateReusableProgramResolution,
} from '../../../scripts/deploy-all-onchain.ts';
import {
  assertExistingConfigMatchesResume,
  boxMinterConfigPda,
  buildInitializeIx,
  buildInitializeSplitPaymentsV1Ix,
  buildSplitPaymentsV1CapabilityIx,
  decodeBoxMinterConfigForDeployPreflight,
  IX_INITIALIZE_SPLIT_PAYMENTS_V1,
  IX_SPLIT_PAYMENTS_V1_CAPABILITY,
} from '../../../scripts/shared/boxMinterDeployment.ts';
import {
  assertReceiptPoolCollectionUpdateDelegatePolicy,
  decodeReceiptTreeState,
} from '../../../scripts/shared/receiptTree.ts';
import {
  finalizeDiscountMerkleAndDeploymentRegistry,
  validateDiscountMerkleDatasetForDeploy,
} from '../../../scripts/shared/deploymentDiscounts.ts';
import {
  registerDeploymentCleanup,
} from '../../../scripts/shared/deploymentCleanup.ts';
import {
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED,
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_ITEMS,
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_SPLIT_PAYMENTS_V1,
  BOX_MINTER_CONFIG_DISCRIMINATOR,
  BOX_MINTER_SPLIT_PAYMENTS_V1_MAGIC,
  BOX_MINTER_SPLIT_PAYMENTS_V1_VERSION,
} from '../../../shared/boxMinterConfigCodec.ts';
import { recoverAccountCreation } from '../../../scripts/shared/solanaAttempt.ts';
import { receiptPoolAccountKeys, validateReceiptPoolDeployment } from '../../../scripts/shared/receiptPoolDeployment.ts';
import { DEPLOYMENT_DROPS, RECEIPT_POOL_DEPLOYMENTS } from '../../../shared/deploymentRegistry.ts';
import {
  MONS_SHOP_RECEIPTS_POOL_ID,
  assertReceiptPoolRpcGenesisHash,
  RECEIPT_POOL_CLUSTER_GENESIS_HASHES,
  requireReceiptPoolSpec,
} from '../../../scripts/shared/receiptPoolConfig.ts';
import {
  completeReceiptPoolJournal,
  RECEIPT_POOL_FINALIZED_COMMITMENT,
  runReceiptPoolDeployment,
} from '../../../scripts/deploy-receipt-pool.ts';
import {
  DeploymentRegistryPostCommitVerificationError,
  isDeploymentRegistryPostCommitVerificationError,
  readDeploymentDropRegistry,
  type DeploymentDropConfigSerialized,
} from '../../../scripts/shared/deploymentRegistry.ts';
import { loadNewDropConfigById } from '../../../scripts/shared/newDropLoader.ts';
import { runCheckoutGit } from '../../../scripts/shared/checkoutGit.ts';

function fixtureGit(root: string, ...args: string[]): string {
  return runCheckoutGit(root, ['-c', `core.hooksPath=${devNull}`, ...args], {
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TEMPLATE_DIR: '',
  });
}

function u8(value: number): Buffer {
  return Buffer.from([value & 0xff]);
}

function u32LE(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value >>> 0, 0);
  return buf;
}

function u64LE(value: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value), 0);
  return buf;
}

function borshString(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u32LE(bytes.length), bytes]);
}

function pubkey(seed: number): PublicKey {
  return new PublicKey(Uint8Array.from({ length: 32 }, (_, index) => (seed + index) & 0xff));
}

function encodeExactResumeConfig(args: {
  admin: PublicKey;
  treasury: PublicKey;
  coreCollection: PublicKey;
  discountMerkleRoot: Buffer;
  dropSeed: Buffer;
  started?: boolean;
  minted?: number;
}): Buffer {
  const payload = Buffer.concat([
    Buffer.from(BOX_MINTER_CONFIG_DISCRIMINATOR),
    args.admin.toBuffer(),
    args.treasury.toBuffer(),
    args.coreCollection.toBuffer(),
    u64LE(100),
    u64LE(90),
    args.discountMerkleRoot,
    u32LE(15),
    u8(1),
    u8(0),
    u32LE(args.minted ?? 0),
    borshString('binder'),
    borshString('receipts'),
    borshString('https://cdn.lil.org/nft/card_nft_binder/json'),
    u8(args.started ? 1 : 0),
    u8(255),
    u8(1),
    borshString('binder'),
    u8(0),
    ...Array.from({ length: 9 }, () => u32LE(0)),
    args.dropSeed,
  ]);
  const data = Buffer.alloc(BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED);
  assert.ok(payload.length <= data.length);
  payload.copy(data);
  return data;
}

function exactResumeArgs(overrides: {
  data?: Buffer;
  symbol?: string;
} = {}) {
  const admin = pubkey(1);
  const treasury = pubkey(2);
  const coreCollection = pubkey(3);
  const discountMerkleRoot = Buffer.alloc(32, 7);
  const dropSeed = Buffer.alloc(32, 9);
  return {
    data:
      overrides.data ??
      encodeExactResumeConfig({
        admin,
        treasury,
        coreCollection,
        discountMerkleRoot,
        dropSeed,
      }),
    admin,
    treasury,
    coreCollection,
    priceLamports: 100n,
    discountPriceLamports: 90n,
    discountMintsPerWallet: 1,
    discountMerkleRoot,
    maxSupply: 15,
    itemsPerBox: 0,
    maxPerTx: 1,
    namePrefix: 'binder',
    figureNamePrefix: 'binder',
    symbol: overrides.symbol ?? 'receipts',
    metadataBase: 'https://cdn.lil.org/nft/card_nft_binder/json',
    dropSeed,
  };
}

test('deploy config decoding preserves its size error and ownership-gated discriminator policy', () => {
  assert.throws(
    () =>
      decodeBoxMinterConfigForDeployPreflight(
        Buffer.alloc(BOX_MINTER_CONFIG_ACCOUNT_SIZE_ITEMS - 1),
      ),
    new RegExp(
      `expected config account size >= ${BOX_MINTER_CONFIG_ACCOUNT_SIZE_ITEMS} bytes`,
    ),
  );

  const decoded = decodeBoxMinterConfigForDeployPreflight(
    Buffer.alloc(BOX_MINTER_CONFIG_ACCOUNT_SIZE_ITEMS),
  );
  assert.equal(decoded.itemsPerBox, 0);
  assert.equal(decoded.admin.toBase58(), PublicKey.default.toBase58());
});

test('exact resume accepts only an identical unstarted zero-mint config', () => {
  const expected = exactResumeArgs();
  assert.doesNotThrow(() => assertExistingConfigMatchesResume(expected));
  assert.throws(
    () =>
      assertExistingConfigMatchesResume({
        ...expected,
        symbol: 'different',
      }),
    /symbol differ/,
  );
  assert.throws(
    () =>
      assertExistingConfigMatchesResume(
        exactResumeArgs({
          data: encodeExactResumeConfig({
            admin: expected.admin,
            treasury: expected.treasury,
            coreCollection: expected.coreCollection,
            discountMerkleRoot: expected.discountMerkleRoot,
            dropSeed: expected.dropSeed,
            started: true,
          }),
        }),
      ),
    /started differ/,
  );
  assert.throws(
    () =>
      assertExistingConfigMatchesResume(
        exactResumeArgs({
          data: encodeExactResumeConfig({
            admin: expected.admin,
            treasury: expected.treasury,
            coreCollection: expected.coreCollection,
            discountMerkleRoot: expected.discountMerkleRoot,
            dropSeed: expected.dropSeed,
            minted: 1,
          }),
        }),
      ),
    /minted differ/,
  );
});

function initializeInstructionArgs() {
  return {
    programId: pubkey(20),
    admin: pubkey(21),
    treasury: pubkey(22),
    coreCollection: pubkey(23),
    priceLamports: 69_000_000n,
    discountPriceLamports: 10_000_000n,
    discountMintsPerWallet: 1,
    discountMerkleRoot: Buffer.alloc(32, 7),
    maxSupply: 192,
    itemsPerBox: 1,
    maxPerTx: 15,
    namePrefix: 'pack',
    figureNamePrefix: 'card',
    symbol: 'clear',
    metadataBase: 'https://cdn.lil.org/nft/clear_cards/json',
    dropSeed: Buffer.alloc(32, 9),
  };
}

test('split initialize preserves legacy accounts and appends exact routing args', () => {
  const args = initializeInstructionArgs();
  const mintProceeds = [
    { address: pubkey(31), percentage: 70 },
    { address: pubkey(32), percentage: 20 },
    { address: pubkey(33), percentage: 10 },
  ];
  const legacy = buildInitializeIx(args);
  const split = buildInitializeSplitPaymentsV1Ix({ ...args, mintProceeds });

  assert.deepEqual(split.keys, legacy.keys);
  assert.deepEqual(split.data.subarray(0, 8), IX_INITIALIZE_SPLIT_PAYMENTS_V1);
  assert.deepEqual(
    split.data.subarray(8, legacy.data.length),
    legacy.data.subarray(8),
  );
  assert.equal(split.data.length, legacy.data.length + 100);
  let offset = legacy.data.length;
  assert.equal(split.data[offset], 3);
  offset += 1;
  for (const recipient of mintProceeds) {
    assert.deepEqual(
      split.data.subarray(offset, offset + 32),
      recipient.address.toBuffer(),
    );
    offset += 32;
  }
  assert.deepEqual(split.data.subarray(offset, offset + 3), Buffer.from([70, 20, 10]));
});

test('split initialize zeroes the unused third recipient slot', () => {
  const args = initializeInstructionArgs();
  const split = buildInitializeSplitPaymentsV1Ix({
    ...args,
    mintProceeds: [
      { address: pubkey(31), percentage: 70 },
      { address: pubkey(32), percentage: 30 },
    ],
  });
  const routingOffset = buildInitializeIx(args).data.length;
  assert.equal(split.data[routingOffset], 2);
  assert.deepEqual(
    split.data.subarray(routingOffset + 65, routingOffset + 97),
    PublicKey.default.toBuffer(),
  );
  assert.deepEqual(
    split.data.subarray(routingOffset + 97, routingOffset + 100),
    Buffer.from([70, 30, 0]),
  );
});

test('split initialize rejects a default delivery receiver before encoding', () => {
  assert.throws(
    () =>
      buildInitializeSplitPaymentsV1Ix({
        ...initializeInstructionArgs(),
        treasury: PublicKey.default,
        mintProceeds: [
          { address: pubkey(31), percentage: 70 },
          { address: pubkey(32), percentage: 30 },
        ],
      }),
    /delivery receiver must not be the default address/,
  );
});

test('split capability instruction is the no-account Anchor discriminator', () => {
  const programId = pubkey(44);
  const instruction = buildSplitPaymentsV1CapabilityIx(programId);
  assert.equal(instruction.programId.toBase58(), programId.toBase58());
  assert.deepEqual(instruction.keys, []);
  assert.deepEqual(instruction.data, IX_SPLIT_PAYMENTS_V1_CAPABILITY);
});

test('split resume requires the exact immutable routing tail', () => {
  const expected = exactResumeArgs();
  const mintProceeds = [
    { address: pubkey(41), percentage: 70 },
    { address: pubkey(42), percentage: 20 },
    { address: pubkey(43), percentage: 10 },
  ];
  const splitData = Buffer.alloc(BOX_MINTER_CONFIG_ACCOUNT_SIZE_SPLIT_PAYMENTS_V1);
  expected.data.copy(splitData);
  let offset = BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED;
  Buffer.from(BOX_MINTER_SPLIT_PAYMENTS_V1_MAGIC).copy(splitData, offset);
  offset += BOX_MINTER_SPLIT_PAYMENTS_V1_MAGIC.length;
  splitData[offset] = BOX_MINTER_SPLIT_PAYMENTS_V1_VERSION;
  splitData[offset + 1] = mintProceeds.length;
  offset += 2;
  for (const recipient of mintProceeds) {
    recipient.address.toBuffer().copy(splitData, offset);
    offset += 32;
  }
  splitData.set(mintProceeds.map((recipient) => recipient.percentage), offset);

  assert.doesNotThrow(() =>
    assertExistingConfigMatchesResume({
      ...expected,
      data: splitData,
      mintProceeds,
    }),
  );
  assert.throws(
    () =>
      assertExistingConfigMatchesResume({
        ...expected,
        data: splitData,
        mintProceeds: mintProceeds.map((recipient, index) => ({
          ...recipient,
          percentage: index === 0 ? 69 : recipient.percentage,
        })),
      }),
    /paymentRouting differ/,
  );
});

test('collection royalty creators are parsed independently from payment routing', () => {
  const first = pubkey(50);
  const second = pubkey(51);
  const creators = parseCollectionRoyaltyCreators({
    properties: {
      creators: [
        { address: first.toBase58(), share: 60 },
        { address: second.toBase58(), share: 40 },
      ],
    },
  });
  assert.deepEqual(
    creators.map((creator) => ({
      address: creator.address.toBase58(),
      percentage: creator.percentage,
    })),
    [
      { address: first.toBase58(), percentage: 60 },
      { address: second.toBase58(), percentage: 40 },
    ],
  );
  assert.doesNotThrow(() =>
    assertCollectionRoyaltyCreatorsUnchanged(creators, [
      { address: first, percentage: 60 },
      { address: second, percentage: 40 },
    ]),
  );
  assert.throws(
    () => assertCollectionRoyaltyCreatorsUnchanged(creators, [...creators].reverse()),
    /changed during deployment/,
  );
  assert.throws(
    () =>
      assertCollectionRoyaltyCreatorsUnchanged(creators, [
        { address: first, percentage: 59 },
        { address: second, percentage: 41 },
      ]),
    /changed during deployment/,
  );
  assert.throws(
    () =>
      parseCollectionRoyaltyCreators({
        properties: {
          creators: [
            { address: first.toBase58(), share: 60 },
            { address: first.toBase58(), share: 40 },
          ],
        },
      }),
    /duplicate address/,
  );
  assert.throws(
    () =>
      parseCollectionRoyaltyCreators({
        properties: {
          creators: [{ address: first.toBase58(), share: 99 }],
        },
      }),
    /must total 100/,
  );
});

test('MPL Core collection creation preserves its wire format and account order', () => {
  const inputs = {
    collection: pubkey(56),
    updateAuthority: pubkey(57),
    updateDelegates: [pubkey(61), pubkey(58), pubkey(61)],
    payer: pubkey(59),
    systemProgram: pubkey(60),
    name: 'collection',
    uri: 'https://assets.example.com/collection.json',
    royaltiesBps: 500,
    royaltiesCreators: [
      { address: pubkey(54), percentage: 60 },
      { address: pubkey(55), percentage: 40 },
    ],
  };
  const beforeAuthority =
    '150a000000636f6c6c656374696f6e2a00000068747470733a2f2f6173736574732e6578616d706c652e636f6d2f' +
    '636f6c6c656374696f6e2e6a736f6e010300000000f40102000000363738393a3b3c3d3e3f404142434445464748' +
    '494a4b4c4d4e4f5051525354553c3738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455562800';
  const afterAuthority =
    '0f0004020000003d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c' +
    '3a3b3c3d3e3f404142434445464748494a4b4c4d4e4f50515253545556575859000100000000';
  const instruction = buildCreateMplCoreCollectionV2Ix(inputs);
  assert.equal(instruction.programId.toBase58(), 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
  assert.deepEqual(instruction.keys, [
    { pubkey: inputs.collection, isSigner: true, isWritable: true },
    { pubkey: inputs.updateAuthority, isSigner: false, isWritable: false },
    { pubkey: inputs.payer, isSigner: true, isWritable: true },
    { pubkey: inputs.systemProgram, isSigner: false, isWritable: false },
  ]);
  assert.equal(instruction.data.toString('hex'), beforeAuthority +
    '01033b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a' + afterAuthority);
  const withoutAuthority = buildCreateMplCoreCollectionV2Ix({ ...inputs, royaltiesAuthority: null });
  assert.equal(withoutAuthority.data.toString('hex'), beforeAuthority + '00' + afterAuthority);
});

test('receipt pool tree decoder reads Bubblegum V2 capacity and mint state', () => {
  const creator = pubkey(44);
  const authority = pubkey(45);
  const merkleTreeData = Buffer.alloc(56);
  merkleTreeData[0] = 1;
  merkleTreeData[1] = 0;
  merkleTreeData.writeUInt32LE(64, 2);
  merkleTreeData.writeUInt32LE(14, 6);
  authority.toBuffer().copy(merkleTreeData, 10);
  const treeConfigData = Buffer.alloc(96);
  Buffer.from([122, 245, 175, 248, 171, 34, 0, 207]).copy(
    treeConfigData,
  );
  creator.toBuffer().copy(treeConfigData, 8);
  creator.toBuffer().copy(treeConfigData, 40);
  treeConfigData.writeBigUInt64LE(16_384n, 72);
  treeConfigData.writeBigUInt64LE(15n, 80);
  treeConfigData[88] = 0;
  treeConfigData[90] = 1;

  const decoded = decodeReceiptTreeState({
    merkleTreeData,
    treeConfigData,
  });
  assert.equal(decoded.maxDepth, 14);
  assert.equal(decoded.maxBufferSize, 64);
  assert.equal(decoded.authority.toBase58(), authority.toBase58());
  assert.equal(decoded.creator.toBase58(), creator.toBase58());
  assert.equal(decoded.delegate.toBase58(), creator.toBase58());
  assert.equal(decoded.totalCapacity, 16_384);
  assert.equal(decoded.numMinted, 15);
  assert.equal(decoded.isPublic, false);
  assert.equal(decoded.version, 1);
});

test('receipt pool validation rejects registry drift before RPC and uses the requested commitment', async () => {
  const solanaCluster = 'devnet';
  const spec = requireReceiptPoolSpec(MONS_SHOP_RECEIPTS_POOL_ID);
  const deployment = RECEIPT_POOL_DEPLOYMENTS[`${solanaCluster}:${spec.receiptPoolId}`];
  const commitments: Array<Commitment | undefined> = [];
  const read = (addresses: PublicKey[], config: { commitment?: Commitment }) => {
    assert.equal(addresses[0].toBase58(), deployment.collectionMint);
    assert.equal(addresses[1].toBase58(), deployment.receiptsMerkleTree);
    commitments.push(config.commitment);
    return [null, null, null];
  };
  const connection = {
    getMultipleAccountsInfo: read,
    getMultipleAccountsInfoAndContext: (keys: PublicKey[], options: { commitment?: Commitment; minContextSlot: number }) => {
      assert.equal(options.minContextSlot, 42);
      return { context: { slot: 42 }, value: read(keys, options) };
    },
  } as unknown as Connection;

  const args = { connection, deployment, solanaCluster, spec } as const;
  for (const field of ['authority', 'royaltiesBasisPoints', 'receiptsTreeCanopyDepth'] as const) {
    const value = deployment[field];
    const changed = { ...deployment, [field]: typeof value === 'string' ? pubkey(52).toBase58() : value + 1 };
    await assert.rejects(validateReceiptPoolDeployment({ ...args, deployment: changed }), new RegExp(field));
  }
  assert.deepEqual(commitments, []);

  await assert.rejects(validateReceiptPoolDeployment(args), /Missing receipt pool collection/);
  await assert.rejects(validateReceiptPoolDeployment({ ...args, commitment: RECEIPT_POOL_FINALIZED_COMMITMENT, minContextSlot: 42 }),
    /Missing receipt pool collection/);
  assert.deepEqual(commitments, ['confirmed', 'finalized']);
});

function makeDiscountMerkleFinalizationFixture() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-proof-finalization-'));
  const root = Buffer.alloc(32, 7);
  const rootHex = root.toString('hex');
  const proofs = { [pubkey(90).toBase58()]: [] };
  return {
    rootDir,
    root,
    rootHex,
    proofs,
    payload: `${JSON.stringify({ root: rootHex, proofs }, null, 2)}\n`,
    filePath: path.join(rootDir, 'default.json'),
  };
}

function makeDeploymentCleanupRuntime() {
  type Event = 'exit' | 'SIGINT' | 'SIGTERM';
  const listeners = new Map<Event, Set<() => void>>();
  const exitCodes: number[] = [];
  const runtime = {
    once(event: Event, listener: () => void) {
      const eventListeners = listeners.get(event) || new Set();
      eventListeners.add(listener);
      listeners.set(event, eventListeners);
    },
    off(event: Event, listener: () => void) {
      listeners.get(event)?.delete(listener);
    },
    exit(code: number) {
      exitCodes.push(code);
    },
  };
  return {
    runtime,
    exitCodes,
    emit(event: Event) {
      const eventListeners = [...(listeners.get(event) || [])];
      listeners.delete(event);
      for (const listener of eventListeners) listener();
    },
    listenerCount(event: Event) {
      return listeners.get(event)?.size || 0;
    },
  };
}

type DeploymentRegistryTestDrop = DeploymentDropConfigSerialized;

function deploymentRegistryTestDrop(args: {
  dropId: string;
  programId: string;
  dropFamily?: DeploymentDropConfigSerialized['dropFamily'];
  metadataPathFormat?: 'legacy' | 'compact';
  discountMerkleRoot?: string;
}): DeploymentRegistryTestDrop {
  return {
    dropId: args.dropId,
    solanaCluster: 'devnet',
    dropFamily: args.dropFamily || 'default',
    collectionName: args.dropId,
    metadataBase: `https://assets.example.com/drops/${args.dropId}`,
    metadataPathFormat: args.metadataPathFormat || 'compact',
    treasury: pubkey(10).toBase58(),
    priceSol: 1,
    discountPriceSol: 0.5,
    discountMintsPerWallet: 1,
    discountMerkleRoot: args.discountMerkleRoot || '11'.repeat(32),
    maxSupply: 10,
    itemsPerBox: 1,
    maxPerTx: 5,
    namePrefix: 'box',
    figureNamePrefix: 'figure',
    symbol: 'mons',
    boxMinterProgramId: args.programId,
    boxMinterConfigPda: boxMinterConfigPda(
      new PublicKey(args.programId), createHash('sha256').update(args.dropId).digest(),
    ).toBase58(),
    collectionMint: pubkey(11).toBase58(),
    receiptsMerkleTree: pubkey(12).toBase58(),
    deliveryLookupTable: pubkey(13).toBase58(),
  };
}

function makeDeploymentRegistryFixture(
  drops: DeploymentRegistryTestDrop[],
) {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-deploy-registry-'));
  const registryPath = path.join(rootDir, 'shared', 'deployments.json');
  mkdirSync(path.dirname(registryPath), { recursive: true });
  const rows = Object.fromEntries(drops.map((drop) => [drop.dropId, drop]));
  writeFileSync(registryPath, deploymentRegistryFixture(rows));
  return { rootDir, registryPath };
}

async function captureRejection(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (err) {
    return err;
  }
  assert.fail('Expected promise to reject');
}

test('new-drop loading validates IDs before path traversal or module import', async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-new-drop-loader-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const configsDir = path.join(rootDir, 'scripts', 'newDrops');
  mkdirSync(configsDir, { recursive: true });
  writeFileSync(
    path.join(configsDir, 'constructor.ts'),
    "throw new Error('unsafe config module was imported');\n",
    'utf8',
  );

  for (const dropId of [
    'constructor',
    '../outside',
    'bad id',
    'a'.repeat(65),
  ]) {
    await assert.rejects(
      loadNewDropConfigById({ root: rootDir, dropId }),
      /Invalid requested dropId/,
      dropId,
    );
  }

  const boundaryDropId = `a${'b'.repeat(63)}`;
  writeFileSync(
    path.join(configsDir, `${boundaryDropId}.ts`),
    `export const NEW_DROP = {
      shared: {},
      deploy: {},
      onchain: { dropId: '${boundaryDropId}' },
    };\n`,
    'utf8',
  );
  const loaded = await loadNewDropConfigById({
    root: rootDir,
    dropId: boundaryDropId.toUpperCase(),
  });
  assert.equal(loaded.config.onchain.dropId, boundaryDropId);
  assert.equal(loaded.configPath, path.join(configsDir, `${boundaryDropId}.ts`));
});

test('new-drop loading rejects an unsafe configured ID after loading a safe file', async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-new-drop-config-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const configsDir = path.join(rootDir, 'scripts', 'newDrops');
  mkdirSync(configsDir, { recursive: true });
  writeFileSync(
    path.join(configsDir, 'safe_file.ts'),
    `export const NEW_DROP = {
      shared: {},
      deploy: {},
      onchain: { dropId: 'constructor' },
    };\n`,
    'utf8',
  );

  await assert.rejects(
    loadNewDropConfigById({ root: rootDir, dropId: 'safe_file' }),
    /Invalid NEW_DROP\.onchain\.dropId/,
  );
});

test('deploy discount Merkle preflight reuses an exact family dataset', async (t) => {
  const root = Buffer.alloc(32, 7);
  const rootHex = root.toString('hex');
  const proofs = { [pubkey(90).toBase58()]: [] };
  const programId = pubkey(1).toBase58();
  const fixture = makeDeploymentRegistryFixture([
    deploymentRegistryTestDrop({
      dropId: 'card_drop_existing',
      dropFamily: 'card_nft_2',
      programId,
      discountMerkleRoot: rootHex,
    }),
  ]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));
  const filePath = path.join(fixture.rootDir, 'src', 'drops', 'discountMerkles', 'card_nft_2.json');
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({ root: rootHex, proofs }, null, 2)}\n`, 'utf8');

  const result = await validateDiscountMerkleDatasetForDeploy({
    root: fixture.rootDir,
    dropId: 'card_drop_next',
    dropFamily: 'card_nft_2',
    merkleRoot: root,
    proofs,
  });

  assert.equal(result.filePath, filePath);
  assert.equal(result.fileName, 'card_nft_2.json');
});

test('deploy discount Merkle preflight rejects a family mapped to a different root', async (t) => {
  const fixture = makeDeploymentRegistryFixture([
    deploymentRegistryTestDrop({
      dropId: 'card_drop_existing',
      dropFamily: 'card_nft_2',
      programId: pubkey(1).toBase58(),
      discountMerkleRoot: '11'.repeat(32),
    }),
  ]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));

  await assert.rejects(
    validateDiscountMerkleDatasetForDeploy({
      root: fixture.rootDir,
      dropId: 'card_drop_next',
      dropFamily: 'card_nft_2',
      merkleRoot: Buffer.alloc(32, 0x22),
      proofs: {},
    }),
    /family card_nft_2 maps to conflicting roots/,
  );
});

test('disabled sentinel datasets can span families while preflight still rejects changed proofs', async t => {
  const rootHex = '66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925';
  const fixture = makeDeploymentRegistryFixture([deploymentRegistryTestDrop({
    dropId: 'binder_existing', dropFamily: 'card_nft_binder', programId: pubkey(1).toBase58(), discountMerkleRoot: rootHex,
  })]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));
  const proofs = { '11111111111111111111111111111111': [] };
  const input = { root: fixture.rootDir, dropId: 'mi_note_cards_devnet', dropFamily: 'mi_note_cards' as const,
    merkleRoot: Buffer.from(rootHex, 'hex'), proofs };
  const result = await validateDiscountMerkleDatasetForDeploy(input);
  assert.equal(result.fileName, 'mi_note_cards.json');
  mkdirSync(path.dirname(result.filePath), { recursive: true });
  writeFileSync(result.filePath, JSON.stringify({ root: rootHex, proofs }));
  await validateDiscountMerkleDatasetForDeploy(input);
  writeFileSync(result.filePath, JSON.stringify({ root: rootHex, proofs: { [pubkey(90).toBase58()]: [] } }));
  await assert.rejects(validateDiscountMerkleDatasetForDeploy(input), /conflicts with the generated dataset/);
});

test('reusable program revalidation accepts a same-program registry addition', async (t) => {
  const programId = pubkey(1).toBase58();
  const fixture = makeDeploymentRegistryFixture([
    deploymentRegistryTestDrop({ dropId: 'lineage_alpha', programId }),
    deploymentRegistryTestDrop({ dropId: 'lineage_beta', programId }),
  ]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));

  const result = await revalidateReusableProgramResolution({
    root: fixture.rootDir,
    solanaCluster: 'devnet',
    dropId: 'lineage_next',
    desiredMetadataPathFormat: 'compact',
    expected: { programId, source: 'pre-prompt registry' },
  });

  assert.equal(result.programId, programId);
});

test('reusable program revalidation requires a journal to resolve newly ambiguous automatic selection', async (t) => {
  const programA = pubkey(1).toBase58();
  const programB = pubkey(2).toBase58();
  const fixture = makeDeploymentRegistryFixture([
    deploymentRegistryTestDrop({ dropId: 'lineage_alpha', programId: programA }),
    deploymentRegistryTestDrop({ dropId: 'lineage_beta', programId: programB }),
  ]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));

  const args = {
    root: fixture.rootDir,
    solanaCluster: 'devnet',
    dropId: 'lineage_next',
    desiredMetadataPathFormat: 'compact',
    expected: { programId: programA, source: 'pre-prompt registry' },
  } as const;
  await assert.rejects(revalidateReusableProgramResolution(args), /reuseProgramId=true is ambiguous/);
  const resumed = await revalidateReusableProgramResolution({ ...args, journalProgramId: programA });
  assert.equal(resumed.programId, programA);
  await assert.rejects(
    revalidateReusableProgramResolution({ ...args, journalProgramId: programA, referenceDropId: 'missing' }),
    /reuseProgramIdFromDropId=missing did not match/,
  );
  await assert.rejects(
    revalidateReusableProgramResolution({ ...args, journalProgramId: programA, referenceDropId: 'lineage_beta' }),
    /Reusable program changed/,
  );
});

test('journal program must still have a compatible registry entry on the target cluster', async t => {
  const programId = pubkey(1).toBase58();
  const original = deploymentRegistryTestDrop({ dropId: 'original', programId });
  const other = deploymentRegistryTestDrop({ dropId: 'other', programId: pubkey(2).toBase58() });
  const { rootDir: root, registryPath } = makeDeploymentRegistryFixture([]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = {
    root, solanaCluster: 'devnet', dropId: 'lineage_next', desiredMetadataPathFormat: 'compact',
    journalProgramId: programId, expected: { programId, source: 'deployment journal' },
  } as const;
  for (const drops of [
    { other },
    { other, original: { ...original, solanaCluster: 'mainnet-beta' } },
    { other, original: { ...original, metadataPathFormat: 'legacy' } },
  ]) {
    writeFileSync(registryPath, deploymentRegistryFixture(drops));
    await assert.rejects(revalidateReusableProgramResolution(args), /from the deployment journal no longer matches/);
  }
  const legacy = deploymentRegistryTestDrop({ dropId: 'legacy', programId, metadataPathFormat: 'legacy' });
  writeFileSync(registryPath, deploymentRegistryFixture({ other, original, legacy }));
  await assert.rejects(revalidateReusableProgramResolution(args), /different layout/);
});

test('reusable program revalidation rejects an explicit reference rebound to another program', async (t) => {
  const programA = pubkey(1).toBase58();
  const programB = pubkey(2).toBase58();
  const fixture = makeDeploymentRegistryFixture([
    deploymentRegistryTestDrop({ dropId: 'lineage_reference', programId: programB }),
  ]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));

  await assert.rejects(
    revalidateReusableProgramResolution({
      root: fixture.rootDir,
      solanaCluster: 'devnet',
      dropId: 'lineage_next',
      desiredMetadataPathFormat: 'compact',
      referenceDropId: 'lineage_reference',
      expected: { programId: programA, source: 'lineage_reference before prompt' },
    }),
    new RegExp(`Reusable program selection changed[\\s\\S]*${programA}[\\s\\S]*${programB}[\\s\\S]*Rerun`),
  );
});

test('reusable program revalidation rejects a disappeared explicit reference', async (t) => {
  const programId = pubkey(1).toBase58();
  const fixture = makeDeploymentRegistryFixture([]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));

  await assert.rejects(
    revalidateReusableProgramResolution({
      root: fixture.rootDir,
      solanaCluster: 'devnet',
      dropId: 'lineage_next',
      desiredMetadataPathFormat: 'compact',
      referenceDropId: 'lineage_reference',
      expected: { programId, source: 'lineage_reference before prompt' },
    }),
    /reuseProgramIdFromDropId=lineage_reference did not match/,
  );
});

test('reusable program revalidation repeats metadata-format compatibility under lock', async (t) => {
  const programId = pubkey(1).toBase58();
  const fixture = makeDeploymentRegistryFixture([
    deploymentRegistryTestDrop({ dropId: 'compact_drop', programId }),
    deploymentRegistryTestDrop({
      dropId: 'legacy_drop',
      programId,
      metadataPathFormat: 'legacy',
    }),
  ]);
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));

  await assert.rejects(
    revalidateReusableProgramResolution({
      root: fixture.rootDir,
      solanaCluster: 'devnet',
      dropId: 'lineage_next',
      desiredMetadataPathFormat: 'compact',
      expected: { programId, source: 'pre-prompt registry' },
    }),
    /registry already maps that program id to a different layout/,
  );
});

test('deployment cleanup removes the temp keypair, releases the lock, and detaches handlers', (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-deployment-cleanup-'));
  const tempKeypairPath = path.join(rootDir, 'deployer.json');
  writeFileSync(tempKeypairPath, '[1,2,3]\n', 'utf8');
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const fakeProcess = makeDeploymentCleanupRuntime();
  let releaseCalls = 0;
  const deploymentCleanup = registerDeploymentCleanup({
    releaseDeploymentRegistryLock: () => {
      releaseCalls += 1;
      return true;
    },
    runtime: fakeProcess.runtime,
  });

  assert.equal(fakeProcess.listenerCount('exit'), 1);
  assert.equal(fakeProcess.listenerCount('SIGINT'), 1);
  assert.equal(fakeProcess.listenerCount('SIGTERM'), 1);
  deploymentCleanup.setTempKeypairPath(tempKeypairPath);

  assert.equal(deploymentCleanup.cleanup(), true);
  assert.equal(existsSync(tempKeypairPath), false);
  assert.equal(releaseCalls, 1);
  assert.equal(fakeProcess.listenerCount('exit'), 0);
  assert.equal(fakeProcess.listenerCount('SIGINT'), 0);
  assert.equal(fakeProcess.listenerCount('SIGTERM'), 0);
  assert.equal(deploymentCleanup.cleanup(), true);
  assert.equal(releaseCalls, 1);
});

test('deployment cleanup keeps the exit fallback attached to retry a failed lock release', () => {
  const fakeProcess = makeDeploymentCleanupRuntime();
  let releaseCalls = 0;
  const deploymentCleanup = registerDeploymentCleanup({
    releaseDeploymentRegistryLock: () => {
      releaseCalls += 1;
      return releaseCalls >= 2;
    },
    runtime: fakeProcess.runtime,
  });

  assert.equal(deploymentCleanup.cleanup(), false);
  assert.equal(fakeProcess.listenerCount('exit'), 1);
  fakeProcess.emit('exit');
  assert.equal(releaseCalls, 2);
  assert.equal(fakeProcess.listenerCount('exit'), 0);
  assert.equal(fakeProcess.listenerCount('SIGINT'), 0);
  assert.equal(fakeProcess.listenerCount('SIGTERM'), 0);
});

test('deployment cleanup releases the registry lock and reports a failed isolated-build cleanup before retrying', t => {
  const fakeProcess = makeDeploymentCleanupRuntime();
  const warnings: string[] = [];
  mockMethod(t, console, 'warn', message => { warnings.push(String(message)); });
  let cleanupCalls = 0;
  let releaseCalls = 0;
  const cleanup = registerDeploymentCleanup({
    runtime: fakeProcess.runtime,
    cleanupResources: () => {
      cleanupCalls += 1;
      if (cleanupCalls === 1) throw new Error('isolated workspace is busy');
    },
    releaseDeploymentRegistryLock: () => { releaseCalls += 1; return true; },
  });
  assert.equal(cleanup.cleanup(), false);
  assert.equal(releaseCalls, 1);
  assert.match(warnings[0], /temporary deployment resources: isolated workspace is busy/);
  assert.equal(fakeProcess.listenerCount('exit'), 1);
  fakeProcess.emit('exit');
  assert.equal(cleanupCalls, 2);
  assert.equal(releaseCalls, 2);
  assert.equal(fakeProcess.listenerCount('SIGTERM'), 0);
});

test('deployment cleanup still releases the lock when temp-keypair removal must be retried', (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-deployment-cleanup-retry-'));
  const tempKeypairPath = path.join(rootDir, 'deployer.json');
  mkdirSync(tempKeypairPath);
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const fakeProcess = makeDeploymentCleanupRuntime();
  let releaseCalls = 0;
  const deploymentCleanup = registerDeploymentCleanup({
    releaseDeploymentRegistryLock: () => {
      releaseCalls += 1;
      return true;
    },
    runtime: fakeProcess.runtime,
  });
  deploymentCleanup.setTempKeypairPath(tempKeypairPath);

  assert.equal(deploymentCleanup.cleanup(), false);
  assert.equal(releaseCalls, 1);
  assert.equal(fakeProcess.listenerCount('exit'), 1);

  rmSync(tempKeypairPath, { recursive: true, force: true });
  assert.equal(deploymentCleanup.cleanup(), true);
  assert.equal(releaseCalls, 2);
  assert.equal(fakeProcess.listenerCount('exit'), 0);
});

for (const [signal, status] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  test(`deployment cleanup preserves the ${signal} exit status`, () => {
    const fakeProcess = makeDeploymentCleanupRuntime();
    let releaseCalls = 0;
    registerDeploymentCleanup({
      releaseDeploymentRegistryLock: () => {
        releaseCalls += 1;
        return true;
      },
      runtime: fakeProcess.runtime,
    });

    fakeProcess.emit(signal);

    assert.deepEqual(fakeProcess.exitCodes, [status]);
    assert.equal(releaseCalls, 1);
    assert.equal(fakeProcess.listenerCount('exit'), 0);
    assert.equal(fakeProcess.listenerCount('SIGINT'), 0);
    assert.equal(fakeProcess.listenerCount('SIGTERM'), 0);
  });
}

test('discount Merkle finalization retains a new proof file after a successful registry commit', async (t) => {
  const fixture = makeDiscountMerkleFinalizationFixture();
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));

  const result = await finalizeDiscountMerkleAndDeploymentRegistry({
    ...fixture,
    commitRegistryChanges: async () => 'committed',
  });

  assert.equal(result, 'committed');
  assert.equal(readFileSync(fixture.filePath, 'utf8'), fixture.payload);
});

test('discount Merkle finalization preserves a newly created proof after registry commit failure', async (t) => {
  const fixture = makeDiscountMerkleFinalizationFixture();
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));
  const commitError = new Error('registry commit failed');

  const rejected = await captureRejection(() =>
    finalizeDiscountMerkleAndDeploymentRegistry({
      ...fixture,
      commitRegistryChanges: async () => {
        throw commitError;
      },
    }),
  );

  assert.strictEqual(rejected, commitError);
  assert.equal(readFileSync(fixture.filePath, 'utf8'), fixture.payload);
});

test('discount Merkle finalization preserves an already-persisted proof after registry commit failure', async (t) => {
  const fixture = makeDiscountMerkleFinalizationFixture();
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));
  const existingSource = JSON.stringify({ proofs: fixture.proofs, root: fixture.rootHex });
  writeFileSync(fixture.filePath, existingSource, 'utf8');
  const commitError = new Error('registry commit failed');

  const rejected = await captureRejection(() =>
    finalizeDiscountMerkleAndDeploymentRegistry({
      ...fixture,
      commitRegistryChanges: async () => {
        throw commitError;
      },
    }),
  );

  assert.strictEqual(rejected, commitError);
  assert.equal(readFileSync(fixture.filePath, 'utf8'), existingSource);
});

test('discount Merkle finalization rejects a conflicting pre-existing proof before registry mutation', async (t) => {
  const fixture = makeDiscountMerkleFinalizationFixture();
  t.after(() => rmSync(fixture.rootDir, { recursive: true, force: true }));
  const existingSource = JSON.stringify({
    root: fixture.rootHex,
    proofs: { [Object.keys(fixture.proofs)[0]]: ['00'.repeat(32)] },
  });
  writeFileSync(fixture.filePath, existingSource, 'utf8');
  let commitCalled = false;

  const rejected = await captureRejection(() =>
    finalizeDiscountMerkleAndDeploymentRegistry({
      ...fixture,
      commitRegistryChanges: async () => {
        commitCalled = true;
      },
    }),
  );

  assert.match(String(rejected), /conflicts with the generated dataset/);
  assert.equal(commitCalled, false);
  assert.equal(readFileSync(fixture.filePath, 'utf8'), existingSource);
});

test('canonical registry commit keeps durable bytes when verification reading fails', async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-registry-commit-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const registryPath = path.join(rootDir, 'deployments.json');
  const before = deploymentRegistryFixture({ before: true });
  const written = deploymentRegistryFixture({ after: true });
  writeFileSync(registryPath, before, 'utf8');
  const verificationError = new Error('verification read failed');
  let snapshotCalls = 0;

  const rejected = await captureRejection(() =>
    commitDeploymentRegistry(
      {
        registryPath,
        expectedSnapshot: { exists: true, content: before },
        expectedWrittenSnapshot: { exists: true, content: written },
      },
      {
        snapshot(filePath) {
          snapshotCalls += 1;
          if (snapshotCalls === 2) throw verificationError;
          return {
            exists: true,
            content: readFileSync(filePath, 'utf8'),
          };
        },
      },
    ),
  );

  assert.equal(
    isDeploymentRegistryPostCommitVerificationError(rejected),
    true,
  );
  assert.equal(
    rejected instanceof DeploymentRegistryPostCommitVerificationError,
    true,
  );
  assert.strictEqual(
    (rejected as DeploymentRegistryPostCommitVerificationError).cause,
    verificationError,
  );
  assert.equal(snapshotCalls, 2);
  assert.equal(readFileSync(registryPath, 'utf8'), written);
});

test('canonical registry verification preserves a concurrent post-write change', async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-registry-commit-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const registryPath = path.join(rootDir, 'deployments.json');
  const before = deploymentRegistryFixture({ before: true });
  const written = deploymentRegistryFixture({ after: true });
  const concurrent = deploymentRegistryFixture({ concurrent: true });
  writeFileSync(registryPath, before, 'utf8');
  let snapshotCalls = 0;

  const rejected = await captureRejection(() =>
    commitDeploymentRegistry(
      {
        registryPath,
        expectedSnapshot: { exists: true, content: before },
        expectedWrittenSnapshot: { exists: true, content: written },
      },
      {
        snapshot(filePath) {
          snapshotCalls += 1;
          if (snapshotCalls === 2) {
            writeFileSync(filePath, concurrent, 'utf8');
          }
          return {
            exists: true,
            content: readFileSync(filePath, 'utf8'),
          };
        },
      },
    ),
  );

  assert.equal(
    isDeploymentRegistryPostCommitVerificationError(rejected),
    true,
  );
  assert.equal(
    rejected instanceof DeploymentRegistryPostCommitVerificationError,
    true,
  );
  assert.match(
    String((rejected as DeploymentRegistryPostCommitVerificationError).cause),
    /write did not produce the prepared content/,
  );
  assert.equal(readFileSync(registryPath, 'utf8'), concurrent);
});

test('canonical registry commit rejects source drift before mutation', async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'mons-shop-registry-commit-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const registryPath = path.join(rootDir, 'deployments.json');
  const prepared = deploymentRegistryFixture({ prepared: true });
  const changed = deploymentRegistryFixture({ changed: true });
  writeFileSync(registryPath, changed, 'utf8');

  const rejected = await captureRejection(() =>
    commitDeploymentRegistry({
      registryPath,
      expectedSnapshot: { exists: true, content: prepared },
      expectedWrittenSnapshot: {
        exists: true,
        content: deploymentRegistryFixture({ after: true }),
      },
    }),
  );

  assert.match(
    String(rejected),
    /Canonical deployment registry changed after it was prepared/,
  );
  assert.equal(
    isDeploymentRegistryPostCommitVerificationError(rejected),
    false,
  );
  assert.equal(readFileSync(registryPath, 'utf8'), changed);
});

function encodePluginAuthority(kind: number, address?: PublicKey): Buffer {
  return kind === 3 ? Buffer.concat([u8(kind), (address || pubkey(240)).toBuffer()]) : u8(kind);
}

function encodeCollectionWithUpdateDelegates(args: {
  delegates?: PublicKey[];
  includeUpdateDelegatePlugin?: boolean;
  pluginAuthorityKind?: number;
  pluginAuthorityAddress?: PublicKey;
}): Buffer {
  const base = Buffer.concat([
    u8(5), // CollectionV1
    pubkey(1).toBuffer(), // update authority
    borshString('Test Collection'),
    borshString('https://assets.example.com/collection.json'),
    u32LE(0), // numMinted
    u32LE(0), // currentSize
  ]);

  if (args.includeUpdateDelegatePlugin === false) {
    return base;
  }

  const delegates = args.delegates || [];
  const pluginData = Buffer.concat([u8(4), u32LE(delegates.length), ...delegates.map((delegate) => delegate.toBuffer())]);
  const pluginOffset = base.length + 9;
  const registryOffset = pluginOffset + pluginData.length;
  const registryRecord = Buffer.concat([
    u8(4), // UpdateDelegate plugin type
    encodePluginAuthority(args.pluginAuthorityKind ?? 2, args.pluginAuthorityAddress),
    u64LE(pluginOffset),
  ]);
  const pluginHeader = Buffer.concat([u8(3), u64LE(registryOffset)]);
  const registry = Buffer.concat([u8(4), u32LE(1), registryRecord]);

  return Buffer.concat([base, pluginHeader, pluginData, registry]);
}

test('decodeMplCoreCollectionUpdateDelegates decodes UpdateDelegate entries', () => {
  const configPda = pubkey(10);
  const admin = pubkey(30);
  const data = encodeCollectionWithUpdateDelegates({ delegates: [configPda, admin] });

  const decoded = decodeMplCoreCollectionUpdateDelegates(data);

  assert.ok(decoded);
  assert.equal(decoded.authorityKind, 2);
  assert.deepEqual(
    decoded.delegates.map((delegate) => delegate.toBase58()),
    [configPda.toBase58(), admin.toBase58()],
  );
});

test('assertMplCoreCollectionHasUpdateDelegates rejects missing delegates', () => {
  const configPda = pubkey(10);
  const admin = pubkey(30);
  const data = encodeCollectionWithUpdateDelegates({ delegates: [admin] });

  assert.throws(
    () =>
      assertMplCoreCollectionHasUpdateDelegates({
        data,
        collection: pubkey(50),
        requiredDelegates: [configPda, admin],
      }),
    /Core collection UpdateDelegate missing required delegate/,
  );
});

test('assertMplCoreCollectionHasUpdateDelegates rejects missing UpdateDelegate plugin', () => {
  assert.throws(
    () =>
      assertMplCoreCollectionHasUpdateDelegates({
        data: encodeCollectionWithUpdateDelegates({ includeUpdateDelegatePlugin: false }),
        collection: pubkey(50),
        requiredDelegates: [pubkey(10), pubkey(30)],
      }),
    /Missing\/undecodable UpdateDelegate plugin/,
  );
});

test('assertMplCoreCollectionHasUpdateDelegates rejects externally controlled UpdateDelegate plugin', () => {
  const configPda = pubkey(10);
  const admin = pubkey(30);
  const externalAuthority = pubkey(80);
  const data = encodeCollectionWithUpdateDelegates({
    delegates: [configPda, admin],
    pluginAuthorityKind: 3,
    pluginAuthorityAddress: externalAuthority,
  });

  assert.throws(
    () =>
      assertMplCoreCollectionHasUpdateDelegates({
        data,
        collection: pubkey(50),
        requiredDelegates: [configPda, admin],
      }),
    /UpdateDelegate plugin authority mismatch/,
  );
});

test('shared receipt pool collection forbids config PDA delegates', () => {
  const authority = pubkey(30);
  const configPda = pubkey(10);
  assert.doesNotThrow(() =>
    assertReceiptPoolCollectionUpdateDelegatePolicy({
      data: encodeCollectionWithUpdateDelegates({
        delegates: [authority],
      }),
      authority,
    }),
  );
  assert.throws(
    () =>
      assertReceiptPoolCollectionUpdateDelegatePolicy({
        data: encodeCollectionWithUpdateDelegates({
          delegates: [authority, configPda],
        }),
        authority,
      }),
    /delegate only to its fixed authority/,
  );
});

test('formatFreshProgramKeypairNotice warns to back up non-git fresh shared program keypair', () => {
  const notice = formatFreshProgramKeypairNotice({
    programId: 'Program1111111111111111111111111111111111111',
    programKeypairPath: 'onchain/target/deploy/box_minter-keypair.json',
    backupPath: 'onchain/target/deploy/box_minter-keypair.bak.json',
  });

  assert.match(notice, /FRESH SHARED PROGRAM KEYPAIR CREATED/);
  assert.match(notice, /Program1111111111111111111111111111111111111/);
  assert.match(notice, /Keypair path: .*onchain\/target\/deploy\/box_minter-keypair\.json/);
  assert.match(notice, /Back up this keypair file immediately/);
  assert.match(notice, /not tracked by git/);
  assert.match(notice, /Previous keypair backup: .*onchain\/target\/deploy\/box_minter-keypair\.bak\.json/);
});

test('registry preflight rejects invalid candidates before a delivery lookup table exists', () => {
  const registry = { drops: {}, tombstones: {}, receiptPools: RECEIPT_POOL_DEPLOYMENTS, sourceContent: '' };
  const drop = { ...DEPLOYMENT_DROPS.card_nft_binder_devnet, deliveryLookupTable: '' };
  const missingName = { ...drop };
  delete missingName.displayName;
  assert.throws(() => prepareDeploymentRegistry(registry, missingName), /displayName/);
  assert.throws(() => prepareDeploymentRegistry(registry, { ...drop, namePrefix: ' item' }), /namePrefix/);
  assert.throws(() => prepareDeploymentRegistry(registry, { ...drop, receiptsMerkleTree: pubkey(91).toBase58() }),
    /does not match receipt pool/);
  const written = JSON.parse(prepareDeploymentRegistry(registry, drop).content);
  assert.deepEqual(written.drops[drop.dropId], drop);
  assert.deepEqual(written.receiptPools, registry.receiptPools);
  assert.deepEqual(registry.drops, {});
  assert.equal(drop.deliveryLookupTable, '');
});

test('new drop preflight checks initializer limits without rejecting historical rows', () => {
  const programId = pubkey(75).toBase58();
  const candidate = deploymentRegistryTestDrop({ dropId: 'candidate', programId });
  const previous = deploymentRegistryTestDrop({ dropId: 'previous', programId });
  previous.maxPerTx = 16;
  const registry = { drops: { previous }, tombstones: {}, receiptPools: {}, sourceContent: '' };
  assert.doesNotThrow(() => prepareDeploymentRegistry(registry, candidate));
  for (const [change, error] of [
    [{ maxPerTx: 16 }, /maxPerTx/],
    [{ priceSol: 0, discountPriceSol: 0 }, /priceSol/],
    [{ namePrefix: '123456789' }, /namePrefix/],
  ] as const) {
    assert.throws(() => prepareDeploymentRegistry(registry, { ...candidate, ...change }), error);
  }
});

test('funded deployment preserves unrelated edits and writes the confirmed lookup table', async t => {
  const programId = pubkey(75).toBase58();
  const sibling = deploymentRegistryTestDrop({ dropId: 'sibling', programId });
  const { rootDir: root, registryPath } = makeDeploymentRegistryFixture([sibling]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockedRegistry = await readDeploymentDropRegistry(registryPath);
  const drop = { ...deploymentRegistryTestDrop({ dropId: 'funded', programId }), deliveryLookupTable: '' };
  prepareDeploymentRegistry(lockedRegistry, drop);

  const edited = { ...sibling, forceSoldOut: true };
  const other = deploymentRegistryTestDrop({ dropId: 'other', programId: pubkey(74).toBase58() });
  writeFileSync(registryPath, deploymentRegistryFixture({ sibling: edited, other }));
  const lookupTable = pubkey(92);
  const args = { root, lockedRegistry, drop, lookupTable, reuse: { referenceDropId: sibling.dropId } };
  assert.equal(await commitFundedDeployment(args), registryPath);
  const written = readFileSync(registryPath, 'utf8');
  assert.deepEqual(JSON.parse(written).drops, {
    sibling: edited, other, funded: { ...drop, deliveryLookupTable: lookupTable.toBase58() },
  });
  await assert.rejects(commitFundedDeployment(args), /already contains funded/);
  assert.equal(readFileSync(registryPath, 'utf8'), written);
});

test('funded automatic reuse tolerates another program only if the funded program remains eligible', async t => {
  const programId = pubkey(75).toBase58();
  const sibling = deploymentRegistryTestDrop({ dropId: 'sibling', programId });
  const other = deploymentRegistryTestDrop({ dropId: 'other', programId: pubkey(74).toBase58() });
  const { rootDir: root, registryPath } = makeDeploymentRegistryFixture([sibling]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockedRegistry = await readDeploymentDropRegistry(registryPath);
  const drop = deploymentRegistryTestDrop({ dropId: 'funded', programId });
  const args = { root, lockedRegistry, drop, lookupTable: pubkey(92), reuse: {} };
  const missing = deploymentRegistryFixture({ other });
  writeFileSync(registryPath, missing);
  await assert.rejects(commitFundedDeployment(args), /deployment journal/);
  assert.equal(readFileSync(registryPath, 'utf8'), missing);
  writeFileSync(registryPath, deploymentRegistryFixture({ other, sibling }));
  await commitFundedDeployment(args);
  assert.deepEqual(JSON.parse(readFileSync(registryPath, 'utf8')).drops, {
    other, sibling, funded: { ...drop, deliveryLookupTable: args.lookupTable.toBase58() },
  });
});

test('funded deployment refuses changed program, discount, and config identities', async t => {
  const programId = pubkey(75).toBase58();
  const sibling = deploymentRegistryTestDrop({ dropId: 'sibling', programId });
  const { rootDir: root, registryPath } = makeDeploymentRegistryFixture([sibling]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockedRegistry = await readDeploymentDropRegistry(registryPath);
  const drop = deploymentRegistryTestDrop({ dropId: 'funded', programId });
  const args = { root, lockedRegistry, drop, lookupTable: pubkey(92), reuse: { referenceDropId: sibling.dropId } };
  for (const [change, error] of [
    [{ boxMinterProgramId: pubkey(74).toBase58() }, /Reusable program changed/],
    [{ metadataPathFormat: 'legacy' }, /different layout/],
    [{ discountMerkleRoot: '22'.repeat(32) }, /conflicting roots/],
    [{ boxMinterConfigPda: drop.boxMinterConfigPda }, /config PDA collision/],
  ] as const) {
    const edited = deploymentRegistryFixture({ sibling: { ...sibling, ...change } });
    writeFileSync(registryPath, edited);
    await assert.rejects(commitFundedDeployment(args), error);
    assert.equal(readFileSync(registryPath, 'utf8'), edited);
  }
});

test('funded deployment rejects changed receipt pool identity or reservations', async t => {
  const { rootDir: root, registryPath } = makeDeploymentRegistryFixture([]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const drop = DEPLOYMENT_DROPS.card_nft_binder_devnet;
  const key = `devnet:${drop.receiptPoolId}`;
  const pool = RECEIPT_POOL_DEPLOYMENTS[key];
  writeFileSync(registryPath, deploymentRegistryFixture({}, { [key]: pool }));
  const lockedRegistry = await readDeploymentDropRegistry(registryPath);
  const args = { root, lockedRegistry, drop, lookupTable: pubkey(92), reuse: null };
  const other = { ...drop, dropId: 'other', metadataBase: 'https://example.com/other', boxMinterConfigPda: pubkey(82).toBase58() };
  for (const edited of [
    deploymentRegistryFixture({}, { [key]: { ...pool, authority: pubkey(83).toBase58() } }),
    deploymentRegistryFixture({ other }, { [key]: pool }),
  ]) {
    writeFileSync(registryPath, edited);
    await assert.rejects(commitFundedDeployment(args), /reservations changed/);
    assert.equal(readFileSync(registryPath, 'utf8'), edited);
  }
});

test('pooled deployments reserve replacement receipts and recheck tree usage at registration', async t => {
  const { rootDir: root, registryPath } = makeDeploymentRegistryFixture([]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binder = DEPLOYMENT_DROPS.card_nft_binder;
  const drop = { ...binder, dropId: 'another_binder', metadataBase: 'https://example.com/new',
    boxMinterConfigPda: pubkey(83).toBase58(), deliveryLookupTable: '' };
  delete drop.receiptMaxId;
  const writeBinder = (receiptMaxId: number) => {
    const data = deploymentRegistryFixture({ [binder.dropId]: { ...binder, receiptMaxId } }, RECEIPT_POOL_DEPLOYMENTS);
    writeFileSync(registryPath, data);
    return data;
  };
  const original = writeBinder(22);
  const lockedRegistry = await readDeploymentDropRegistry(registryPath);
  const args = { root, lockedRegistry, drop, lookupTable: pubkey(92), reuse: null };
  await assert.rejects(commitFundedDeployment(args), /minted leaf count/);
  await assert.rejects(commitFundedDeployment({ ...args, readPoolMinted: async () => 23 }), /only 22 registered leaves/);
  assert.equal(readFileSync(registryPath, 'utf8'), original);
  const edited = writeBinder(23);
  await assert.rejects(commitFundedDeployment({ ...args, readPoolMinted: async () => 22 }), /reservations changed/);
  assert.equal(readFileSync(registryPath, 'utf8'), edited);
  writeBinder(22);
  await commitFundedDeployment({ ...args, readPoolMinted: async () => 22 });
  const result = await readDeploymentDropRegistry(registryPath);
  assert.equal(result.drops[binder.dropId].maxSupply, 15);
  assert.equal(result.drops[binder.dropId].receiptMaxId, 22);
  assert.equal(result.drops[drop.dropId].deliveryLookupTable, args.lookupTable.toBase58());
});

test('deployed drops retain their recorded Stripe prices', () => {
  assert.equal(DEPLOYMENT_DROPS.card_nft_2.stripeLiveUnitAmountCents, 4400);
  assert.equal(DEPLOYMENT_DROPS.little_swag_hoodies.stripeLiveUnitAmountCents, 21_900);
  assert.equal(DEPLOYMENT_DROPS.little_swag_hoodies.stripeCheckoutEnabled, true);
  assert.equal(DEPLOYMENT_DROPS.little_swag_hoodies_devnet.stripeCheckoutEnabled, true);
});

test('shared receipt pool capacity is aggregate and rejects untracked mints', () => {
  const existing = deploymentRegistryTestDrop({
    dropId: 'existing_receipt_drop',
    programId: pubkey(70).toBase58(),
  });
  existing.solanaCluster = 'devnet';
  existing.salesMode = 'stripe_receipt_only';
  existing.receiptPoolId = MONS_SHOP_RECEIPTS_POOL_ID;
  existing.metadataBase = 'https://assets.example.com/receipt-a';
  existing.maxSupply = 10;
  existing.itemsPerBox = 0;
  existing.maxPerTx = 1;

  assert.deepEqual(
    assertReceiptPoolCapacity({
      solanaCluster: 'devnet',
      receiptPoolId: MONS_SHOP_RECEIPTS_POOL_ID,
      metadataBase: 'https://assets.example.com/receipt-b',
      maxSupply: 15,
      treeMaxDepth: 14,
      existingDrops: { existing_receipt_drop: existing },
      onchainNumMinted: 10,
    }),
    { reservedLeaves: 25, capacity: 16_384 },
  );
  assert.throws(
    () =>
      assertReceiptPoolCapacity({
        solanaCluster: 'devnet',
        receiptPoolId: MONS_SHOP_RECEIPTS_POOL_ID,
        metadataBase: 'https://assets.example.com/receipt-b',
        maxSupply: 15,
        treeMaxDepth: 14,
        existingDrops: { existing_receipt_drop: existing },
        onchainNumMinted: 11,
      }),
    /minted leaves but only 10 registered leaves/,
  );
  assert.throws(
    () =>
      assertReceiptPoolCapacity({
        solanaCluster: 'devnet',
        receiptPoolId: MONS_SHOP_RECEIPTS_POOL_ID,
        metadataBase: existing.metadataBase,
        maxSupply: 1,
        treeMaxDepth: 14,
        existingDrops: { existing_receipt_drop: existing },
      }),
    /already has a drop using metadataBase/,
  );
});

test('receipt metadata preflight uses pool capacity above 10,000', async () => {
  let fetched = 0;
  await assertReceiptMetadataRange({
    metadataBase: 'https://assets.example.com/large-receipt-drop',
    maxSupply: 10_001,
    treeCapacity: 16_384,
    fetchImpl: async (input) => {
      fetched += 1;
      const match = /\/rb(\d+)\.json$/.exec(String(input));
      assert.ok(match);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: Number(match[1]),
          name: `Receipt ${match[1]}`,
          image: 'https://assets.example.com/receipt.webp',
        }),
      } as Response;
    },
  });
  assert.equal(fetched, 10_001);

  await assert.rejects(
    () =>
      assertReceiptMetadataRange({
        metadataBase: 'https://assets.example.com/oversized-receipt-drop',
        maxSupply: 16_385,
        treeCapacity: 16_384,
        fetchImpl: async () => {
          throw new Error('fetch must not run');
        },
      }),
    /expected an integer in 1\.\.16384/,
  );
});

test('receipt metadata preflight limits request concurrency to 16', async () => {
  let active = 0;
  let maxActive = 0;
  await assertReceiptMetadataRange({
    metadataBase: 'https://assets.example.com/concurrent-receipt-drop',
    maxSupply: 40,
    treeCapacity: 16_384,
    fetchImpl: async (input) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active -= 1;
      const match = /\/rb(\d+)\.json$/.exec(String(input));
      assert.ok(match);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: Number(match[1]),
          name: `Receipt ${match[1]}`,
          image: 'https://assets.example.com/receipt.webp',
        }),
      } as Response;
    },
  });
  assert.equal(maxActive, 16);
});

test('receipt pool deployment locks the pool through recovery and preserves conflicting journals', async t => {
  const { rootDir, registryPath } = makeDeploymentRegistryFixture([]);
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  fixtureGit(rootDir, 'init', '-q');
  const spec = requireReceiptPoolSpec(MONS_SHOP_RECEIPTS_POOL_ID);
  const key = `devnet:${spec.receiptPoolId}`;
  const deployment = RECEIPT_POOL_DEPLOYMENTS[key];
  writeFileSync(registryPath, deploymentRegistryFixture({}, { [key]: deployment }));
  const directory = path.join(rootDir, '.cache', 'receipt-pool-deployments');
  mkdirSync(directory, { recursive: true });
  const journalPath = path.join(directory, `devnet-${spec.receiptPoolId}.json`);
  const source = JSON.stringify({
    version: 1, solanaCluster: 'devnet', receiptPoolId: spec.receiptPoolId,
    collectionMint: pubkey(7).toBase58(), receiptsMerkleTree: deployment.receiptsMerkleTree,
    blockhash: 'blockhash', transactionSignature: 'signature', lastValidBlockHeight: 20,
  });
  writeFileSync(journalPath, source);

  const genesis = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<void>();
  const genesisRead = mockMethod(t, Connection.prototype, 'getGenesisHash', async () => RECEIPT_POOL_CLUSTER_GENESIS_HASHES.devnet);
  genesisRead.mock.mockImplementationOnce(() => { entered.resolve(); return genesis.promise; });
  mockMethod(t, globalThis, 'fetch', async () => Response.json({
    name: spec.collectionName, symbol: spec.collectionSymbol,
    description: spec.collectionDescription, external_url: spec.collectionExternalUrl, image: spec.collectionImage,
    seller_fee_basis_points: spec.royaltiesBasisPoints,
    properties: { creators: [{ address: spec.royaltiesRecipient, share: 100 }] },
  }));
  mockMethod(t, Connection.prototype, 'getMultipleAccountsInfo', async addresses => addresses.map(() => ({ executable: true })));
  const run = () => runReceiptPoolDeployment(rootDir, spec.receiptPoolId, 'devnet');
  const first = run();
  try {
    await Promise.race([entered.promise, first]);
    await assert.rejects(run, /Another receipt pool deployment may be running/);
    assert.equal(genesisRead.mock.callCount(), 1);
    await assert.rejects(runReceiptPoolDeployment(rootDir, spec.receiptPoolId, 'mainnet-beta'), /genesis hash mismatch/);
  } finally {
    genesis.resolve(RECEIPT_POOL_CLUSTER_GENESIS_HASHES.devnet);
    await assert.rejects(first, /journal conflicts with the registered deployment/);
  }
  await assert.rejects(run, /journal conflicts with the registered deployment/);
  assert.equal(readFileSync(journalPath, 'utf8'), source);
});

function receiptPoolRegistryFixtures() {
  const key = `devnet:${MONS_SHOP_RECEIPTS_POOL_ID}`;
  const pool = RECEIPT_POOL_DEPLOYMENTS[key];
  return [
    ['shared/deployments.json', deploymentRegistryFixture({}, { [key]: pool })],
    ['shared/deploymentRegistry.ts', `export const RECEIPT_POOL_DEPLOYMENTS = { '${key}': ${JSON.stringify(pool)} };`],
  ] as const;
}

test('receipt pool deployments require the primary checkout and preserve linked checkout recovery state', async t => {
  const { rootDir: primary } = makeDeploymentRegistryFixture([]);
  const linked = mkdtempSync(path.join(tmpdir(), 'receipt-pool linked-'));
  t.after(() => rmSync(primary, { recursive: true, force: true }));
  t.after(() => rmSync(linked, { recursive: true, force: true }));
  const caller = mkdtempSync(path.join(tmpdir(), 'receipt-pool-caller-'));
  t.after(() => rmSync(caller, { recursive: true, force: true }));
  fixtureGit(caller, 'init', '-q');
  writeFileSync(path.join(caller, 'staged.txt'), 'pending work');
  fixtureGit(caller, 'add', 'staged.txt');
  const callerGitDir = path.join(caller, '.git');
  t.mock.property(process, 'env', { ...process.env, GIT_DIR: callerGitDir, GIT_COMMON_DIR: callerGitDir,
    GIT_WORK_TREE: caller, GIT_INDEX_FILE: path.join(callerGitDir, 'index') });
  const git = (...args: string[]) => fixtureGit(primary, ...args);
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  git('worktree', 'add', '--detach', '--no-checkout', linked);
  const genesis = mockMethod(t, Connection.prototype, 'getGenesisHash', async () => { throw new Error('reached RPC'); });
  const run = (checkout: string) => runReceiptPoolDeployment(checkout, MONS_SHOP_RECEIPTS_POOL_ID, 'devnet');
  await assert.rejects(run(linked), /from the primary checkout/);
  const oldDir = path.join(linked, '.cache', 'receipt-pool-deployments');
  assert.equal(existsSync(oldDir), false);
  mkdirSync(oldDir, { recursive: true });
  for (const ext of ['lock', 'json']) {
    const oldPath = path.join(oldDir, `devnet-${MONS_SHOP_RECEIPTS_POOL_ID}.${ext}`);
    writeFileSync(oldPath, 'existing operation');
    await assert.rejects(run(primary), /Linked checkout contains receipt pool recovery state/);
    assert.equal(readFileSync(oldPath, 'utf8'), 'existing operation');
    rmSync(oldPath);
  }
  mkdirSync(path.join(linked, 'shared'));
  for (const [registryFile, source] of receiptPoolRegistryFixtures()) {
    const linkedRegistry = path.join(linked, registryFile);
    writeFileSync(linkedRegistry, source);
    await assert.rejects(run(primary), /Linked checkout registry references/);
    assert.equal(readFileSync(linkedRegistry, 'utf8'), source);
    rmSync(linkedRegistry);
  }
  assert.equal(genesis.mock.callCount(), 0);
  writeFileSync(path.join(oldDir, `mainnet-beta-${MONS_SHOP_RECEIPTS_POOL_ID}.json`), 'another pool');
  await assert.rejects(run(primary), /reached RPC/);
  git('worktree', 'lock', '--reason', 'removable drive', linked);
  rmSync(linked, { recursive: true });
  await assert.rejects(run(primary), /Locked checkout is unavailable/);
  git('worktree', 'unlock', linked);
  await assert.rejects(run(primary), /reached RPC/);
  assert.equal(fixtureGit(caller, 'rev-list', '--all'), '');
  assert.equal(fixtureGit(caller, 'diff', '--cached', '--name-only'), 'staged.txt\n');
});

for (const [registryFile, source] of receiptPoolRegistryFixtures()) {
  test(`an unmaterialized ${registryFile} in a linked index or released branch prevents funding a duplicate pool`, async t => {
    const { rootDir: primary } = makeDeploymentRegistryFixture([]);
    const linked = mkdtempSync(path.join(tmpdir(), 'receipt-pool-history-'));
    t.after(() => rmSync(primary, { recursive: true, force: true }));
    t.after(() => rmSync(linked, { recursive: true, force: true }));
    fixtureGit(primary, 'init', '-q');
    fixtureGit(primary, 'config', 'user.name', 'Test');
    fixtureGit(primary, 'config', 'user.email', 'test@example.com');
    fixtureGit(primary, 'add', 'shared/deployments.json');
    fixtureGit(primary, 'commit', '-qm', 'fixture');
    fixtureGit(primary, 'worktree', 'add', '-q', '-b', 'released', linked);
    const registry = path.join(linked, registryFile);
    writeFileSync(registry, source);
    fixtureGit(linked, 'add', registryFile);
    rmSync(registry);
    const genesis = mockMethod(t, Connection.prototype, 'getGenesisHash', async () => { throw new Error('unexpected RPC'); });
    const run = () => runReceiptPoolDeployment(primary, MONS_SHOP_RECEIPTS_POOL_ID, 'devnet');
    await assert.rejects(run, /Git index references/);
    fixtureGit(linked, 'commit', '-qm', 'completed deployment');
    fixtureGit(linked, 'sparse-checkout', 'set', '--cone', 'scripts');
    assert.equal(existsSync(registry), false);
    await assert.rejects(run, /Git history references/);
    fixtureGit(primary, 'worktree', 'remove', '--force', linked);
    await assert.rejects(run, /Git history references/);
    assert.equal(genesis.mock.callCount(), 0);
  });
}

test('receipt pool completion survives branch changes and preserves a conflicting journal', async t => {
  const { rootDir: root } = makeDeploymentRegistryFixture([]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  fixtureGit(root, 'init', '-q');
  const deployment = RECEIPT_POOL_DEPLOYMENTS[`devnet:${MONS_SHOP_RECEIPTS_POOL_ID}`];
  const journalPath = path.join(root, 'pending.json');
  const finish = () => completeReceiptPoolJournal({ root, deployment, journalPath, finalize: async () => {} });
  writeFileSync(journalPath, 'pending');
  await finish();
  assert.equal(existsSync(journalPath), false);
  const file = path.join(root, '.operations', 'receipt-pool-deployments', `devnet-${MONS_SHOP_RECEIPTS_POOL_ID}.completed.json`);
  const original = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(original).collectionMint, deployment.collectionMint);
  await finish();
  const genesis = mockMethod(t, Connection.prototype, 'getGenesisHash', async () => { throw new Error('unexpected RPC'); });
  await assert.rejects(runReceiptPoolDeployment(root, MONS_SHOP_RECEIPTS_POOL_ID, 'devnet'), /verified completion record/);
  assert.equal(genesis.mock.callCount(), 0);
  writeFileSync(journalPath, 'pending');
  await assert.rejects(completeReceiptPoolJournal({ root, deployment: { ...deployment, collectionMint: pubkey(7).toBase58() },
    journalPath, finalize: async () => {} }), /conflicts/);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readFileSync(journalPath, 'utf8'), 'pending');
});

test('receipt pool retries require consistent signature, blockhash and finalized account reads', async t => {
  const connection = new Connection('https://fixture.example.com');
  const keys = receiptPoolAccountKeys(RECEIPT_POOL_DEPLOYMENTS[`devnet:${MONS_SHOP_RECEIPTS_POOL_ID}`]);
  const journal = { transactionSignature: 'saved', blockhash: 'original', lastValidBlockHeight: 20 };
  const recover = () => recoverAccountCreation(connection, keys, 'receipt pool', journal);
  let height = 20, slot = 42, hashSlot = 42, valid = false, present = 0, history = 0;
  mockMethod(t, connection, 'getEpochInfo', async () => ({ blockHeight: height, absoluteSlot: 42 }));
  mockMethod(t, connection, 'getSignatureStatuses', async (ids, options) => {
    assert.deepEqual(ids, [journal.transactionSignature]);
    assert.ok(options?.searchTransactionHistory);
    history++;
    return { context: { slot: hashSlot }, value: [null] };
  });
  mockMethod(t, connection, 'isBlockhashValid', async (hash, options) => {
    assert.equal(hash, journal.blockhash);
    assert.deepEqual(options, { commitment: 'finalized', minContextSlot: 42 });
    return { context: { slot: hashSlot }, value: valid };
  });
  mockMethod(t, connection, 'getMultipleAccountsInfoAndContext', async (addresses, options) => {
    assert.equal(addresses.length, 3);
    assert.equal(typeof options === 'object' && options.commitment, 'finalized');
    return { context: { slot }, value: addresses.map((_, i) => i < present ? {} : null) };
  });
  await assert.rejects(recover(), /unresolved/);
  height++;
  slot--;
  await assert.rejects(recover(), /stale/);
  slot++;
  valid = true;
  await assert.rejects(recover(), /unresolved/);
  valid = false;
  history = 0;
  assert.equal(await recover(), null);
  assert.equal(history, 2);
  hashSlot++;
  await assert.rejects(recover(), /stale/);
  present = 2;
  await assert.rejects(recover(), /Partial receipt pool/);
  present = 3;
  slot--;
  await assert.rejects(recover(), /stale/);
  slot++;
  assert.equal((await recover())?.slot, 42);
  const legacy = { slot: 41, confirmations: null, err: null };
  for (const status of [{ ...legacy, err: 'AccountInUse' }, { ...legacy, confirmations: -1 }, { ...legacy, slot: 43 }]) {
    mockMethod(t, connection, 'getSignatureStatuses', async () => ({ context: { slot: 43 }, value: [status] }));
    await assert.rejects(recover(), /signature history is invalid/);
  }
  mockMethod(t, connection, 'getSignatureStatuses', async () => {
    throw new SolanaJSONRPCError({ code: -32005, message: 'Node unhealthy' });
  });
  await assert.rejects(recover(), /Node unhealthy/);
  mockMethod(t, connection, 'getSignatureStatuses', async () => {
    throw new SolanaJSONRPCError({ code: -32011, message: 'History unavailable' });
  });
  assert.equal((await recover())?.accounts.length, 3);
  present = 0;
  await assert.rejects(recover(), /History unavailable/);
});

test('receipt pool deployment validates cluster identity and finalization before commit', async () => {
  assert.doesNotThrow(() =>
    assertReceiptPoolRpcGenesisHash({
      solanaCluster: 'devnet',
      genesisHash: RECEIPT_POOL_CLUSTER_GENESIS_HASHES.devnet,
    }),
  );
  assert.doesNotThrow(() =>
    assertReceiptPoolRpcGenesisHash({
      solanaCluster: 'mainnet-beta',
      genesisHash:
        RECEIPT_POOL_CLUSTER_GENESIS_HASHES['mainnet-beta'],
    }),
  );
  assert.throws(
    () =>
      assertReceiptPoolRpcGenesisHash({
        solanaCluster: 'devnet',
        genesisHash:
          RECEIPT_POOL_CLUSTER_GENESIS_HASHES['mainnet-beta'],
      }),
    /genesis hash mismatch/,
  );
  assert.throws(
    () =>
      assertReceiptPoolRpcGenesisHash({
        solanaCluster: 'mainnet-beta',
        genesisHash: 'unknown-genesis-hash',
      }),
    /genesis hash mismatch/,
  );
  assert.equal(RECEIPT_POOL_FINALIZED_COMMITMENT, 'finalized');

  const events: string[] = [];
  await assert.rejects(
    () =>
      completeReceiptPoolJournal({
        root: '/unused',
        deployment: RECEIPT_POOL_DEPLOYMENTS[`devnet:${MONS_SHOP_RECEIPTS_POOL_ID}`],
        journalPath: '/unused/receipt-pool-journal.json',
        finalize: async () => {
          events.push('finalize');
          throw new Error('finalization failed');
        },
        commit: async () => {
          events.push('commit');
        },
        removeJournal: () => {
          events.push('remove');
        },
      }),
    /finalization failed/,
  );
  assert.deepEqual(events, ['finalize']);
});

test('prepareStripeCheckoutConfig fails preflight for Stripe-enabled mainnet drops without live pricing', () => {
  assert.throws(
    () =>
      prepareStripeCheckoutConfig({
        solanaCluster: 'mainnet-beta',
        dropId: 'mainnet_card_drop',
        dropFamily: 'card_nft_2',
      }),
    /stripeLiveUnitAmountCents is required for Stripe-enabled mainnet drop mainnet_card_drop/,
  );
});
