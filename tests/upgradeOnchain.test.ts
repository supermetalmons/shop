import { SOLANA_LEGACY_RESTORATION_ADMIN } from '../scripts/shared/retiredDropImport.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import bs58 from 'bs58';
import { Keypair, PublicKey, SystemProgram, type Connection } from '@solana/web3.js';
import {
  assertImmutableArtifactUnchanged,
  assertPostUpgradeProgramIdentity,
  assertProgramBinaryFitsProgramData,
  assertProgramImageEquivalent,
  assertProgramSnapshotUnchanged,
  captureStableProgramSnapshot,
  expectedPaddedProgramImageSha256,
  programImagesAreEquivalent,
  type ProgramShowInfo,
} from '../scripts/shared/upgradeProgramSnapshot.ts';
import {
  assertResumeBufferComplete,
  assertResumeBufferConsumed,
  assertResumeBufferUnchanged,
  assertResumeSolanaCliVersion,
  inspectResumeBufferAccount,
  loadResumeBufferKeypair,
  runBufferWriteAttemptWithVerification,
} from '../scripts/shared/upgradeResumeBuffer.ts';
import {
  assertSupportedUpgradeTarget,
  assertUpgradeRpcGenesisHash,
  assertPendingRetiredImportsUnchanged,
  inspectSharedProgramConfigs,
  UPGRADE_CLUSTER_GENESIS_HASHES,
  UPGRADE_PROGRAM_TARGETS,
  type SharedProgramConfigAudit,
} from '../scripts/shared/upgradeConfigAudit.ts';
import {
  buildProgramDeployArgs,
  buildProgramDumpArgs,
  buildProgramShowArgs,
  buildProgramUpgradeArgs,
  buildProgramWriteBufferArgs,
  CommandCancellationController,
  CommandCancelledError,
  redactRpcDetailsInText,
  redactRpcUrl,
  runUpgradeCommand,
  shouldDeferUpgradeSignalExit,
  validateRpcUrl,
} from '../scripts/shared/upgradeCommandRunner.ts';
import {
  captureCoherentUpgradeGateState,
  postUpgradeConfigMinContextSlot,
  runAfterUnchangedUpgradeGate,
  runDeployAttemptWithVerification,
  type UpgradeGateState,
} from '../scripts/shared/upgradeGate.ts';
import {
  cleanupUpgradeResources,
  executeUpgrade,
  parseArgs,
  readProgramShow,
  writeVerifiedUpgradeAuthority,
} from '../scripts/upgrade-onchain.ts';
import { createPromptCancelledError } from '../scripts/shared/interactive.ts';
import {
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED,
  BOX_MINTER_CONFIG_ACCOUNT_SIZE_SPLIT_PAYMENTS_V1,
  BOX_MINTER_CONFIG_DISCRIMINATOR,
  BOX_MINTER_SPLIT_PAYMENTS_V1_MAGIC,
  BOX_MINTER_SPLIT_PAYMENTS_V1_VERSION,
} from '../shared/boxMinterConfigCodec.ts';
import { BOX_MINTER_CONFIG_SEED } from '../shared/boxMinterProtocol.ts';
import {
  BOX_MINTER_CONFIG_TOMBSTONES,
  DEPLOYMENT_DROPS,
  type DeploymentRegistryDrop,
  type PaymentRoutingConfig,
} from '../shared/deploymentRegistry.ts';
import {
  readDeploymentDropRegistry,
  renderDeploymentRegistryFileFromSource,
} from '../scripts/shared/deploymentRegistry.ts';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_SHARED_MINTER_PROGRAM } from '../shared/solanaLegacyRestoration.ts';

const REGISTRY_PATH = path.join(
  process.cwd(),
  'shared/deploymentRegistry.ts',
);
const DEVNET_PROGRAM_ID = new PublicKey(
  UPGRADE_PROGRAM_TARGETS.devnet.programId,
);
const TREASURY = 'AWmNR6t5g5zipT2NMkSPRBXxB9Th8LsZcJX71yNyzsgE';
const COLLECTION = 'AmzcjtuzXkSziYHRqmavPiTsbJveW13wiRhCTRnuheiq';
const THIRD_RECIPIENT = 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz';
const SPLIT_ROUTING = {
  mintProceeds: [
    { address: TREASURY, percentage: 70 },
    { address: COLLECTION, percentage: 20 },
    { address: THIRD_RECIPIENT, percentage: 10 },
  ],
  deliveryPaymentReceiver: COLLECTION,
} as const satisfies PaymentRoutingConfig;

type Route = {
  deliveryPaymentReceiver: string;
  mintProceeds: ReadonlyArray<{ address: string; percentage: number }>;
};

type ConfigFixture = {
  dropId: string;
  pda: PublicKey;
  bump: number;
  dropSeed: Buffer;
  collectionMint: string;
  route: Route;
  size: 376 | 488;
  source: 'active-registry' | 'tombstone';
};

function u32LE(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function u64LE(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function borshString(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([u32LE(bytes.length), bytes]);
}

function routeFromPaymentRouting(paymentRouting: PaymentRoutingConfig): Route {
  return {
    deliveryPaymentReceiver: paymentRouting.deliveryPaymentReceiver,
    mintProceeds: paymentRouting.mintProceeds.map((recipient) => ({
      address: recipient.address,
      percentage: recipient.percentage,
    })),
  };
}

function legacyRoute(treasury: string): Route {
  return {
    deliveryPaymentReceiver: treasury,
    mintProceeds: [{ address: treasury, percentage: 100 }],
  };
}

function activeFixture(drop: DeploymentRegistryDrop, programId = DEVNET_PROGRAM_ID): ConfigFixture {
  const dropSeed = createHash('sha256').update(drop.dropId).digest();
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from(BOX_MINTER_CONFIG_SEED), dropSeed],
    programId,
  );
  assert.equal(pda.toBase58(), drop.boxMinterConfigPda);
  return {
    dropId: drop.dropId,
    pda,
    bump,
    dropSeed,
    collectionMint: drop.collectionMint,
    route: drop.paymentRouting
      ? routeFromPaymentRouting(drop.paymentRouting)
      : legacyRoute(drop.treasury),
    size: drop.paymentRouting ? 488 : 376,
    source: 'active-registry',
  };
}

function devnetFixtures(): ConfigFixture[] {
  const active = Object.values(DEPLOYMENT_DROPS)
    .filter(
      (drop) =>
        drop.solanaCluster === 'devnet' &&
        drop.boxMinterProgramId === DEVNET_PROGRAM_ID.toBase58(),
    )
    .flatMap((drop) => [
      activeFixture(drop),
      ...(drop.operationsConfig ? [activeFixture({
        ...drop,
        dropId: drop.operationsConfig.configId,
        boxMinterConfigPda: drop.operationsConfig.boxMinterConfigPda,
        maxSupply: drop.operationsConfig.maxSupply,
        operationsConfig: undefined,
      })] : []),
    ]);
  const tombstones = Object.values(BOX_MINTER_CONFIG_TOMBSTONES)
    .filter(
      (tombstone) =>
        tombstone.solanaCluster === 'devnet' &&
        tombstone.boxMinterProgramId === DEVNET_PROGRAM_ID.toBase58(),
    )
    .map((tombstone): ConfigFixture => {
      const dropSeed = Buffer.from(tombstone.dropSeed, 'hex');
      const [pda, bump] = PublicKey.findProgramAddressSync(
        [Buffer.from(BOX_MINTER_CONFIG_SEED), dropSeed],
        DEVNET_PROGRAM_ID,
      );
      assert.equal(pda.toBase58(), tombstone.boxMinterConfigPda);
      return {
        dropId: tombstone.dropId,
        pda,
        bump,
        dropSeed,
        collectionMint: tombstone.collectionMint,
        route: tombstone.paymentRouting
          ? routeFromPaymentRouting(tombstone.paymentRouting)
          : legacyRoute(tombstone.treasury),
        size: tombstone.accountSize,
        source: 'tombstone',
      };
    });
  return [...active, ...tombstones].sort((left, right) =>
    left.dropId.localeCompare(right.dropId),
  );
}

function configData(
  fixture: ConfigFixture,
  overrides: { treasury?: string; collectionMint?: string } = {},
): Buffer {
  const treasury =
    overrides.treasury || fixture.route.deliveryPaymentReceiver;
  const collectionMint = overrides.collectionMint || fixture.collectionMint;
  const payload = Buffer.concat([
    Buffer.from(BOX_MINTER_CONFIG_DISCRIMINATOR),
    PublicKey.default.toBuffer(),
    new PublicKey(treasury).toBuffer(),
    new PublicKey(collectionMint).toBuffer(),
    u64LE(1n),
    u64LE(1n),
    Buffer.alloc(32),
    u32LE(1),
    Buffer.from([1, 1]),
    u32LE(0),
    borshString('box'),
    borshString('mons'),
    borshString('https://assets.example.com/drop'),
    Buffer.from([0, fixture.bump, 1]),
    borshString('figure'),
    Buffer.alloc(37),
    fixture.dropSeed,
  ]);
  const data = Buffer.alloc(fixture.size);
  payload.copy(data);
  if (fixture.size === BOX_MINTER_CONFIG_ACCOUNT_SIZE_SPLIT_PAYMENTS_V1) {
    Buffer.from(BOX_MINTER_SPLIT_PAYMENTS_V1_MAGIC).copy(
      data,
      BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED,
    );
    data[384] = BOX_MINTER_SPLIT_PAYMENTS_V1_VERSION;
    data[385] = fixture.route.mintProceeds.length;
    for (let index = 0; index < 3; index += 1) {
      const recipient = fixture.route.mintProceeds[index];
      const address = recipient
        ? new PublicKey(recipient.address)
        : PublicKey.default;
      address.toBuffer().copy(data, 386 + index * 32);
      data[482 + index] = recipient?.percentage || 0;
    }
  }
  return data;
}

