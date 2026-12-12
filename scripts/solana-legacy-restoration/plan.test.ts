import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PublicKey, SystemProgram, type AccountInfo, type Connection } from '@solana/web3.js';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_LEGACY_RETIREMENT_SLOT, SOLANA_SHARED_MINTER_PROGRAM } from '../../shared/solanaLegacyRestoration.ts';
import { SOLANA_LEGACY_RESTORATION_ADMIN, SOLANA_LEGACY_RETIREMENT_SIGNATURE } from '../shared/retiredDropImport.ts';
import { BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED, BOX_MINTER_CONFIG_DISCRIMINATOR, decodeBoxMinterConfigData } from '../../shared/boxMinterConfigCodec.ts';
import { BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, MPL_CORE_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS, SPL_NOOP_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { assertImportedConfig, collectionFingerprint, observeStepAccounts, parseCoreIdentity, readDrop, validateStepSimulation } from './chain.ts';
import { parseArgs } from './cli.ts';
import { buildMigrationSteps, metadataIdentity, operationId, planHash, sha256, uriStepState, validatePlan, type AssetPlan, type FrozenAccount, type FrozenDrop, type RestorationPlan } from './plan.ts';
import { coreGrowthRentLamports, importRentShortfall, requirePrivateBundle, validateElf, withBundleLock, workerJournalState } from './runner.ts';
import { fetchMetadataBytes } from './metadata.ts';
import { validateBuildEvidence } from './buildEvidence.ts';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/retired-configs.json', import.meta.url), 'utf8')) as Record<string, { configBase64: string; collectionBase64: string }>;
const address = (seed: number) => new PublicKey(Buffer.from(sha256(`fixture-${seed}`), 'hex')).toBase58();
const account = (owner: string, data: Buffer): AccountInfo<Buffer> => ({ owner: new PublicKey(owner), data, lamports: 1_000_000, executable: false, rentEpoch: 0 });
function frozen(addressValue: string, owner: string, data = Buffer.from([0])): FrozenAccount { return { address: addressValue, owner, bytes: data.length, lamports: 1_000_000, dataBase64: data.toString('base64'), dataSha256: sha256(data) }; }
function string(value: string) { const size = Buffer.alloc(4); size.writeUInt32LE(Buffer.byteLength(value)); return Buffer.concat([size, Buffer.from(value)]); }
function integer(value: number, length = 4) { const data = Buffer.alloc(length); length === 8 ? data.writeBigUInt64LE(BigInt(value)) : data.writeUIntLE(value, 0, length); return data; }
function assetBytes(owner: string, collection: string, name: string, uri: string) { return Buffer.concat([Buffer.from([1]), new PublicKey(owner).toBuffer(), Buffer.from([2]), new PublicKey(collection).toBuffer(), string(name), string(uri), Buffer.from([0])]); }
function makeDrop(index = 0, count = 19): FrozenDrop {
  const spec = SOLANA_LEGACY_RESTORATION_SPECS[index], fixture = fixtures[spec.dropId];
  return { dropId: spec.dropId, legacyConfig: frozen(spec.legacyConfig, spec.legacyProgramId, Buffer.from(fixture.configBase64, 'base64')), collection: frozen(spec.collection, MPL_CORE_PROGRAM_ADDRESS, Buffer.from(fixture.collectionBase64, 'base64')), tree: frozen(spec.tree, address(80)), treeConfig: frozen(spec.treeConfig, address(81)), lookupTable: frozen(spec.lookupTable, address(82)), delegates: [SOLANA_LEGACY_RESTORATION_ADMIN], lookupAddresses: [spec.legacyProgramId, spec.legacyConfig], assets: Array.from({ length: count }, (_, i): AssetPlan => ({ address: address(i + 1), ownerAtPreparation: address(100), name: `box ${i + 1}`, sourceUri: `${spec.legacyMetadataBase}/json/boxes/${i + 1}.json`, targetUri: `${spec.metadataBase}/b${i + 1}.json`, referenceId: i + 1, kind: 'box', accountSha256: 'a'.repeat(64), metadataSha256: 'b'.repeat(64) })) };
}
function makePlan(drop = makeDrop()): RestorationPlan {
  return { version: 1, cluster: 'mainnet-beta', authority: SOLANA_LEGACY_RESTORATION_ADMIN, preparedAt: '2026-12-11T14:00:00Z', preparationSlot: SOLANA_LEGACY_RETIREMENT_SLOT, retirement: { signature: SOLANA_LEGACY_RETIREMENT_SIGNATURE, slot: SOLANA_LEGACY_RETIREMENT_SLOT, receiptSha256: 'c'.repeat(64) }, buildEvidence: { file: 'build-report.json', sha256: 'a'.repeat(64) }, sharedProgram: { programId: SOLANA_SHARED_MINTER_PROGRAM, programData: address(90), observedDeploymentSlot: 1, observedPayloadSha256: 'd'.repeat(64), observedPayloadBytes: 100, observedLamports: 100, expectedElfSha256: 'e'.repeat(64), expectedElfBytes: 100, minimumExtendBytes: 0, estimatedProgramRentLamports: 100 }, sourceHashes: {}, cdnManifestSha256: 'f'.repeat(64), drops: [drop], steps: buildMigrationSteps([drop]) };
}
function importedBytes(index: number, changes: Partial<{ minted: number; started: boolean; uri: string }> = {}) {
  const spec = SOLANA_LEGACY_RESTORATION_SPECS[index], source = decodeBoxMinterConfigData(Buffer.from(fixtures[spec.dropId].configBase64, 'base64'));
  const [, bump] = PublicKey.findProgramAddressSync([Buffer.from('config'), Buffer.from(spec.dropSeed, 'hex')], new PublicKey(SOLANA_SHARED_MINTER_PROGRAM));
  const raw = Buffer.concat([Buffer.from(BOX_MINTER_CONFIG_DISCRIMINATOR), Buffer.from(source.admin), Buffer.from(source.treasury), Buffer.from(source.coreCollection), integer(Number(source.priceLamports), 8), integer(Number(source.discountPriceLamports), 8), Buffer.from(source.discountMerkleRoot), integer(source.maxSupply), Buffer.from([source.maxPerTx, source.itemsPerBox]), integer(changes.minted ?? spec.maxSupply), string(source.namePrefix), string(source.symbol), string(changes.uri ?? spec.metadataBase), Buffer.from([changes.started ? 1 : 0, bump, source.discountMintsPerWallet]), string(source.figureNamePrefix), Buffer.alloc(37), Buffer.from(spec.dropSeed, 'hex')]);
  const output = Buffer.alloc(BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED); raw.copy(output); return output;
}

test('compact mapping preserves IDs and rejects receipts, lookalikes, queries and out-of-range values', () => {
  for (const spec of SOLANA_LEGACY_RESTORATION_SPECS) {
    assert.equal(metadataIdentity(spec, `${spec.legacyMetadataBase}/json/boxes/1.json`).targetUri, `${spec.metadataBase}/b1.json`);
    assert.equal(metadataIdentity(spec, `${spec.historicalMetadataBase}/json/figures/${spec.maxSupply * spec.itemsPerBox}.json`).targetUri, `${spec.metadataBase}/f${spec.maxSupply * spec.itemsPerBox}.json`);
    assert.equal(metadataIdentity(spec, `${spec.metadataBase}/b1.json`).kind, 'box');
    for (const uri of [`${spec.legacyMetadataBase}-evil/json/boxes/1.json`, `${spec.legacyMetadataBase}/json/boxes/01.json`, `${spec.metadataBase}/b0.json`, `${spec.metadataBase}/b${spec.maxSupply + 1}.json`, `${spec.metadataBase}/b1.json?x=1`, `${spec.metadataBase}/rb1.json`, `${spec.legacyMetadataBase}/json/receipts/boxes/1.json`]) assert.throws(() => metadataIdentity(spec, uri));
  }
});

test('transaction batches are deterministic, bounded and cover each NFT exactly once', () => {
  const drop = makeDrop(0, 333), first = buildMigrationSteps([drop]), shuffled = buildMigrationSteps([{ ...drop, assets: [...drop.assets].reverse() }]);
  assert.deepEqual(first, shuffled);
  assert.deepEqual(first.filter((step) => step.kind === 'uris').flatMap((step) => step.assetAddresses).sort(), drop.assets.map((asset) => asset.address).sort());
  for (const step of first) {
    assert(step.transactionBytes <= 1232 && step.computeUnitLimit <= 1_400_000);
    if (step.kind === 'uris') {
      assert(step.assetAddresses.length <= 8);
      const writable = new Set(step.instructions.flatMap((ix) => ix.keys.filter((key) => key.isWritable).map((key) => key.address)));
      assert.deepEqual([...writable].sort(), [SOLANA_LEGACY_RESTORATION_ADMIN, ...step.assetAddresses].sort());
    }
  }
});

test('a frozen plan rejects injected instructions, omitted batches and substitutions', () => {
  const plan = makePlan(); validatePlan(plan);
  for (const change of [
    (value: RestorationPlan) => { value.authority = address(70); },
    (value: RestorationPlan) => { value.steps.pop(); },
    (value: RestorationPlan) => { value.steps[0].instructions[1].keys[0].address = address(71); },
    (value: RestorationPlan) => { value.drops[0].assets[0].targetUri = 'https://example.com/b1.json'; },
    (value: RestorationPlan) => { value.drops[0].legacyConfig.owner = SOLANA_SHARED_MINTER_PROGRAM; },
    (value: RestorationPlan) => { value.steps[0].estimatedFeeLamports = 10001; },
  ]) { const altered = structuredClone(plan); change(altered); assert.throws(() => validatePlan(altered)); }
  assert.equal(operationId(plan, plan.steps[0]), operationId(structuredClone(plan), plan.steps[0]));
  assert.notEqual(planHash(plan), planHash({ ...plan, preparedAt: '2026-12-12T14:00:00Z' }));
});

test('already compact metadata is not rewritten and mixed batches never silently replace their intent', () => {
  const drop = makeDrop(0, 3), [one, two, three] = drop.assets;
  drop.assets[0] = { ...one, sourceUri: one.targetUri };
  assert.deepEqual(buildMigrationSteps([drop]).filter((step) => step.kind === 'uris').flatMap((step) => step.assetAddresses).sort(), [two.address, three.address].sort());
  assert.equal(uriStepState([two, three], [two.sourceUri, three.sourceUri]), 'needed');
  assert.equal(uriStepState([two, three], [two.targetUri, three.targetUri]), 'complete');
  assert.equal(uriStepState([two, three], [two.targetUri, three.sourceUri]), 'mixed');
  assert.throws(() => uriStepState([two], ['https://example.com/changed.json']));
});

test('imported configs require exact source fields, exhausted counters and minting disabled', () => {
  SOLANA_LEGACY_RESTORATION_SPECS.forEach((spec, index) => {
    const source = Buffer.from(fixtures[spec.dropId].configBase64, 'base64');
    assertImportedConfig(account(SOLANA_SHARED_MINTER_PROGRAM, importedBytes(index)), spec, source);
    for (const changes of [{ minted: 0 }, { started: true }, { uri: spec.legacyMetadataBase }]) assert.throws(() => assertImportedConfig(account(SOLANA_SHARED_MINTER_PROGRAM, importedBytes(index, changes)), spec, source));
    assert.throws(() => assertImportedConfig(account(spec.legacyProgramId, importedBytes(index)), spec, source));
  });
});

test('prefunded import destinations remain needed while initialized configs remain strictly checked', () => {
  SOLANA_LEGACY_RESTORATION_SPECS.forEach((spec, index) => {
    const plan = makePlan(makeDrop(index, 1)), step = plan.steps.find((entry) => entry.kind === 'import')!;
    const source = account(spec.legacyProgramId, Buffer.from(fixtures[spec.dropId].configBase64, 'base64'));
    const collection = account(MPL_CORE_PROGRAM_ADDRESS, Buffer.from(fixtures[spec.dropId].collectionBase64, 'base64'));
    const stub = account(SystemProgram.programId.toBase58(), Buffer.alloc(0));
    for (const destination of [null, stub]) assert.equal(observeStepAccounts(plan, step, [destination, source, collection]).state, 'needed');
    assert.equal(observeStepAccounts(plan, step, [account(SOLANA_SHARED_MINTER_PROGRAM, importedBytes(index)), source, collection]).state, 'complete');
    for (const invalid of [
      { ...stub, executable: true },
      { ...stub, data: Buffer.from([0]) },
      account(spec.legacyProgramId, Buffer.alloc(0)),
      account(SOLANA_SHARED_MINTER_PROGRAM, importedBytes(index, { minted: 0 })),
    ]) assert.throws(() => observeStepAccounts(plan, step, [invalid, source, collection]));
  });
});

test('drop reads accept prefunded retired ProgramData without treating a destination stub as imported', async () => {
  for (const [index, spec] of SOLANA_LEGACY_RESTORATION_SPECS.entries()) {
    const tree = Buffer.alloc(56); tree[0] = 1; tree.writeUInt32LE(64, 2); tree.writeUInt32LE(14, 6);
    new PublicKey(spec.treeConfig).toBuffer().copy(tree, 10);
    const treeConfig = Buffer.alloc(96); treeConfig.set([122, 245, 175, 248, 171, 34, 0, 207]);
    new PublicKey(SOLANA_LEGACY_RESTORATION_ADMIN).toBuffer().copy(treeConfig, 8);
    new PublicKey(SOLANA_LEGACY_RESTORATION_ADMIN).toBuffer().copy(treeConfig, 40);
    treeConfig.writeBigUInt64LE(16384n, 72); treeConfig[90] = 1;
    const table = Buffer.alloc(56); table.writeUInt32LE(1); table.writeBigUInt64LE(0xffffffffffffffffn, 4); table[21] = 1;
    new PublicKey(SOLANA_LEGACY_RESTORATION_ADMIN).toBuffer().copy(table, 22);
    const imported = account(SOLANA_SHARED_MINTER_PROGRAM, importedBytes(index));
    const stub = account(SystemProgram.programId.toBase58(), Buffer.alloc(0));
    const connection = (retiredProgramData: AccountInfo<Buffer> | null, target: AccountInfo<Buffer> | null) => ({
      getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
        assert.equal(keys[5].toBase58(), spec.legacyProgramData);
        assert.equal(keys[6].toBase58(), spec.sharedConfig);
        return { context: { slot: SOLANA_LEGACY_RETIREMENT_SLOT }, value: [
          account(spec.legacyProgramId, Buffer.from(fixtures[spec.dropId].configBase64, 'base64')),
          account(MPL_CORE_PROGRAM_ADDRESS, Buffer.from(fixtures[spec.dropId].collectionBase64, 'base64')),
          account(MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, tree), account(BUBBLEGUM_PROGRAM_ADDRESS, treeConfig),
          account('AddressLookupTab1e1111111111111111111111111', table), retiredProgramData, target,
        ] };
      },
    }) as unknown as Connection;
    for (const retiredProgramData of [null, stub]) {
      for (const target of [null, stub, imported]) {
        assert.equal((await readDrop(connection(retiredProgramData, target), spec)).sharedConfig, target === imported ? imported : null);
      }
    }
    for (const invalid of [
      { ...stub, owner: new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111') },
      { ...stub, data: Buffer.from([0]) },
      { ...stub, executable: true },
    ]) await assert.rejects(readDrop(connection(invalid, null), spec), /Legacy ProgramData must remain retired/);
  }
});

test('URI simulation checks current holder ownership and preserves NFT metadata identity', () => {
  const drop = makeDrop(0, 1), plan = makePlan(drop), step = plan.steps.find((value) => value.kind === 'uris')!, asset = drop.assets[0], spec = SOLANA_LEGACY_RESTORATION_SPECS[0];
  const collection = account(MPL_CORE_PROGRAM_ADDRESS, Buffer.from(fixtures[drop.dropId].collectionBase64, 'base64'));
  const currentOwner = address(120);
  const before = observeStepAccounts(plan, step, [collection, account(MPL_CORE_PROGRAM_ADDRESS, assetBytes(currentOwner, spec.collection, asset.name, asset.sourceUri))]);
  assert.equal(before.owners[asset.address], currentOwner);
  const simulation = (owner: string) => ({ err: null, logs: [], accounts: [collection, account(MPL_CORE_PROGRAM_ADDRESS, assetBytes(owner, spec.collection, asset.name, asset.targetUri))].map((value) => ({ ...value, owner: value.owner.toBase58(), data: [value.data.toString('base64'), 'base64'] as [string, string] })) });
  validateStepSimulation(plan, step, before, simulation(currentOwner));
  assert.throws(() => validateStepSimulation(plan, step, before, simulation(asset.ownerAtPreparation)), /ownership/);
  assert.throws(() => parseCoreIdentity(Buffer.concat([assetBytes(currentOwner, spec.collection, asset.name, asset.sourceUri), Buffer.from([3])])), /plugins/);
  assert.equal(collectionFingerprint(collection.data, spec), before.collectionFingerprint);
});

test('unresolved signed or uploaded operations must resume even when target state already exists', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'restoration-journal-'));
  try {
    const id = 'restore-test-import-0', directory = path.join(root, '.operations/worker-transactions', id);
    assert.equal(workerJournalState(root, id), 'absent');
    mkdirSync(directory, { recursive: true });
    const write = (value: object) => writeFileSync(path.join(directory, 'journal.json'), JSON.stringify({ version: 1, operationId: id, ...value }));
    write({ uploadStarted: false }); assert.equal(workerJournalState(root, id), 'inactive');
    write({ uploadStarted: true }); assert.equal(workerJournalState(root, id), 'settlement-required');
    write({ signed: { signature: 'saved' }, cleanup: { expired: true } }); assert.equal(workerJournalState(root, id), 'settlement-required');
    write({ signed: { signature: 'saved' }, finalized: { slot: 1, feeLamports: 5000 }, cleanup: { expired: true } }); assert.equal(workerJournalState(root, id), 'complete');
    const duplicate = path.join(root, '.cache/worker-transactions', id); mkdirSync(duplicate, { recursive: true }); writeFileSync(path.join(duplicate, 'journal.json'), '{}');
    assert.throws(() => workerJournalState(root, id), /Duplicate/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('commands fail closed unless apply is explicitly authorized and bundles are private', () => {
  assert.throws(() => parseArgs(['apply', '--plan', '.operations/example']));
  assert.throws(() => parseArgs(['prepare', '--out', '.operations/example', '--elf', 'program.so', '--cdn-manifest', 'cdn.json', '--write']));
  assert.throws(() => parseArgs(['verify', '--plan', '.operations/example', '--write']));
  assert.equal(parseArgs(['apply', '--plan', '.operations/example', '--write']).write, true);
  assert.throws(() => requirePrivateBundle('/tmp/public', '/tmp/repo'));
  assert.equal(requirePrivateBundle('/tmp/repo/.operations/run', '/tmp/repo'), '/tmp/repo/.operations/run');
  const elf = Buffer.alloc(64); Buffer.from([127, 69, 76, 70, 2, 1]).copy(elf); elf.writeUInt32LE(3, 48); validateElf(elf);
  elf.writeUInt32LE(0, 48); assert.throws(() => validateElf(elf), /SBPF v3/);
});

test('bundle lock excludes concurrent apply and never removes an existing stale lock automatically', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'restoration-lock-'));
  try {
    await withBundleLock(directory, async () => {
      assert.equal(readFileSync(path.join(directory, 'apply.lock'), 'utf8'), String(process.pid));
      await assert.rejects(withBundleLock(directory, async () => {}), /locked by PID/);
    });
    await assert.rejects(withBundleLock(directory, async () => { throw new Error('interrupted'); }), /interrupted/);
    writeFileSync(path.join(directory, 'apply.lock'), '999999999');
    await assert.rejects(withBundleLock(directory, async () => {}), /999999999/);
    assert.equal(readFileSync(path.join(directory, 'apply.lock'), 'utf8'), '999999999');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('metadata download retries transport and body failures but bounds size and rejects permanent failures', async () => {
  let attempts = 0;
  const fetchImpl: typeof fetch = async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('network unavailable');
    if (attempts === 2) return new Response(new ReadableStream({ start(controller) { controller.error(new Error('body interrupted')); } }), { headers: { 'content-type': 'application/json' } });
    return new Response('{"id":1}', { headers: { 'content-type': 'application/json' } });
  };
  assert.equal((await fetchMetadataBytes('https://example.com/f1.json', fetchImpl, async () => {})).toString(), '{"id":1}');
  assert.equal(attempts, 3);
  let largeAttempts = 0;
  await assert.rejects(fetchMetadataBytes('https://example.com/large.json', async () => { largeAttempts++; return new Response('x', { headers: { 'content-type': 'application/json', 'content-length': String(1024 * 1024 + 1) } }); }, async () => {}), /size bound/);
  assert.equal(largeAttempts, 1);
  await assert.rejects(fetchMetadataBytes('https://example.com/missing.json', async () => new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }), async () => {}), /unavailable/);
});