type MockConfigRow = {
  fixture: ConfigFixture;
  data?: Buffer;
  pubkey?: PublicKey;
  executable?: boolean;
};

function mockConnection(args: {
  rows: MockConfigRow[];
  contextSlot?: number;
  onConfig?: (value: Record<string, unknown>) => void;
  programId?: PublicKey;
  evidence?: Array<unknown>;
}): Connection {
  return {
    getProgramAccounts: async (
      programId: PublicKey,
      config: Record<string, unknown>,
    ) => {
      assert.equal(programId.toBase58(), (args.programId ?? DEVNET_PROGRAM_ID).toBase58());
      args.onConfig?.(config);
      return {
        context: { slot: args.contextSlot ?? 900 },
        value: args.rows.map((row) => ({
          pubkey: row.pubkey || row.fixture.pda,
          account: {
            data: row.data || configData(row.fixture),
            owner: args.programId ?? DEVNET_PROGRAM_ID,
            executable: row.executable ?? false,
            lamports: 1,
            rentEpoch: 0,
          },
        })),
      };
    },
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], config: { minContextSlot: number }) => {
      assert.equal(keys.length, args.evidence?.length);
      assert.equal(config.minContextSlot, args.contextSlot ?? 900);
      return { context: { slot: (args.contextSlot ?? 900) + 1 }, value: args.evidence };
    },
  } as unknown as Connection;
}

function inspect(connection: Connection, minContextSlot = 700) {
  return inspectSharedProgramConfigs({
    connection,
    cluster: 'devnet',
    programId: DEVNET_PROGRAM_ID,
    registryPath: REGISTRY_PATH,
    minContextSlot,
  });
}

function retiredImportFixture() {
  const programId = new PublicKey(SOLANA_SHARED_MINTER_PROGRAM);
  const retiredIds = new Set<string>(SOLANA_LEGACY_RESTORATION_SPECS.map((spec) => spec.dropId));
  const rows = Object.values(DEPLOYMENT_DROPS)
    .filter((drop) => drop.solanaCluster === 'mainnet-beta' && drop.boxMinterProgramId === SOLANA_SHARED_MINTER_PROGRAM && !retiredIds.has(drop.dropId))
    .flatMap((drop) => [activeFixture(drop, programId), ...(drop.operationsConfig ? [activeFixture({
      ...drop, dropId: drop.operationsConfig.configId, boxMinterConfigPda: drop.operationsConfig.boxMinterConfigPda,
      maxSupply: drop.operationsConfig.maxSupply, operationsConfig: undefined,
    }, programId)] : [])]);
  const sources = JSON.parse(readFileSync(new URL('./fixtures/solanaRetiredConfigs.json', import.meta.url), 'utf8'));
  const evidence = SOLANA_LEGACY_RESTORATION_SPECS.flatMap((spec) => {
    const collectionData = Buffer.alloc(33);
    collectionData[0] = 5;
    new PublicKey(SOLANA_LEGACY_RESTORATION_ADMIN).toBuffer().copy(collectionData, 1);
    return [null, { owner: new PublicKey(spec.legacyProgramId), executable: false, data: Buffer.from(sources[spec.dropId].dataBase64, 'base64'), lamports: 1 }, null,
      { owner: new PublicKey('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d'), executable: false, data: collectionData, lamports: 1 }];
  });
  return { programId, rows, evidence };
}

test('pending retired imports require explicit mode and exact retained retirement state', async () => {
  const fixture = retiredImportFixture();
  const connection = mockConnection({ ...fixture, rows: fixture.rows.map((value) => ({ fixture: value })) });
  const args = { connection, cluster: 'mainnet-beta' as const, programId: fixture.programId, registryPath: REGISTRY_PATH, minContextSlot: 700 };
  await assert.rejects(inspectSharedProgramConfigs(args), /Missing expected:.*little_swag_boxes/);
  const result = await inspectSharedProgramConfigs({ ...args, allowRetiredDropImports: true });
  assert.equal(result.slot, 901);
  assert.equal(result.configs.length, fixture.rows.length);
  assert.deepEqual(result.pendingImports?.map(({ dropId, sourceSha256 }) => ({ dropId, sourceSha256 })),
    SOLANA_LEGACY_RESTORATION_SPECS.map((spec) => ({ dropId: spec.dropId, sourceSha256: spec.legacyConfigSha256 })));
});

test('pending import mode accepts prefunded empty System accounts at destination and retired ProgramData PDAs', async () => {
  const fixture = retiredImportFixture();
  for (const index of [0, 2, 4, 6]) fixture.evidence[index] = { owner: SystemProgram.programId, executable: false, data: Buffer.alloc(0), lamports: 1_000_000 };
  const result = await inspectSharedProgramConfigs({
    connection: mockConnection({ ...fixture, rows: fixture.rows.map((value) => ({ fixture: value })) }),
    cluster: 'mainnet-beta', programId: fixture.programId, registryPath: REGISTRY_PATH, minContextSlot: 700,
    allowRetiredDropImports: true,
  });
  assert.equal(result.configs.length, fixture.rows.length);
  assert.deepEqual(result.pendingImports?.map((entry) => entry.configPda), SOLANA_LEGACY_RESTORATION_SPECS.map((spec) => spec.sharedConfig));
});

test('pending import mode rejects existing target accounts, altered sources, active legacy programs, and wrong authority', async () => {
  for (const change of ['target', 'target-data', 'target-executable', 'source-owner', 'source-data', 'program-data', 'program-data-loader', 'program-data-bytes', 'program-data-executable', 'collection-authority']) {
    const fixture = retiredImportFixture();
    if (change === 'target') fixture.evidence[0] = fixture.evidence[1];
    if (change === 'target-data') fixture.evidence[0] = { owner: SystemProgram.programId, executable: false, data: Buffer.from([0]), lamports: 1_000_000 };
    if (change === 'target-executable') fixture.evidence[0] = { owner: SystemProgram.programId, executable: true, data: Buffer.alloc(0), lamports: 1_000_000 };
    if (change === 'source-owner') fixture.evidence[1]!.owner = PublicKey.default;
    if (change === 'source-data') fixture.evidence[1]!.data[104] ^= 1;
    if (change === 'program-data') fixture.evidence[2] = fixture.evidence[1];
    if (change === 'program-data-loader') fixture.evidence[2] = { owner: new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'), executable: false, data: Buffer.alloc(0), lamports: 1_000_000 };
    if (change === 'program-data-bytes') fixture.evidence[2] = { owner: SystemProgram.programId, executable: false, data: Buffer.from([0]), lamports: 1_000_000 };
    if (change === 'program-data-executable') fixture.evidence[2] = { owner: SystemProgram.programId, executable: true, data: Buffer.alloc(0), lamports: 1_000_000 };
    if (change === 'collection-authority') fixture.evidence[3]!.data[1] ^= 1;
    await assert.rejects(inspectSharedProgramConfigs({
      connection: mockConnection({ ...fixture, rows: fixture.rows.map((value) => ({ fixture: value })) }),
      cluster: 'mainnet-beta', programId: fixture.programId, registryPath: REGISTRY_PATH, minContextSlot: 700,
      allowRetiredDropImports: true,
    }), /Retired import evidence mismatch/, change);
  }
});

test('pending import mode never exempts another missing shared config or devnet target', async () => {
  const fixture = retiredImportFixture();
  await assert.rejects(inspectSharedProgramConfigs({
    connection: mockConnection({ ...fixture, rows: fixture.rows.slice(1).map((value) => ({ fixture: value })) }),
    cluster: 'mainnet-beta', programId: fixture.programId, registryPath: REGISTRY_PATH, minContextSlot: 700,
    allowRetiredDropImports: true,
  }), /Missing expected:/);
  await assert.rejects(inspectSharedProgramConfigs({ connection: mockConnection({ rows: [] }), cluster: 'devnet', programId: DEVNET_PROGRAM_ID,
    registryPath: REGISTRY_PATH, minContextSlot: 700, allowRetiredDropImports: true }), /only supports the mainnet shared minter/);
});

test('upgrade CLI and repeated gates retain explicit retired-import scope', () => {
  assert.equal(parseArgs(['card_nft_2']).allowRetiredDropImports, false);
  assert.equal(parseArgs(['card_nft_2', '--allow-retired-drop-imports', '--audit-only']).allowRetiredDropImports, true);
  const spec = SOLANA_LEGACY_RESTORATION_SPECS[0];
  const pending = [{ dropId: spec.dropId, configPda: spec.sharedConfig, sourceConfig: spec.legacyConfig,
    sourceSha256: spec.legacyConfigSha256, retiredProgramData: spec.legacyProgramData, collectionMint: spec.collection }];
  assert.doesNotThrow(() => assertPendingRetiredImportsUnchanged(pending, [...pending], 'test'));
  assert.throws(() => assertPendingRetiredImportsUnchanged(pending, [], 'test'), /Pending retired-drop imports changed/);
  assert.throws(() => runAfterUnchangedUpgradeGate({ before: { ...gateState(1), pendingImports: pending }, after: gateState(1),
    stage: 'before deploy', action: () => assert.fail('changed import state allowed a write') }), /Pending retired-drop imports changed/);
});

test('coherent upgrade gates reject an import becoming active between finalized audits', async () => {
  const spec = SOLANA_LEGACY_RESTORATION_SPECS[0];
  let reads = 0;
  await assert.rejects(captureCoherentUpgradeGateState({
    stage: 'retired import fixture', minContextSlot: 0,
    captureProgram: async () => gateState(1).program,
    inspectConfigs: async () => ({ slot: ++reads + 100, configs: [], ...(reads === 1 ? { pendingImports: [{
      dropId: spec.dropId, configPda: spec.sharedConfig, sourceConfig: spec.legacyConfig,
      sourceSha256: spec.legacyConfigSha256, retiredProgramData: spec.legacyProgramData, collectionMint: spec.collection,
    }] } : {}) }),
  }), /Pending retired-drop imports changed/);
});

function showInfo(
  overrides: Partial<ProgramShowInfo> = {},
): ProgramShowInfo {
  return {
    programId: DEVNET_PROGRAM_ID.toBase58(),
    owner: 'BPFLoaderUpgradeab1e11111111111111111111111',
    programdataAddress: COLLECTION,
    authority: TREASURY,
    lastDeploySlot: 100,
    dataLen: 8,
    lamports: 20,
    balance: 0.00000002,
    ...overrides,
  };
}

function gateState(imageByte: number): UpgradeGateState {
  return {
    program: captureStableProgramSnapshot({
      expectedProgramId: DEVNET_PROGRAM_ID.toBase58(),
      stage: 'gate fixture',
      readShow: () => showInfo(),
      dumpImage: () => Buffer.alloc(8, imageByte),
    }),
    configs: [],
    minContextSlot: 900,
  };
}

test('program show dataLen is the direct payload capacity', () => {
  assert.equal(
    assertProgramBinaryFitsProgramData({
      programId: 'program',
      binaryBytes: 516_992,
      programDataBytes: 518_720,
    }),
    518_720,
  );
});

test('program capacity failure reports the exact explicit extension bytes', () => {
  assert.throws(
    () =>
      assertProgramBinaryFitsProgramData({
        programId: 'program',
        binaryBytes: 546,
        programDataBytes: 520,
      }),
    /solana program extend program 26/,
  );
});

test('program capacity rejects missing, zero, and invalid binary sizes', () => {
  assert.throws(
    () =>
      assertProgramBinaryFitsProgramData({
        programId: 'program',
        binaryBytes: 100,
      }),
    /Could not determine ProgramData payload capacity/,
  );
  assert.throws(() =>
    assertProgramBinaryFitsProgramData({
      programId: 'program',
      binaryBytes: 100,
      programDataBytes: 0,
    }),
  );
  assert.throws(() =>
    assertProgramBinaryFitsProgramData({
      programId: 'program',
      binaryBytes: 0,
      programDataBytes: 100,
    }),
  );
});

test('program image equivalence requires exact ELF bytes and a zero suffix', () => {
  const localBinary = Buffer.from([1, 2, 3, 4]);
  const deployedImage = Buffer.from([1, 2, 3, 4, 0, 0, 0, 0]);
  assert.doesNotThrow(() =>
    assertProgramImageEquivalent({
      localBinary,
      deployedImage,
      payloadCapacity: 8,
    }),
  );
  assert.equal(
    programImagesAreEquivalent({
      localBinary,
      deployedImage,
      payloadCapacity: 8,
    }),
    true,
  );
  assert.throws(
    () =>
      assertProgramImageEquivalent({
        localBinary,
        deployedImage: Buffer.from([1, 2, 3, 4, 0, 9, 0, 0]),
        payloadCapacity: 8,
      }),
    /non-zero data after the local ELF/,
  );
  assert.throws(
    () =>
      assertProgramImageEquivalent({
        localBinary,
        deployedImage: Buffer.from([1, 2, 3, 4]),
        payloadCapacity: 8,
      }),
    /expected exact ProgramData payload capacity/,
  );
});

test('expected image hash hashes ELF plus exact zero padding', () => {
  const localBinary = Buffer.from([7, 8, 9]);
  const expected = createHash('sha256')
    .update(Buffer.from([7, 8, 9, 0, 0]))
    .digest('hex');
  assert.equal(
    expectedPaddedProgramImageSha256({
      localBinary,
      payloadCapacity: 5,
    }),
    expected,
  );
});

test('stable program snapshot is show-dump-show and ignores balance fields', () => {
  const calls: string[] = [];
  const shows = [
    showInfo({ lamports: 20, balance: 1 }),
    showInfo({ lamports: 21, balance: 2 }),
  ];
  const snapshot = captureStableProgramSnapshot({
    expectedProgramId: DEVNET_PROGRAM_ID.toBase58(),
    stage: 'test',
    readShow: () => {
      calls.push('show');
      return shows.shift();
    },
    dumpImage: () => {
      calls.push('dump');
      return Buffer.alloc(8, 4);
    },
  });
  assert.deepEqual(calls, ['show', 'dump', 'show']);
  assert.equal(snapshot.image.length, 8);
});

test('stable program snapshot rejects identity races and wrong dump lengths', () => {
  const changed = [showInfo(), showInfo({ lastDeploySlot: 101 })];
  assert.throws(
    () =>
      captureStableProgramSnapshot({
        expectedProgramId: DEVNET_PROGRAM_ID.toBase58(),
        stage: 'race',
        readShow: () => changed.shift(),
        dumpImage: () => Buffer.alloc(8),
      }),
    /changed during race show-dump-show snapshot/,
  );
  assert.throws(
    () =>
      captureStableProgramSnapshot({
        expectedProgramId: DEVNET_PROGRAM_ID.toBase58(),
        stage: 'length',
        readShow: () => showInfo(),
        dumpImage: () => Buffer.alloc(7),
      }),
    /expected exact ProgramData payload capacity 8/,
  );
});

test('snapshot race gate compares both identity and full dump hash', () => {
  const before = captureStableProgramSnapshot({
    expectedProgramId: DEVNET_PROGRAM_ID.toBase58(),
    stage: 'before',
    readShow: () => showInfo(),
    dumpImage: () => Buffer.alloc(8, 1),
  });
  const changedImage = captureStableProgramSnapshot({
    expectedProgramId: DEVNET_PROGRAM_ID.toBase58(),
    stage: 'after',
    readShow: () => showInfo(),
    dumpImage: () => Buffer.alloc(8, 2),
  });
  assert.throws(
    () =>
      assertProgramSnapshotUnchanged(before, changedImage, 'during build'),
    /Deployed program changed during build/,
  );
});

test('coherent upgrade gates bracket both config reads and reject mutations', async () => {
  const events: string[] = [];
  let auditCall = 0;
  const state = await captureCoherentUpgradeGateState({
    stage: 'final gate test',
    minContextSlot: 90,
    captureProgram: async () => {
      events.push('program');
      return gateState(1).program;
    },
    inspectConfigs: async (minContextSlot) => {
      events.push('config');
      auditCall += 1;
      assert.equal(minContextSlot, auditCall === 1 ? 100 : 110);
      return { slot: auditCall === 1 ? 110 : 120, configs: [] };
    },
  });
  assert.deepEqual(events, [
    'program',
    'config',
    'program',
    'config',
    'program',
  ]);
  assert.equal(state.minContextSlot, 120);

  const raceEvents: string[] = [];
  let raceProgramCall = 0;
  await assert.rejects(
    captureCoherentUpgradeGateState({
      stage: 'trailing audit race test',
      minContextSlot: 0,
      captureProgram: async () => {
        raceEvents.push('program');
        raceProgramCall += 1;
        return gateState(raceProgramCall === 3 ? 2 : 1).program;
      },
      inspectConfigs: async () => {
        raceEvents.push('config');
        return { slot: 100, configs: [] };
      },
    }),
    /Deployed program changed during final trailing audit race test config audit/,
  );
  assert.deepEqual(raceEvents, [
    'program',
    'config',
    'program',
    'config',
    'program',
  ]);

  const appearedConfig: SharedProgramConfigAudit = {
    dropId: 'appeared-between-reads',
    source: 'active-registry',
    configPda: TREASURY,
    size: 376,
    schema: 'legacy',
    dropSeed: '00'.repeat(32),
    bump: 1,
    collectionMint: COLLECTION,
    paymentRoute: legacyRoute(TREASURY),
  };
  let mutationAuditCall = 0;
  await assert.rejects(
    captureCoherentUpgradeGateState({
      stage: 'mutated final gate test',
      minContextSlot: 0,
      captureProgram: async () => gateState(1).program,
      inspectConfigs: async () => {
        mutationAuditCall += 1;
        return {
          slot: 100 + mutationAuditCall,
          configs:
            mutationAuditCall === 1
              ? []
              : [appearedConfig],
        };
      },
    }),
    /Shared program config audit changed/,
  );
});

test('a changed final snapshot prevents the deploy action from running', () => {
  let deployCalls = 0;
  assert.throws(
    () =>
      runAfterUnchangedUpgradeGate({
        before: gateState(1),
        after: gateState(2),
        stage: 'before deploy',
        action: () => {
          deployCalls += 1;
        },
      }),
    /Deployed program changed before deploy/,
  );
  assert.equal(deployCalls, 0);
});

test('deploy command errors still run finalized verification and classify the outcome', async () => {
  const events: string[] = [];
  const warnings: string[] = [];
  const verified = await runDeployAttemptWithVerification({
    deploy: async () => {
      events.push('deploy');
      throw new Error('RPC confirmation timed out');
    },
    verify: async () => {
      events.push('verify');
      return 'exact finalized image';
    },
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(verified, 'exact finalized image');
  assert.deepEqual(events, ['deploy', 'verify']);
  assert.match(warnings.join('\n'), /verification|verifies the exact upgrade/i);

  await assert.rejects(
    runDeployAttemptWithVerification({
      deploy: async () => {
        throw new Error('RPC confirmation timed out');
      },
      verify: async () => {
        throw new Error('deployment slot did not advance');
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /outcome is ambiguous/i);
      assert.match(error.message, /do not retry blindly/i);
      assert.match(error.message, /RPC confirmation timed out/);
      assert.match(error.message, /deployment slot did not advance/);
      return true;
    },
  );
});

test('buffer write errors and cancellation never continue to program upgrade', async () => {
  const events: string[] = [];
  await assert.rejects(
    runBufferWriteAttemptWithVerification({
      write: async () => {
        events.push('write');
        throw new Error('write confirmation failed');
      },
      verify: async () => {
        events.push('verify');
        return 'exact buffer';
      },
    }),
    /program was not upgraded; rerun the complete recovery workflow/,
  );
  assert.deepEqual(events, ['write', 'verify']);

  const cancellation = new CommandCancellationController();
  await assert.rejects(
    runBufferWriteAttemptWithVerification({
      cancellation,
      write: async () => {},
      verify: async () => {
        cancellation.request('SIGTERM');
        return 'exact buffer';
      },
    }),
    (error: unknown) =>
      error instanceof CommandCancelledError && error.exitCode === 143,
  );

  await assert.rejects(
    runBufferWriteAttemptWithVerification({
      write: async () => {},
      verify: async () => {
        throw new Error('buffer remains partial');
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /BUFFER RECOVERY WRITE DID NOT VERIFY/);
      assert.match(error.message, /program was not upgraded/);
      assert.match(error.message, /buffer remains partial/);
      return true;
    },
  );
});

test('SIGTERM during failed finalized verification preserves the ambiguous exit code', async () => {
  const cancellation = new CommandCancellationController();
  await assert.rejects(
    runDeployAttemptWithVerification({
      cancellation,
      deploy: async () => {},
      verify: async () => {
        cancellation.request('SIGTERM');
        throw new Error('finalized verification failed');
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /outcome is ambiguous/i);
      assert.match(error.message, /reported success/);
      assert.equal((error as Error & { exitCode?: number }).exitCode, 143);
      return true;
    },
  );
});

test('SIGTERM cancels an active child command before the workflow settles', async () => {
  const cancellation = new CommandCancellationController();
  const command = runUpgradeCommand(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1_000)'],
    { cancellation },
  );
  const startedAt = Date.now();
  while (!cancellation.hasActiveChild && Date.now() - startedAt < 2_000) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(cancellation.hasActiveChild, true);
  cancellation.request('SIGTERM');

  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      assert.rejects(
        command,
        (error: unknown) =>
          error instanceof CommandCancelledError &&
          error.signal === 'SIGTERM' &&
          error.exitCode === 143,
      ),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          cancellation.request('SIGTERM');
          reject(new Error('cancelled command did not close'));
        }, 5_000);
      }),
    ]);
  } finally {
    if (deadline) clearTimeout(deadline);
  }
  assert.equal(cancellation.hasActiveChild, false);
});