test('Core plugin growth reserves the rent delta even when the collection is already overfunded', () => {
  assert.equal(coreGrowthRentLamports(1_143_300, 1_225_700), 82_400);
  assert.equal(coreGrowthRentLamports(1_143_300, 1_143_300), 0);
  assert.throws(() => coreGrowthRentLamports(1_225_700, 1_143_300));
});

test('import rent accounts for prefunding without charging an existing imported config again', () => {
  const minimum = 1_297_800;
  const prefunded = { ...account('11111111111111111111111111111111', Buffer.alloc(0)), lamports: 1_000_000 };
  assert.equal(importRentShortfall(null, minimum), minimum);
  assert.equal(importRentShortfall(prefunded, minimum), 297_800);
  assert.equal(importRentShortfall({ ...prefunded, lamports: 2_000_000 }, minimum), 0);
  assert.equal(importRentShortfall(account(SOLANA_SHARED_MINTER_PROGRAM, importedBytes(0)), minimum), 0);
});

test('build evidence binds the tested v3 artifact, exact source tree and both required suites', () => {
  const elf = Buffer.alloc(64); Buffer.from([127, 69, 76, 70, 2, 1]).copy(elf); elf.writeUInt32LE(3, 48);
  const sources = ['onchain/Anchor.toml', 'onchain/Cargo.lock', 'onchain/Cargo.toml', 'onchain/programs/box_minter/Cargo.toml', 'onchain/programs/box_minter/src/lib.rs', 'onchain/programs/box_minter/src/retired_drop.rs', 'onchain/programs/box_minter/tests/split_payments_sbf.rs', 'onchain/programs/box_minter/tests/support/retired_drop_existing_programs.rs'];
  const dependencies = { mpl_core: MPL_CORE_PROGRAM_ADDRESS, bubblegum: BUBBLEGUM_PROGRAM_ADDRESS, compression: MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, mpl_noop: MPL_NOOP_PROGRAM_ADDRESS, spl_noop: SPL_NOOP_PROGRAM_ADDRESS };
  const evidence = { status: 'built-and-tested', cluster: 'mainnet-beta', builtAt: '2026-12-11T14:00:00Z', sha256: sha256(elf), bytes: elf.length, sbpfVersion: 3, noSignaturesOrBroadcasts: true, sourceHashes: Object.fromEntries(sources.map((file) => [file, sha256(file)])), tests: ['split_payments_sbf', 'retired_drop_existing_programs'], dependencies: Object.entries(dependencies).map(([name, address]) => ({ name, address, bytes: 64, sha256: 'a'.repeat(64), elfFlags: 0 })) };
  assert.equal(validateBuildEvidence(evidence, elf, (file) => Buffer.from(file)).sha256, sha256(elf));
  assert.throws(() => validateBuildEvidence(undefined, elf, (file) => Buffer.from(file)), /required/);
  assert.throws(() => validateBuildEvidence({ ...evidence, status: 'built-only' }, elf, (file) => Buffer.from(file)), /tested/);
  assert.throws(() => validateBuildEvidence({ ...evidence, sha256: 'b'.repeat(64) }, elf, (file) => Buffer.from(file)), /another ELF/);
  assert.throws(() => validateBuildEvidence({ ...evidence, tests: ['split_payments_sbf'] }, elf, (file) => Buffer.from(file)), /suites/);
  assert.throws(() => validateBuildEvidence(evidence, elf, () => Buffer.from('changed source')), /source changed/);
  const incomplete = structuredClone(evidence); delete incomplete.sourceHashes['onchain/programs/box_minter/src/retired_drop.rs'];
  assert.throws(() => validateBuildEvidence(incomplete, elf, (file) => Buffer.from(file)), /coverage/);
  const malformed = structuredClone(evidence); malformed.sourceHashes['onchain/../../outside'] = 'a'.repeat(64);
  assert.throws(() => validateBuildEvidence(malformed, elf, (file) => Buffer.from(file)), /source path/);
});