test('signals defer for active work but a repeated idle signal permits forced exit', () => {
  assert.equal(
    shouldDeferUpgradeSignalExit({
      childActive: false,
      deployVerificationPending: true,
      promptPending: false,
      repeatedSignal: false,
    }),
    true,
  );
  assert.equal(
    shouldDeferUpgradeSignalExit({
      childActive: false,
      deployVerificationPending: false,
      promptPending: true,
      repeatedSignal: false,
    }),
    true,
  );
  assert.equal(
    shouldDeferUpgradeSignalExit({
      childActive: false,
      deployVerificationPending: true,
      promptPending: true,
      repeatedSignal: true,
    }),
    false,
  );
  assert.equal(
    shouldDeferUpgradeSignalExit({
      childActive: true,
      deployVerificationPending: false,
      promptPending: false,
      repeatedSignal: true,
    }),
    true,
  );
});

test('raw Ctrl-C prompt cancellation carries the conventional exit code', () => {
  const error = createPromptCancelledError();
  assert.equal(error.message, 'Cancelled');
  assert.equal(error.exitCode, 130);
});

test('post-upgrade identity permits only an advancing deployment slot', () => {
  assert.doesNotThrow(() =>
    assertPostUpgradeProgramIdentity({
      before: showInfo(),
      after: showInfo({ lastDeploySlot: 101 }),
    }),
  );
  assert.throws(
    () =>
      assertPostUpgradeProgramIdentity({
        before: showInfo(),
        after: showInfo({ dataLen: 9, lastDeploySlot: 101 }),
      }),
    /dataLen changed/,
  );
  assert.throws(
    () =>
      assertPostUpgradeProgramIdentity({
        before: showInfo(),
        after: showInfo(),
      }),
    /lastDeploySlot did not advance/,
  );
});

test('post-upgrade config audits cannot read before the deployed program slot', () => {
  assert.equal(
    postUpgradeConfigMinContextSlot({
      previousAuditSlot: 900,
      lastDeploySlot: 1_000,
    }),
    1_000,
  );
  assert.equal(
    postUpgradeConfigMinContextSlot({
      previousAuditSlot: 1_100,
      lastDeploySlot: 1_000,
    }),
    1_100,
  );
  assert.throws(() =>
    postUpgradeConfigMinContextSlot({
      previousAuditSlot: -1,
      lastDeploySlot: 1_000,
    }),
  );
});

test('immutable artifact gate rejects permission, size, and hash changes', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'upgrade-artifact-test-'));
  const filePath = path.join(directory, 'program.so');
  try {
    const original = Buffer.from([1, 2, 3]);
    const digest = createHash('sha256').update(original).digest('hex');
    writeFileSync(filePath, original);
    chmodSync(filePath, 0o400);
    assert.doesNotThrow(() =>
      assertImmutableArtifactUnchanged({
        filePath,
        expectedBytes: 3,
        expectedSha256: digest,
        stage: 'test',
      }),
    );
    chmodSync(filePath, 0o600);
    assert.throws(
      () =>
        assertImmutableArtifactUnchanged({
          filePath,
          expectedBytes: 3,
          expectedSha256: digest,
          stage: 'test',
        }),
      /became writable/,
    );
    writeFileSync(filePath, Buffer.from([1, 2, 4]));
    chmodSync(filePath, 0o400);
    assert.throws(
      () =>
        assertImmutableArtifactUnchanged({
          filePath,
          expectedBytes: 3,
          expectedSha256: digest,
          stage: 'test',
        }),
      /hash changed/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('cleanup reports sensitive-file and lock-release failures together', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'upgrade-cleanup-test-'));
  try {
    const errors = cleanupUpgradeResources({
      filePaths: [directory],
      releaseLock: () => false,
    });
    assert.equal(errors.length, 2);
    assert.match(errors[0].message, /Failed to remove sensitive temporary file/);
    assert.match(errors[1].message, /Failed to release the deployment-registry lock/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  'cleanup reports unlink failures caused by an inaccessible parent directory',
  {
    skip:
      process.platform === 'win32' ||
      (typeof process.getuid === 'function' && process.getuid() === 0),
  },
  () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'upgrade-cleanup-parent-'));
    const filePath = path.join(directory, 'authority.json');
    try {
      writeFileSync(filePath, 'secret');
      chmodSync(directory, 0o500);
      const errors = cleanupUpgradeResources({ filePaths: [filePath] });
      assert.equal(errors.length, 1);
      assert.match(errors[0].message, /Failed to remove sensitive temporary file/);
    } finally {
      chmodSync(directory, 0o700);
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('RPC genesis validation pins devnet and mainnet', () => {
  assert.doesNotThrow(() =>
    assertUpgradeRpcGenesisHash({
      cluster: 'devnet',
      genesisHash: UPGRADE_CLUSTER_GENESIS_HASHES.devnet,
    }),
  );
  assert.doesNotThrow(() =>
    assertUpgradeRpcGenesisHash({
      cluster: 'mainnet-beta',
      genesisHash: UPGRADE_CLUSTER_GENESIS_HASHES['mainnet-beta'],
    }),
  );
  assert.throws(
    () =>
      assertUpgradeRpcGenesisHash({
        cluster: 'mainnet-beta',
        genesisHash: UPGRADE_CLUSTER_GENESIS_HASHES.devnet,
      }),
    /genesis hash mismatch/,
  );
});

test('custom RPC display redacts username, hostname, path, and query', () => {
  const rpcUrl = 'https://user:pass@secret-token.provider.example/private/key?api=secret';
  assert.equal(redactRpcUrl(rpcUrl), '<custom-rpc-url-redacted>');
  const childOutput = redactRpcDetailsInText(
    'failed at secret-token.provider.example for user pass /private/key secret',
    rpcUrl,
  );
  assert.doesNotMatch(childOutput, /secret-token|user|pass|private|secret/);
  assert.equal(
    validateRpcUrl(rpcUrl),
    'https://user:pass@secret-token.provider.example/private/key?api=secret',
  );
  assert.throws(() => validateRpcUrl('file:///secret'), /expected http or https/);
  assert.throws(() => validateRpcUrl('not a url'), /Invalid --rpc-url/);
});

test('custom RPC output redacts percent-decoded credentials, paths, and query values', () => {
  const rpcUrl =
    'https://user%40example.com:pass%3Aword@private-rpc.example/%70rivate%2Ftoken?api=query%2Fsecret';
  const childOutput = redactRpcDetailsInText(
    'user@example.com pass:word /private/token query/secret',
    rpcUrl,
  );
  for (const secret of [
    'user@example.com',
    'pass:word',
    '/private/token',
    'query/secret',
  ]) {
    assert.equal(childOutput.includes(secret), false, childOutput);
  }
});

test('custom RPC output redacts one-character secret components', () => {
  const rpcUrl = 'https://%75:%70@private-rpc.example/%78?api=%76';
  assert.equal(
    redactRpcDetailsInText('u|p|/x|v', rpcUrl),
    '<redacted>|<redacted>|<redacted>|<redacted>',
  );
});

test('scope gate supports only the two shared programs and requires explicit RPC only for mutation', () => {
  const mainnetDrop = DEPLOYMENT_DROPS.little_swag_hoodies;
  assert.doesNotThrow(() =>
    assertSupportedUpgradeTarget({
      drop: mainnetDrop,
      rpcUrlWasExplicit: false,
      isMutatingUpgrade: false,
    }),
  );
  assert.throws(
    () =>
      assertSupportedUpgradeTarget({
        drop: mainnetDrop,
        rpcUrlWasExplicit: false,
        isMutatingUpgrade: true,
      }),
    /require an explicit --rpc-url/,
  );
  assert.doesNotThrow(() =>
    assertSupportedUpgradeTarget({
      drop: mainnetDrop,
      rpcUrlWasExplicit: true,
      rpcUrl: 'https://private-rpc.example/',
      isMutatingUpgrade: true,
    }),
  );
  assert.throws(
    () =>
      assertSupportedUpgradeTarget({
        drop: mainnetDrop,
        rpcUrlWasExplicit: true,
        rpcUrl: 'https://api.mainnet-beta.solana.com/?ignored=query',
        isMutatingUpgrade: true,
      }),
    /public mainnet endpoint is audit-only/,
  );
  assert.throws(
    () =>
      assertSupportedUpgradeTarget({
        drop: mainnetDrop,
        rpcUrlWasExplicit: true,
        rpcUrl: 'https://api.mainnet-beta.solana.com./',
        isMutatingUpgrade: true,
      }),
    /public mainnet endpoint is audit-only/,
  );
  assert.throws(
    () =>
      assertSupportedUpgradeTarget({
        drop: mainnetDrop,
        rpcUrlWasExplicit: true,
        rpcUrl: 'http://api.mainnet-beta.solana.com/',
        isMutatingUpgrade: true,
      }),
    /require an HTTPS RPC URL/,
  );
  assert.throws(
    () =>
      assertSupportedUpgradeTarget({
        drop: { ...DEPLOYMENT_DROPS.poncho_drifella, boxMinterProgramId: SOLANA_LEGACY_RESTORATION_SPECS[1].legacyProgramId },
        rpcUrlWasExplicit: true,
        isMutatingUpgrade: true,
      }),
    /unsupported program/,
  );
  assert.throws(
    () =>
      assertSupportedUpgradeTarget({
        drop: { ...mainnetDrop, boxMinterConfigPda: undefined },
        rpcUrlWasExplicit: true,
        isMutatingUpgrade: true,
      }),
    /missing boxMinterConfigPda/,
  );
});

test('program CLI arguments pin finalized and disable automatic extension', () => {
  const showArgs = buildProgramShowArgs({
    programId: DEVNET_PROGRAM_ID.toBase58(),
    solanaConfigPath: '/tmp/solana-config.yml',
  });
  assert.deepEqual(showArgs.slice(-2), ['--commitment', 'finalized']);
  const keypairIndex = showArgs.indexOf('--keypair');
  assert.ok(keypairIndex >= 0);
  assert.equal(showArgs[keypairIndex + 1], '-');
  const dumpArgs = buildProgramDumpArgs({
    programId: DEVNET_PROGRAM_ID.toBase58(),
    dumpPath: '/tmp/program.so',
    solanaConfigPath: '/tmp/solana-config.yml',
  });
  assert.deepEqual(dumpArgs.slice(-2), ['--commitment', 'finalized']);
  const deployArgs = buildProgramDeployArgs({
    programBinaryPath: '/tmp/verified.so',
    programId: DEVNET_PROGRAM_ID.toBase58(),
    solanaConfigPath: '/tmp/solana-config.yml',
    authorityKeypairPath: '/tmp/authority.json',
  });
  assert.ok(deployArgs.includes('--no-auto-extend'));
  assert.ok(deployArgs.includes('finalized'));
  assert.equal(deployArgs.includes('--buffer'), false);
  const writeArgs = buildProgramWriteBufferArgs({
    programBinaryPath: '/tmp/verified.so',
    bufferSignerPath: '/tmp/owned-buffer.json',
    solanaConfigPath: '/tmp/solana-config.yml',
    authorityKeypairPath: '/tmp/authority.json',
    useRpc: true,
    computeUnitPrice: '7',
    maxSignAttempts: '9',
  });
  assert.deepEqual(
    writeArgs.slice(writeArgs.indexOf('--buffer'), writeArgs.indexOf('--buffer') + 2),
    ['--buffer', '/tmp/owned-buffer.json'],
  );
  assert.ok(writeArgs.includes('--buffer-authority'));
  assert.ok(writeArgs.includes('--use-rpc'));
  assert.ok(writeArgs.includes('--with-compute-unit-price'));
  assert.ok(writeArgs.includes('--max-sign-attempts'));
  const upgradeArgs = buildProgramUpgradeArgs({
    bufferPubkey: TREASURY,
    programId: DEVNET_PROGRAM_ID.toBase58(),
    solanaConfigPath: '/tmp/solana-config.yml',
    authorityKeypairPath: '/tmp/authority.json',
  });
  assert.deepEqual(upgradeArgs.slice(0, 4), [
    'program',
    'upgrade',
    TREASURY,
    DEVNET_PROGRAM_ID.toBase58(),
  ]);
  assert.deepEqual(upgradeArgs.slice(-2), ['--commitment', 'finalized']);
  for (const args of [showArgs, dumpArgs, deployArgs, writeArgs, upgradeArgs]) {
    assert.equal(args.includes('--url'), false);
    assert.equal(args.includes('https://rpc.example'), false);
    assert.ok(args.includes('--config'));
  }
});

test('recovered-buffer CLI options are bound together and cannot bypass gates', () => {
  const buffer = Keypair.generate().publicKey.toBase58();
  const keypairPath = '/tmp/recovered-buffer.json';
  const hash = 'ab'.repeat(32);
  const parsed = parseArgs([
    'little_swag_hoodies',
    '--resume-buffer',
    buffer,
    '--resume-buffer-keypair',
    keypairPath,
    '--resume-elf-sha256',
    hash,
  ]);
  assert.equal(parsed.resumeBuffer, buffer);
  assert.equal(parsed.resumeBufferKeypair, keypairPath);
  assert.equal(parsed.resumeElfSha256, hash);
  assert.throws(
    () =>
      parseArgs([
        'little_swag_hoodies',
        '--resume-buffer',
        buffer,
      ]),
    /must be provided together/,
  );
  for (const forbidden of [
    '--audit-only',
    '--dry-run',
    '--yes',
    '--skip-tests',
    '--skip-typecheck',
    '--compute-unit-price',
  ]) {
    const value = forbidden === '--compute-unit-price' ? ['1'] : [];
    assert.throws(
      () =>
        parseArgs([
          'little_swag_hoodies',
          '--resume-buffer',
          buffer,
          '--resume-buffer-keypair',
          keypairPath,
          '--resume-elf-sha256',
          hash,
          forbidden,
          ...value,
        ]),
      /cannot be combined|require typecheck|final confirmation/,
    );
  }
  assert.throws(
    () =>
      parseArgs([
        'little_swag_hoodies',
        '--resume-buffer',
        buffer,
        '--resume-buffer-keypair',
        keypairPath,
        '--resume-elf-sha256',
        'not-a-hash',
      ]),
    /Invalid --resume-elf-sha256/,
  );
});

test('Worker signing requires a reviewed hash, full checks and explicit write authorization', () => {
  const base = ['card_nft_2', '--worker-signer', '--expected-elf-sha256', 'ab'.repeat(32)];
  assert.equal(parseArgs([...base, '--dry-run']).workerSigner, true);
  assert.equal(parseArgs([...base, '--yes']).workerSigner, true);
  assert.throws(() => parseArgs(base), /explicit --yes/);
  assert.throws(() => parseArgs(['card_nft_2', '--worker-signer', '--yes']), /requires --expected-elf/);
  for (const forbidden of [
    ['--skip-tests'], ['--skip-typecheck'], ['--audit-only'], ['--compute-unit-price', '1'],
    ['--max-sign-attempts', '2'], ['--resume-buffer-keypair', '/tmp/upload.json'],
  ]) assert.throws(() => parseArgs([...base, '--yes', ...forbidden]), /requires --expected-elf/);
});

test('approved ELF hash parsing is strict and cannot be silently skipped in audit-only mode', () => {
  const expected = 'ab'.repeat(32);
  assert.equal(parseArgs(['card_nft_2', '--expected-elf-sha256', expected.toUpperCase(), '--dry-run']).expectedElfSha256, expected);
  for (const args of [[], ['ab'], ['gg'.repeat(32)]]) {
    assert.throws(() => parseArgs(['card_nft_2', '--expected-elf-sha256', ...args]), /--expected-elf-sha256/);
  }
  assert.throws(() => parseArgs(['card_nft_2', '--expected-elf-sha256', expected, '--audit-only']), /cannot be verified with --audit-only/);
  assert.throws(() => parseArgs(['card_nft_2', '--expected-elf-sha256', expected, '--resume-elf-sha256', 'cd'.repeat(32)]), /must match/);
});

test('recovered buffer keypair files are private and bound to the expected address', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'resume-buffer-key-'));
  const filePath = path.join(directory, 'buffer.json');
  const keypair = Keypair.generate();
  try {
    chmodSync(directory, 0o700);
    writeFileSync(filePath, JSON.stringify(Array.from(keypair.secretKey)), {
      mode: 0o600,
      flag: 'wx',
    });
    assert.equal(
      loadResumeBufferKeypair(filePath, keypair.publicKey.toBase58())
        .publicKey.toBase58(),
      keypair.publicKey.toBase58(),
    );
    assert.throws(
      () => loadResumeBufferKeypair(filePath, Keypair.generate().publicKey.toBase58()),
      /private regular JSON keypair/,
    );
    chmodSync(filePath, 0o644);
    assert.throws(
      () => loadResumeBufferKeypair(filePath, keypair.publicKey.toBase58()),
      /private regular JSON keypair/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('recovered buffer validation accepts only zero-or-exact ELF overlays', () => {
  const bufferKey = Keypair.generate().publicKey;
  const authority = Keypair.generate().publicKey;
  const localBinary = Buffer.alloc(2_500);
  for (let index = 0; index < localBinary.length; index += 1) {
    localBinary[index] = (index % 251) + 1;
  }
  const accountData = Buffer.alloc(37 + localBinary.length);
  accountData.writeUInt32LE(1, 0);
  accountData[4] = 1;
  authority.toBuffer().copy(accountData, 5);
  localBinary.copy(accountData, 37);
  accountData.fill(0, 37 + 1_000, 37 + 1_500);
  const account = {
    data: accountData,
    executable: false,
    lamports: 123_456,
    owner: new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
    rentEpoch: 0,
  };
  const partial = inspectResumeBufferAccount({
    contextSlot: 500,
    pubkey: bufferKey,
    account,
    expectedAuthority: authority.toBase58(),
    localBinary,
    minimumRentExemptLamports: 123_456,
  });
  assert.equal(partial.totalBytes, 2_500);
  assert.equal(partial.missingBytes, 500);
  assert.throws(
    () => assertResumeBufferComplete(partial, createHash('sha256').update(localBinary).digest('hex')),
    /not an exact finalized copy/,
  );

  const exactData = Buffer.from(accountData);
  localBinary.copy(exactData, 37);
  const exact = inspectResumeBufferAccount({
    contextSlot: 501,
    pubkey: bufferKey,
    account: { ...account, data: exactData },
    expectedAuthority: authority.toBase58(),
    localBinary,
    minimumRentExemptLamports: 123_456,
  });
  assertResumeBufferComplete(
    exact,
    createHash('sha256').update(localBinary).digest('hex'),
  );
  assert.doesNotThrow(() =>
    assertResumeBufferUnchanged(exact, { ...exact, contextSlot: 999 }),
  );
  assert.throws(
    () =>
      assertResumeBufferUnchanged(exact, {
        ...exact,
        dataSha256: '00'.repeat(32),
      }),
    /changed before the upgrade command/,
  );

  const mismatchedData = Buffer.from(accountData);
  mismatchedData[37 + 1_200] = 255;
  assert.throws(
    () =>
      inspectResumeBufferAccount({
        contextSlot: 502,
        pubkey: bufferKey,
        account: { ...account, data: mismatchedData },
        expectedAuthority: authority.toBase58(),
        localBinary,
        minimumRentExemptLamports: 123_456,
      }),
    /does not match the verified ELF/,
  );
  assert.throws(
    () =>
      inspectResumeBufferAccount({
        contextSlot: 503,
        pubkey: bufferKey,
        account: { ...account, lamports: 123_455 },
        expectedAuthority: authority.toBase58(),
        localBinary,
        minimumRentExemptLamports: 123_456,
      }),
    /not rent exempt/,
  );
});

test('recovered buffer must be consumed at or after the deployed slot', async () => {
  const pubkey = Keypair.generate().publicKey;
  await assert.doesNotReject(
    assertResumeBufferConsumed({
      connection: {
        getAccountInfoAndContext: async () => ({
          context: { slot: 700 },
          value: null,
        }),
      },
      pubkey,
      minContextSlot: 700,
    }),
  );
  await assert.rejects(
    assertResumeBufferConsumed({
      connection: {
        getAccountInfoAndContext: async () => ({
          context: { slot: 699 },
          value: null,
        }),
      },
      pubkey,
      minContextSlot: 700,
    }),
    /older than deployed slot/,
  );
  await assert.rejects(
    assertResumeBufferConsumed({
      connection: {
        getAccountInfoAndContext: async () => ({
          context: { slot: 701 },
          value: {} as never,
        }),
      },
      pubkey,
      minContextSlot: 700,
    }),
    /still exists after the finalized program upgrade/,
  );
});

test('recovered-buffer flow pins the audited Solana CLI version', () => {
  assert.doesNotThrow(() =>
    assertResumeSolanaCliVersion(
      'solana-cli 3.1.12 (src:6c1ba346; feat:4140108451, client:Agave)',
    ),
  );
  assert.throws(
    () =>
      assertResumeSolanaCliVersion(
        'solana-cli 3.1.13 (src:ffffffff; feat:0, client:Agave)',
      ),
    /require audited solana-cli 3.1.12/,
  );
});

test('config audit reconciles every active config and audit-only tombstone', async () => {
  const fixtures = devnetFixtures();
  let rpcConfig: Record<string, unknown> | undefined;
  const result = await inspect(
    mockConnection({
      rows: fixtures.map((fixture) => ({ fixture })),
      contextSlot: 901,
      onConfig: (value) => {
        rpcConfig = value;
      },
    }),
  );
  assert.equal(result.slot, 901);
  assert.deepEqual(
    result.configs.map(({ dropId, source, size, schema }) => ({
      dropId,
      source,
      size,
      schema,
    })),
    fixtures.map((fixture) => ({
      dropId: fixture.dropId,
      source: fixture.source,
      size: fixture.size,
      schema: fixture.size === 488 ? 'split-payments-v1' : 'legacy',
    })),
  );
  assert.ok(result.configs.some((config) => config.source === 'tombstone'));
  assert.equal(rpcConfig?.commitment, 'finalized');
  assert.equal(rpcConfig?.withContext, true);
  assert.equal(rpcConfig?.minContextSlot, 700);
  assert.equal(rpcConfig?.dataSlice, undefined);
  assert.deepEqual(rpcConfig?.filters, [
    {
      memcmp: {
        offset: 0,
        bytes: bs58.encode(Buffer.from(BOX_MINTER_CONFIG_DISCRIMINATOR)),
      },
    },
  ]);

  let chainedMinContextSlot: unknown;
  const chained = await inspect(
    mockConnection({
      rows: fixtures.map((fixture) => ({ fixture })),
      contextSlot: 902,
      onConfig: (value) => {
        chainedMinContextSlot = value.minContextSlot;
      },
    }),
    result.slot,
  );
  assert.equal(chainedMinContextSlot, 901);
  assert.equal(chained.slot, 902);
});

test('config audit accepts and exactly compares a 488-byte split route', async () => {
  const registry = await readDeploymentDropRegistry(REGISTRY_PATH);
  const template = registry.drops.clear_cards_devnet_v2;
  assert.ok(template);
  const splitDropId = 'upgrade_split_fixture';
  const splitDropSeed = createHash('sha256').update(splitDropId).digest();
  const [splitPda] = PublicKey.findProgramAddressSync(
    [Buffer.from(BOX_MINTER_CONFIG_SEED), splitDropSeed],
    DEVNET_PROGRAM_ID,
  );
  const {
    treasury: _treasury,
    paymentRouting: _paymentRouting,
    ...templateWithoutRouting
  } = template;
  const splitDrop: DeploymentRegistryDrop = {
    ...templateWithoutRouting,
    dropId: splitDropId,
    boxMinterConfigPda: splitPda.toBase58(),
    paymentRouting: SPLIT_ROUTING,
  };
  const splitFixture = activeFixture(splitDrop);
  const tempRegistryPath = path.join(
    path.dirname(REGISTRY_PATH),
    `.deploymentRegistry-upgrade-${process.pid}-${Date.now()}.ts`,
  );
  writeFileSync(
    tempRegistryPath,
    renderDeploymentRegistryFileFromSource({
      filePath: REGISTRY_PATH,
      existingContent: registry.sourceContent,
      drops: { ...registry.drops, [splitDropId]: splitDrop },
      tombstones: registry.tombstones,
    }),
    { encoding: 'utf8', mode: 0o600, flag: 'wx' },
  );

  const fixtures = [...devnetFixtures(), splitFixture].sort((left, right) =>
    left.dropId.localeCompare(right.dropId),
  );
  const inspectSplit = (data = configData(splitFixture)) =>
    inspectSharedProgramConfigs({
      connection: mockConnection({
        rows: fixtures.map((fixture) => ({
          fixture,
          ...(fixture === splitFixture ? { data } : {}),
        })),
      }),
      cluster: 'devnet',
      programId: DEVNET_PROGRAM_ID,
      registryPath: tempRegistryPath,
      minContextSlot: 700,
    });

  try {
    const valid = await inspectSplit();
    const audited = valid.configs.find(
      (config) => config.dropId === splitDropId,
    );
    assert.deepEqual(audited?.paymentRoute, routeFromPaymentRouting(SPLIT_ROUTING));
    assert.equal(audited?.size, 488);
    assert.equal(audited?.schema, 'split-payments-v1');

    const reordered = configData(splitFixture);
    const first = Buffer.from(reordered.subarray(386, 418));
    const second = Buffer.from(reordered.subarray(418, 450));
    second.copy(reordered, 386);
    first.copy(reordered, 418);
    await assert.rejects(inspectSplit(reordered), /payment route mismatch/);

    const changedShares = configData(splitFixture);
    changedShares[482] = 60;
    changedShares[483] = 30;
    await assert.rejects(inspectSplit(changedShares), /payment route mismatch/);

    const malformed = configData(splitFixture);
    malformed[376] ^= 1;
    await assert.rejects(inspectSplit(malformed), /Invalid split payment routing magic/);
  } finally {
    unlinkSync(tempRegistryPath);
  }
});

test('config audit rejects missing and unregistered canonical configs', async () => {
  const fixtures = devnetFixtures();
  const tombstone = fixtures.find((fixture) => fixture.source === 'tombstone');
  assert.ok(tombstone);
  await assert.rejects(
    inspect(
      mockConnection({
        rows: fixtures
          .filter((fixture) => fixture !== tombstone)
          .map((fixture) => ({ fixture })),
      }),
    ),
    /Missing expected: clear_cards_devnet:/,
  );

  const dropSeed = createHash('sha256').update('unknown_config').digest();
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from(BOX_MINTER_CONFIG_SEED), dropSeed],
    DEVNET_PROGRAM_ID,
  );
  const unknown: ConfigFixture = {
    dropId: 'unknown_config',
    pda,
    bump,
    dropSeed,
    collectionMint: COLLECTION,
    route: legacyRoute(TREASURY),
    size: 376,
    source: 'tombstone',
  };
  await assert.rejects(
    inspect(
      mockConnection({
        rows: [
          ...fixtures.map((fixture) => ({ fixture })),
          { fixture: unknown },
        ],
      }),
    ),
    /Unregistered on-chain:/,
  );
});

test('config audit rejects route, collection, PDA, schema-size, and executable mismatches', async () => {
  const fixtures = devnetFixtures();
  const target = fixtures.find((fixture) => fixture.source === 'tombstone');
  assert.ok(target);
  const rowFor = (data?: Buffer, executable?: boolean, pubkey?: PublicKey) =>
    fixtures.map((fixture) =>
      fixture === target
        ? { fixture, data, executable, pubkey }
        : { fixture },
    );

  await assert.rejects(
    inspect(
      mockConnection({
        rows: rowFor(configData(target, { treasury: COLLECTION })),
      }),
    ),
    /payment route mismatch/,
  );
  await assert.rejects(
    inspect(
      mockConnection({
        rows: rowFor(configData(target, { collectionMint: TREASURY })),
      }),
    ),
    /collection mismatch/,
  );
  await assert.rejects(
    inspect(
      mockConnection({
        rows: rowFor(undefined, false, PublicKey.default),
      }),
    ),
    /is not canonical for its embedded drop seed/,
  );
  await assert.rejects(
    inspect(
      mockConnection({
        rows: rowFor(Buffer.concat([configData(target), Buffer.from([0])])),
      }),
    ),
    /Unsupported discovered config layout/,
  );
  await assert.rejects(
    inspect(mockConnection({ rows: rowFor(undefined, true) })),
    /unexpectedly executable/,
  );
});

test('config audit rejects a response context older than minContextSlot', async () => {
  const fixtures = devnetFixtures();
  await assert.rejects(
    inspect(
      mockConnection({
        rows: fixtures.map((fixture) => ({ fixture })),
        contextSlot: 699,
      }),
      700,
    ),
    /older than required minContextSlot/,
  );
});

test('raw Node help exposes audit-only without requiring tsx', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      path.join(process.cwd(), 'scripts/upgrade-onchain.ts'),
      '--help',
    ],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--audit-only/);
  assert.match(result.stdout, /required for mutating mainnet/);
});

function preflightConfig(
  schema: SharedProgramConfigAudit['schema'],
  source: SharedProgramConfigAudit['source'] = 'active-registry',
): SharedProgramConfigAudit {
  return {
    dropId: 'preflight-fixture',
    source,
    ...(source === 'tombstone' ? { reason: 'historical-orphan' as const } : {}),
    configPda: PublicKey.default.toBase58(),
    size: schema === 'legacy' ? 376 : 488,
    schema,
    dropSeed: Buffer.alloc(32, 1).toString('hex'),
    bump: 1,
    collectionMint: COLLECTION,
    paymentRoute: schema === 'legacy' ? legacyRoute(TREASURY) : SPLIT_ROUTING,
  };
}

function upgradePreflightFixture(
  t: TestContext,
  configs: ReadonlyArray<SharedProgramConfigAudit>,
) {
  const root = mkdtempSync(path.join(tmpdir(), 'mons-shop-upgrade-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => undefined);
  const args: Parameters<typeof executeUpgrade>[0] = {
    opts: parseArgs(['little_swag_hoodies_devnet']),
    drop: DEPLOYMENT_DROPS.little_swag_hoodies_devnet,
    target: UPGRADE_PROGRAM_TARGETS.devnet,
    root,
    onchainDir: path.join(root, 'onchain'),
    registryPath: path.join(root, 'deploymentRegistry.ts'),
    solanaUrl: 'http://127.0.0.1:1',
    toolEnv: {},
  };
  const calls: string[] = [];
  const configPaths: string[] = [];
  const compatibilitySigners = new Set<string>();
  const stopped = new Error('Stopped before build preparation');
  const initialSignalListeners = ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
  t.after(() => {
    assert.deepEqual(
      ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal)),
      initialSignalListeners,
    );
    for (const filePath of configPaths) assert.equal(existsSync(filePath), false);
  });
  const effects: Parameters<typeof executeUpgrade>[1] = {
    captureGateState: async (input) => {
      calls.push('audit');
      assert.equal(input.stage, 'initial preflight');
      assert.equal(input.minContextSlot, 0);
      configPaths.push(input.solanaConfigPath);
      assert.match(readFileSync(input.solanaConfigPath, 'utf8'), /^keypair_path: ''$/m);
      const signerBytes = JSON.parse(input.signerInput);
      assert.equal(signerBytes.length, 64);
      const signer = Keypair.fromSecretKey(Uint8Array.from(signerBytes));
      compatibilitySigners.add(signer.publicKey.toBase58());
      return { ...gateState(1), configs };
    },
    runCommand: async (command, commandArgs) => {
      calls.push(`${command} ${commandArgs.join(' ')}`);
      throw stopped;
    },
    acquireRegistryLock: () => {
      calls.push('lock');
      throw stopped;
    },
  };
  return {
    calls,
    compatibilitySigners,
    stopped,
    run: (opts: Partial<typeof args.opts>) => executeUpgrade({
      ...args,
      opts: { ...args.opts, ...opts },
    }, effects),
  };
}

test('audit-only stops before preparation for every test and typecheck skip combination', async (t) => {
  const fixture = upgradePreflightFixture(t, [preflightConfig('split-payments-v1')]);
  for (const skipTests of [false, true]) {
    for (const skipTypecheck of [false, true]) {
      fixture.calls.length = 0;
      await fixture.run({ auditOnly: true, skipTests, skipTypecheck });
      assert.deepEqual(fixture.calls, ['audit']);
    }
  }
  assert.equal(fixture.compatibilitySigners.size, 4);
});

test('active and tombstoned split lineages reject skipped tests before build preparation', async (t) => {
  for (const source of ['active-registry', 'tombstone'] as const) {
    await t.test(source, async (t) => {
      const fixture = upgradePreflightFixture(t, [preflightConfig('split-payments-v1', source)]);
      for (const skipTypecheck of [false, true]) {
        fixture.calls.length = 0;
        await assert.rejects(
          fixture.run({ skipTests: true, skipTypecheck }),
          /--skip-tests is forbidden once a split-payments-v1 config exists/,
        );
        assert.deepEqual(fixture.calls, ['audit']);
      }
    });
  }
});

test('permitted preflights reach preparation without weakening the split mutation guard', async (t) => {
  const cases = [
    { name: 'legacy mutation', schema: 'legacy', skipTests: true, dryRun: false },
    { name: 'split dry run', schema: 'split-payments-v1', skipTests: true, dryRun: true },
    { name: 'split mutation with tests', schema: 'split-payments-v1', skipTests: false, dryRun: false },
  ] as const;
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const fixture = upgradePreflightFixture(t, [preflightConfig(scenario.schema)]);
      await assert.rejects(
        fixture.run({ skipTests: scenario.skipTests, dryRun: scenario.dryRun }),
        (error) => error === fixture.stopped,
      );
      assert.deepEqual(fixture.calls, ['audit', 'npm run typecheck']);
    });
  }
});

test('upgrade dry run preserves gate ordering while building and testing an isolated frozen ELF', async t => {
  for (const scenario of ['complete', 'cancelled', 'resume-hash-mismatch', 'expected-hash-mismatch'] as const) {
    await t.test(scenario, async t => {
      const root = mkdtempSync(path.join(tmpdir(), 'mons-upgrade-build-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      t.mock.method(console, 'log', () => undefined);
      const onchainDir = path.join(root, 'onchain');
      mkdirSync(path.join(onchainDir, 'programs/box_minter/src'), { recursive: true });
      mkdirSync(path.join(onchainDir, 'target/deploy'), { recursive: true });
      const originals = new Map([
        ['Cargo.lock', 'version = 3\n'],
        ['Cargo.toml', '[workspace]\n'],
        ['Anchor.toml', '[programs.devnet]\n'],
        ['programs/box_minter/src/lib.rs', 'original source'],
        ['target/deploy/box_minter.so', 'original build output'],
      ]);
      for (const [name, content] of originals) writeFileSync(path.join(onchainDir, name), content);
      const elf = Buffer.alloc(64);
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(elf);
      elf.writeUInt32LE(3, 48);
      const calls: string[] = [];
      const configPaths = new Set<string>();
      let workspace = '';
      let frozen = '';
      let locked = false;
      const beforeSignals = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
      const effects: Parameters<typeof executeUpgrade>[1] = {
        captureGateState: async input => {
          calls.push(input.stage);
          assert.equal(input.cwd, onchainDir);
          assert.equal(locked, input.stage !== 'initial preflight');
          configPaths.add(input.solanaConfigPath);
          return { ...gateState(1), program: captureStableProgramSnapshot({
            expectedProgramId: DEVNET_PROGRAM_ID.toBase58(), stage: 'upgrade fixture',
            readShow: () => showInfo({ dataLen: 128 }), dumpImage: () => Buffer.alloc(128, 1),
          }) };
        },
        acquireRegistryLock: () => {
          assert.equal(locked, false);
          locked = true;
          calls.push('lock');
          return () => { locked = false; calls.push('unlock'); return true; };
        },
        runCommand: async (command, args, options) => {
          if (command === 'npm') { calls.push('typecheck'); return; }
          assert.notEqual(options?.cwd, onchainDir);
          assert.ok(options?.cwd);
          workspace = options.cwd;
          assert.ok(options.cancellation);
          assert.equal(options.env?.CARGO_TARGET_DIR, path.join(workspace, 'target'));
          assert.ok(args.includes('--locked'));
          if (command === 'anchor') {
            calls.push('build');
            assert.equal(locked, true);
            assert.ok(args.includes('no-idl,no-log-ix-name,shared-devnet-program-id'));
            mkdirSync(path.join(workspace, 'target/deploy'), { recursive: true });
            writeFileSync(path.join(workspace, 'target/deploy/box_minter.so'), elf);
            if (scenario === 'cancelled') throw new CommandCancelledError('SIGTERM');
          } else if (command === 'cargo' && args.includes('--lib')) {
            calls.push('host');
            assert.equal(locked, false);
          } else {
            assert.equal(command, 'cargo');
            assert.ok(args.includes('split_payments_sbf'));
            assert.ok(args.includes('sbf-tests,shared-devnet-program-id'));
            calls.push('exact-ELF');
            assert.equal(locked, true);
            assert.ok(options.env?.BOX_MINTER_SBF_PATH);
            frozen = options.env.BOX_MINTER_SBF_PATH;
            assert.deepEqual(readFileSync(frozen), elf);
          }
        },
      };
      const execution = executeUpgrade({
        opts: { ...parseArgs(['little_swag_hoodies_devnet']), dryRun: true,
          ...(scenario === 'complete' ? { expectedElfSha256: createHash('sha256').update(elf).digest('hex') } : {}),
          ...(scenario === 'expected-hash-mismatch' ? { expectedElfSha256: '0'.repeat(64) } : {}),
          ...(scenario === 'resume-hash-mismatch' ? { resumeElfSha256: '0'.repeat(64) } : {}) },
        drop: DEPLOYMENT_DROPS.little_swag_hoodies_devnet,
        target: UPGRADE_PROGRAM_TARGETS.devnet,
        root, onchainDir, registryPath: path.join(root, 'registry.ts'), solanaUrl: 'http://127.0.0.1:1', toolEnv: {},
      }, effects);
      if (scenario === 'complete') await execution;
      else await assert.rejects(execution, scenario === 'cancelled' ? /interrupted by SIGTERM/
        : scenario === 'expected-hash-mismatch' ? /Approved ELF hash mismatch/ : /Recovered-buffer ELF hash mismatch/);
      assert.deepEqual(calls, ['initial preflight', 'typecheck', 'host', 'lock', 'pre-build gate', 'build',
        ...(scenario !== 'cancelled' ? ['exact-ELF'] : []), ...(scenario === 'complete' ? ['post-build baseline'] : []), 'unlock']);
      assert.equal(locked, false);
      assert.equal(existsSync(workspace), false);
      if (frozen) assert.equal(existsSync(frozen), false);
      for (const configPath of configPaths) assert.equal(existsSync(configPath), false);
      for (const [name, content] of originals) assert.equal(readFileSync(path.join(onchainDir, name), 'utf8'), content);
      assert.deepEqual(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal)), beforeSignals);
    });
  }
});

test('invalid and mismatched upgrade authorities never reach the keypair writer', () => {
  const authority = Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 1));
  let writes = 0;
  const writeKeypair = () => {
    writes += 1;
    return '/unused-authority.json';
  };
  assert.throws(() => writeVerifiedUpgradeAuthority({
    input: 'not a private key',
    expectedAuthority: authority.publicKey.toBase58(),
    writeKeypair,
  }));
  assert.throws(() => writeVerifiedUpgradeAuthority({
    input: JSON.stringify(Array.from(authority.secretKey)),
    expectedAuthority: TREASURY,
    writeKeypair,
  }), {
    message: `Private key does not match the deployed upgrade authority.\n` +
      `Expected: ${TREASURY}\nGot     : ${authority.publicKey.toBase58()}`,
  });
  assert.equal(writes, 0);
});

test('verified upgrade authorities write once and return the path for cleanup', () => {
  const authority = Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 1));
  const authorityPubkey = authority.publicKey.toBase58();
  for (const input of [JSON.stringify(Array.from(authority.secretKey)), bs58.encode(authority.secretKey)]) {
    let writes = 0;
    const result = writeVerifiedUpgradeAuthority({
      input,
      expectedAuthority: authorityPubkey,
      writeKeypair: (keypair, prefix) => {
        writes += 1;
        assert.equal(keypair.publicKey.toBase58(), authorityPubkey);
        assert.equal(prefix, 'mons-shop-upgrade-authority');
        return '/verified-authority.json';
      },
    });
    assert.equal(writes, 1);
    assert.deepEqual(result, { authorityPubkey, keypairPath: '/verified-authority.json' });
  }
});

test('program inspection sends its compatibility signer through stdin and parses the response', async () => {
  const signerInput = JSON.stringify(Array.from(Keypair.fromSeed(new Uint8Array(32)).secretKey));
  const cancellation = new CommandCancellationController();
  const args = {
    programId: DEVNET_PROGRAM_ID.toBase58(),
    solanaUrl: 'http://127.0.0.1:1',
    solanaConfigPath: '/temporary-solana-config.yml',
    signerInput,
    cwd: '/temporary-onchain',
    env: { PREFLIGHT_FIXTURE: 'true' },
    cancellation,
    allowAfterCancellation: true,
  };
  let calls = 0;
  const result = await readProgramShow(args, async (command, commandArgs, options) => {
    calls += 1;
    assert.equal(command, 'solana');
    assert.deepEqual(commandArgs, buildProgramShowArgs(args));
    assert.equal(commandArgs[commandArgs.indexOf('--keypair') + 1], '-');
    assert.deepEqual(options, {
      cwd: args.cwd,
      env: args.env,
      stdin: signerInput,
      sensitiveRpcUrl: args.solanaUrl,
      cancellation,
      allowAfterCancellation: true,
    });
    return JSON.stringify(showInfo());
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, showInfo());
  await assert.rejects(readProgramShow(args, async () => 'invalid JSON'), {
    message: `solana program show returned invalid JSON for ${args.programId}`,
  });
});


test('Worker upgrade retains canonical gates and cleans up when initial readiness fails', async t => {
  for (const scenario of ['upgrade', 'shrunk-upgrade', 'already-current', 'initial-failure', 'dry-run-failure'] as const) {
    await t.test(scenario, async t => {
      const root = mkdtempSync(path.join(tmpdir(), 'mons-worker-upgrade-cli-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      t.mock.method(console, 'log', () => undefined);
      const onchainDir = path.join(root, 'onchain');
      mkdirSync(path.join(onchainDir, 'programs/box_minter/src'), { recursive: true });
      for (const [name, value] of Object.entries({ 'Cargo.lock': 'version = 3', 'Cargo.toml': '[workspace]', 'Anchor.toml': '[programs.mainnet]', 'programs/box_minter/src/lib.rs': 'source' })) writeFileSync(path.join(onchainDir, name), value);
      const elf = Buffer.alloc(64); elf.set([127, 69, 76, 70, 2, 1]); elf.writeUInt32LE(3, 48);
      const expected = createHash('sha256').update(elf).digest('hex');
      const programId = new PublicKey(SOLANA_SHARED_MINTER_PROGRAM);
      const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'))[0];
      const image = Buffer.alloc(128); elf.copy(image);
      let locked = false, upgraded = scenario === 'already-current', calls = 0, cleaned = 0;
      const effects: Parameters<typeof executeUpgrade>[1] = {
        captureGateState: async input => {
          if (scenario === 'initial-failure' || scenario === 'dry-run-failure') throw new Error('Initial audit failed');
          assert.equal(locked, input.stage !== 'initial preflight');
          return { minContextSlot: upgraded ? 200 : 100, configs: [], program: captureStableProgramSnapshot({
            expectedProgramId: programId.toBase58(), stage: 'worker integration test',
            readShow: () => ({ programId: programId.toBase58(), programdataAddress: programData.toBase58(), owner: 'BPFLoaderUpgradeab1e11111111111111111111111', authority: SOLANA_LEGACY_RESTORATION_ADMIN, dataLen: scenario === 'shrunk-upgrade' && upgraded ? 64 : 128, lastDeploySlot: upgraded ? 200 : 100, lamports: 1_000_000 }),
            dumpImage: () => upgraded ? (scenario === 'shrunk-upgrade' ? elf : image) : Buffer.alloc(128, 9),
          }) };
        },
        runCommand: async (command, _args, options) => {
          assert.notEqual(command, 'solana', 'Worker mode must never invoke CLI signing');
          if (command === 'anchor') {
            mkdirSync(path.join(options!.cwd!, 'target/deploy'), { recursive: true });
            writeFileSync(path.join(options!.cwd!, 'target/deploy/box_minter.so'), elf);
          }
        },
        acquireRegistryLock: () => { assert.equal(locked, false); locked = true; return () => { locked = false; return true; }; },
        runWorkerUpgrade: async options => {
          assert(locked); assert(options.write); assert.equal(options.expectedElfSha256, expected);
          assert.equal(options.authority, SOLANA_LEGACY_RESTORATION_ADMIN);
          assert(options.localBinary.equals(elf)); calls++;
          await options.assertReady(); upgraded = true; await options.verifyUpgrade(200, scenario === 'shrunk-upgrade' ? 64 : 128);
          return { mode: 'already-current', programId: programId.toBase58(), buffer: PublicKey.default.toBase58(), elfSha256: expected, elfBytes: 64, writeTransactions: 1, batches: 1, costs: { bufferRentLamports: 0, bufferFundingLamports: 0, estimatedFeesLamports: 0, maxFeesLamports: 0 }, finalizedSlot: 200, expectedPayloadBytes: scenario === 'shrunk-upgrade' ? 64 : 128, cleanupComplete: true };
        },
        recoverWorkerUpgrade: async () => { cleaned++; return { mode: 'recovered', cleanupComplete: true }; },
      };
      const execute = executeUpgrade({ opts: parseArgs(['card_nft_2', '--worker-signer', '--expected-elf-sha256', expected, scenario === 'dry-run-failure' ? '--dry-run' : '--yes']), drop: DEPLOYMENT_DROPS.card_nft_2, target: UPGRADE_PROGRAM_TARGETS['mainnet-beta'], root, onchainDir, registryPath: path.join(root, 'registry.ts'), solanaUrl: 'http://127.0.0.1:1', toolEnv: {} }, effects);
      if (scenario === 'initial-failure' || scenario === 'dry-run-failure') { await assert.rejects(execute, /Initial audit failed/); assert.equal(cleaned, scenario === 'dry-run-failure' ? 0 : 1); assert.equal(calls, 0); }
      else { await execute; assert.equal(calls, 1); assert.equal(cleaned, 0); }
      assert.equal(locked, false);
    });
  }
});
