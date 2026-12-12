import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey, type Connection } from '@solana/web3.js';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_LEGACY_RETIREMENT_SLOT, SOLANA_SHARED_MINTER_PROGRAM } from '../../shared/solanaLegacyRestoration.ts';
import { isAbsentOrEmptySystemAccount, SOLANA_LEGACY_RESTORATION_ADMIN, SOLANA_LEGACY_RETIREMENT_SIGNATURE } from '../shared/retiredDropImport.ts';
import { BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED } from '../../shared/boxMinterConfigCodec.ts';
import { createScriptSolanaConnection } from '../shared/solanaRpcEnvironment.ts';
import { writeDurableFile } from '../shared/durableFile.ts';
import { buildTransaction } from '../ops/worker-transaction/transaction.ts';
import { runWorkerTransaction, type WorkerTransactionOperation } from '../ops/worker-transaction/index.ts';
import { collectionFingerprint, observeStep, readAssets, readDrop, readSharedProgram, stepAccounts, validateStepSimulation, verifyPlanCompletion, type StepObservation } from './chain.ts';
import { buildMigrationSteps, decodeInstruction, operationId, planHash, restorationSpec, sha256, validatePlan, type AssetPlan, type FrozenDrop, type MigrationStep, type RestorationPlan } from './plan.ts';
import { fetchMetadataBytes } from './metadata.ts';
import { validateBuildEvidence, verifyBuildDependencies } from './buildEvidence.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOURCE_FILES = [
  'shared/solanaLegacyRestoration.ts', 'shared/boxMinterConfigCodec.ts', 'scripts/shared/retiredDropImport.ts',
  'shared/boxMinterProtocol.ts', 'shared/byteCodec.ts', 'shared/solanaProgramAddresses.ts',
  'scripts/solana-legacy-restoration/plan.ts', 'scripts/solana-legacy-restoration/chain.ts', 'scripts/solana-legacy-restoration/runner.ts',
  'scripts/solana-legacy-restoration/metadata.ts', 'scripts/solana-legacy-restoration/buildEvidence.ts', 'scripts/solana-legacy-restoration/cli.ts',
  'onchain/programs/box_minter/src/lib.rs', 'onchain/programs/box_minter/src/retired_drop.rs',
  'onchain/Cargo.lock', 'onchain/Cargo.toml', 'onchain/programs/box_minter/Cargo.toml', 'onchain/Anchor.toml',
  'shared/deploymentRegistry.ts', 'scripts/shared/solanaBuild.ts', 'scripts/build-solana-restoration.ts', 'package-lock.json',
  'scripts/shared/mplCoreCollection.ts', 'scripts/shared/receiptTree.ts', 'scripts/shared/upgradeProgramSnapshot.ts',
  'scripts/shared/solanaRpcEnvironment.ts', 'scripts/shared/solanaRpcTransport.ts', 'scripts/shared/durableFile.ts',
  'scripts/ops/worker-transaction/index.ts', 'scripts/ops/worker-transaction/transaction.ts', 'scripts/ops/worker-transaction/signer.ts',
  'scripts/ops/worker-transaction/cloudflare.ts', 'scripts/ops/worker-transaction/preview.ts',
];
type CdnRecord = { sourceUrl: string; targetUrl: string; sha256: string };
type StepResult = { stepId: string; operationId: string; status: 'observed-complete' | 'finalized'; signature?: string; finalizedSlot?: number; feeLamports?: number; verifiedAt: string };
type Journal = { version: 1; planSha256: string; steps: Record<string, StepResult> };

function save(file: string, value: unknown, mode: 'create' | 'replace' = 'replace') {
  writeDurableFile({ filePath: file, source: JSON.stringify(value, null, 2) + '\n', mode, permissions: 0o600, verificationMessage: 'Restoration evidence persistence failed.' });
}
function sourceHashes(root = ROOT): Record<string, string> { return Object.fromEntries(SOURCE_FILES.map((file) => [file, sha256(readFileSync(path.join(root, file)))])); }
export function requirePrivateBundle(raw: string, root = ROOT): string {
  const directory = path.resolve(raw), privateRoot = path.join(root, '.operations');
  assert(directory.startsWith(privateRoot + path.sep), 'Migration bundles must live under this checkout’s .operations directory');
  return directory;
}
function loadPlan(directory: string, root = ROOT) {
  directory = requirePrivateBundle(directory, root);
  const plan = JSON.parse(readFileSync(path.join(directory, 'plan.json'), 'utf8')) as RestorationPlan;
  validatePlan(plan);
  const checksum = readFileSync(path.join(directory, 'plan.sha256'), 'utf8').trim();
  assert.equal(planHash(plan), checksum, 'Frozen plan hash differs');
  return { directory, plan };
}
function loadExecutionArtifacts({ directory, plan }: ReturnType<typeof loadPlan>, root = ROOT) {
  assert.deepEqual(sourceHashes(root), plan.sourceHashes, 'Reviewed restoration source changed');
  assert.equal(sha256(readFileSync(path.join(root, 'releases/solana-legacy-retirement-2026-12-11/retirement.json'))), plan.retirement.receiptSha256, 'Retirement evidence changed');
  const elf = readFileSync(path.join(directory, 'shared-minter.so'));
  validateElf(elf);
  assert.equal(sha256(elf), plan.sharedProgram.expectedElfSha256);
  assert.equal(elf.length, plan.sharedProgram.expectedElfBytes);
  const buildReportBytes = readFileSync(path.join(directory, plan.buildEvidence.file));
  assert.equal(sha256(buildReportBytes), plan.buildEvidence.sha256, 'Tested build report changed');
  const buildEvidence = validateBuildEvidence(JSON.parse(buildReportBytes.toString('utf8')), elf, (file) => readFileSync(path.join(root, file)));
  return { elf, buildEvidence };
}
function loadBundle(directory: string, root = ROOT) {
  const frozen = loadPlan(directory, root);
  return { ...frozen, ...loadExecutionArtifacts(frozen, root) };
}
export function validateElf(elf: Uint8Array): void {
  const bytes = Buffer.from(elf);
  assert(bytes.length >= 64 && bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) && bytes[4] === 2 && bytes[5] === 1, 'Expected a reviewed little-endian ELF64 SBF program');
  assert.equal(bytes.readUInt32LE(48), 3, 'Mainnet restoration requires a tested SBPF v3 ELF');
}
async function mapConcurrent<T, U>(values: readonly T[], concurrency: number, mapper: (value: T) => Promise<U>): Promise<U[]> {
  let next = 0;
  const output = new Array<U>(values.length);
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) { const index = next++; output[index] = await mapper(values[index]); }
  }));
  return output;
}
export function coreGrowthRentLamports(oldMinimum: number, newMinimum: number): number {
  assert(Number.isSafeInteger(oldMinimum) && Number.isSafeInteger(newMinimum) && oldMinimum >= 0 && newMinimum >= oldMinimum);
  return newMinimum - oldMinimum;
}
export function importRentShortfall(account: Awaited<ReturnType<Connection['getAccountInfo']>>, minimum: number): number {
  assert(Number.isSafeInteger(minimum) && minimum >= 0);
  return isAbsentOrEmptySystemAccount(account) ? Math.max(0, minimum - (account?.lamports ?? 0)) : 0;
}
export async function prepareRestoration(args: { directory: string; elfPath: string; buildReportPath?: string; cdnManifestPath: string; dropId?: string; root?: string; connection?: Connection; fetch?: typeof fetch }) {
  const root = args.root || ROOT, directory = requirePrivateBundle(args.directory, root);
  assert(!existsSync(path.join(directory, 'plan.json')), 'A frozen plan already exists; use preflight, apply, or verify to resume it');
  const elf = readFileSync(path.resolve(args.elfPath)); validateElf(elf);
  const buildReportBytes = readFileSync(path.resolve(args.buildReportPath || path.join(path.dirname(path.resolve(args.elfPath)), 'build-report.json')));
  const buildEvidence = validateBuildEvidence(JSON.parse(buildReportBytes.toString('utf8')), elf, (file) => readFileSync(path.join(root, file)));
  const manifestBytes = readFileSync(path.resolve(args.cdnManifestPath));
  const cdn = JSON.parse(manifestBytes.toString('utf8')) as { files: CdnRecord[] };
  assert(Array.isArray(cdn.files), 'CDN manifest is missing');
  const receiptBytes = readFileSync(path.join(root, 'releases/solana-legacy-retirement-2026-12-11/retirement.json'));
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  assert(receipt.status === 'completed' && receipt.signature === SOLANA_LEGACY_RETIREMENT_SIGNATURE && receipt.finalizedSlot === SOLANA_LEGACY_RETIREMENT_SLOT);
  const connection = args.connection || createScriptSolanaConnection({ cluster: 'mainnet-beta', root });
  const status = (await connection.getSignatureStatuses([SOLANA_LEGACY_RETIREMENT_SIGNATURE], { searchTransactionHistory: true })).value[0];
  assert(status?.confirmationStatus === 'finalized' && status.err === null && status.slot === SOLANA_LEGACY_RETIREMENT_SLOT, 'Retirement finality is not established');
  const shared = await readSharedProgram(connection);
  await verifyBuildDependencies(connection, buildEvidence);
  const delta = Math.max(0, elf.length - shared.payloadBytes), minimumExtendBytes = delta ? Math.max(10240, delta) : 0;
  const specs = args.dropId ? [restorationSpec(args.dropId)] : [...SOLANA_LEGACY_RESTORATION_SPECS].reverse();
  const drops: FrozenDrop[] = [];
  let preparationSlot = shared.slot;
  const metadataCache = new Map<string, Promise<Buffer>>();
  const fetchMetadata = (url: string) => {
    if (!metadataCache.has(url)) metadataCache.set(url, fetchMetadataBytes(url, args.fetch || fetch));
    return metadataCache.get(url)!;
  };
  for (const spec of specs) {
    const current = await readDrop(connection, spec), inventory = await readAssets(connection, spec);
    preparationSlot = Math.max(preparationSlot, current.slot, inventory.slot);
    const assets = await mapConcurrent(inventory.assets, 8, async (asset): Promise<AssetPlan> => {
      const matches = cdn.files.filter((file) => file.targetUrl === asset.targetUri);
      assert.equal(matches.length, 1, 'Compact metadata mapping must be unique');
      const expected = matches[0];
      assert(/^[a-f0-9]{64}$/.test(expected.sha256));
      const [source, target] = await Promise.all([fetchMetadata(asset.sourceUri), fetchMetadata(asset.targetUri)]);
      assert.equal(sha256(source), expected.sha256, 'Live source metadata changed since the approved CDN copy');
      assert.equal(sha256(target), expected.sha256, 'Compact metadata differs from its source');
      assert.equal(JSON.parse(target.toString('utf8')).id, asset.referenceId);
      return { ...asset, metadataSha256: expected.sha256 };
    });
    drops.push({ ...current.frozen, assets });
  }
  const plan: RestorationPlan = {
    version: 1, cluster: 'mainnet-beta', authority: SOLANA_LEGACY_RESTORATION_ADMIN, preparedAt: new Date().toISOString(), preparationSlot,
    retirement: { signature: SOLANA_LEGACY_RETIREMENT_SIGNATURE, slot: SOLANA_LEGACY_RETIREMENT_SLOT, receiptSha256: sha256(receiptBytes) },
    buildEvidence: { file: 'build-report.json', sha256: sha256(buildReportBytes) },
    sharedProgram: { programId: SOLANA_SHARED_MINTER_PROGRAM, programData: shared.programData, observedDeploymentSlot: shared.deploymentSlot, observedPayloadSha256: shared.payloadSha256, observedPayloadBytes: shared.payloadBytes, observedLamports: shared.lamports, expectedElfSha256: sha256(elf), expectedElfBytes: elf.length, minimumExtendBytes, estimatedProgramRentLamports: await connection.getMinimumBalanceForRentExemption(45 + shared.payloadBytes + minimumExtendBytes, 'finalized') },
    sourceHashes: sourceHashes(root), cdnManifestSha256: sha256(manifestBytes), drops, steps: buildMigrationSteps(drops),
  };
  const block = await connection.getLatestBlockhash('finalized');
  await mapConcurrent(plan.steps, 4, async (step) => {
    const transaction = buildTransaction(plan.authority, step.instructions.map(decodeInstruction), block.blockhash);
    const fee = (await connection.getFeeForMessage(transaction.message, 'finalized')).value;
    assert(Number.isSafeInteger(fee) && fee! <= step.maxFeeLamports); step.estimatedFeeLamports = fee;
    if (step.kind === 'import') {
      const spec = restorationSpec(step.dropId);
      const current = await connection.getAccountInfo(new PublicKey(spec.sharedConfig), 'finalized');
      step.additionalRentLamports = importRentShortfall(current, await connection.getMinimumBalanceForRentExemption(BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED, 'finalized'));
    } else if (step.kind === 'delegate') {
      const drop = drops.find((value) => value.dropId === step.dropId)!;
      const nextSize = drop.collection.bytes + (drop.delegates.includes(restorationSpec(step.dropId).sharedConfig) ? 0 : 32);
      step.additionalRentLamports = coreGrowthRentLamports(await connection.getMinimumBalanceForRentExemption(drop.collection.bytes, 'finalized'), await connection.getMinimumBalanceForRentExemption(nextSize, 'finalized'));
    } else if (step.kind === 'lookup-table') {
      const drop = drops.find((value) => value.dropId === step.dropId)!;
      const missing = [SOLANA_SHARED_MINTER_PROGRAM, restorationSpec(step.dropId).sharedConfig].filter((key) => !drop.lookupAddresses.includes(key));
      step.additionalRentLamports = Math.max(0, await connection.getMinimumBalanceForRentExemption(drop.lookupTable.bytes + missing.length * 32, 'finalized') - drop.lookupTable.lamports);
    }
  });
  validatePlan(plan);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const elfFile = path.join(directory, 'shared-minter.so');
  if (existsSync(elfFile)) assert.equal(sha256(readFileSync(elfFile)), sha256(elf));
  else {
    writeFileSync(elfFile, elf, { mode: 0o400, flag: 'wx' });
  }
  save(path.join(directory, 'plan.json'), plan, 'create');
  writeDurableFile({ filePath: path.join(directory, 'build-report.json'), source: buildReportBytes.toString('utf8'), mode: 'create', permissions: 0o600, verificationMessage: 'Build evidence persistence failed.' });
  writeDurableFile({ filePath: path.join(directory, 'plan.sha256'), source: planHash(plan) + '\n', mode: 'create', permissions: 0o600, verificationMessage: 'Plan checksum persistence failed.' });
  const summary = summarizePlan(plan);
  save(path.join(directory, 'summary.json'), summary);
  return summary;
}
function summarizePlan(plan: RestorationPlan) {
  return { status: 'prepared-not-applied', planSha256: planHash(plan), preparedAt: plan.preparedAt, cluster: plan.cluster, authority: plan.authority, drops: plan.drops.map((drop) => ({ dropId: drop.dropId, nftCount: drop.assets.length, sharedConfig: restorationSpec(drop.dropId).sharedConfig, metadataBase: restorationSpec(drop.dropId).metadataBase })), transactions: plan.steps.length, transactionKinds: Object.fromEntries(['import', 'delegate', 'uris', 'lookup-table'].map((kind) => [kind, plan.steps.filter((step) => step.kind === kind).length])), estimatedFeesLamports: plan.steps.reduce((sum, step) => sum + (step.estimatedFeeLamports || 0), 0), feeBudgetLamports: plan.steps.reduce((sum, step) => sum + step.maxFeeLamports, 0), additionalAccountRentLamports: plan.steps.reduce((sum, step) => sum + step.additionalRentLamports, 0), sharedProgramPrerequisite: plan.sharedProgram, applicationDeploymentIncluded: false, existingReceiptMetadataUpdates: 0 };
}
async function validateFrozenEnvironment(connection: Connection, plan: RestorationPlan) {
  for (const frozen of plan.drops) {
    const spec = restorationSpec(frozen.dropId), current = (await readDrop(connection, spec)).frozen;
    assert.equal(current.legacyConfig.dataSha256, frozen.legacyConfig.dataSha256);
    assert.equal(collectionFingerprint(Buffer.from(current.collection.dataBase64, 'base64'), spec), collectionFingerprint(Buffer.from(frozen.collection.dataBase64, 'base64'), spec));
    const expectedDelegates = [...new Set([...frozen.delegates, spec.sharedConfig])];
    assert(JSON.stringify(current.delegates) === JSON.stringify(frozen.delegates) || JSON.stringify(current.delegates) === JSON.stringify(expectedDelegates), 'Collection delegates changed outside this plan');
    const expectedLookup = [...new Set([...frozen.lookupAddresses, SOLANA_SHARED_MINTER_PROGRAM, spec.sharedConfig])];
    assert(JSON.stringify(current.lookupAddresses) === JSON.stringify(frozen.lookupAddresses) || JSON.stringify(current.lookupAddresses) === JSON.stringify(expectedLookup), 'Lookup table changed outside this plan');
  }
}
function recoveryOperation(plan: RestorationPlan, step: MigrationStep): WorkerTransactionOperation {
  const rejectExecution = async () => { throw new Error('Cleanup recovery cannot execute transactions'); };
  return {
    id: operationId(plan, step), cluster: 'mainnet-beta', authority: plan.authority,
    instructions: step.instructions.map(decodeInstruction), simulationAccounts: stepAccounts(step), maxFeeLamports: step.maxFeeLamports,
    preflight: rejectExecution, validateSimulation: rejectExecution, verify: rejectExecution,
  };
}
function operationForStep(plan: RestorationPlan, step: MigrationStep, elf: Buffer, connection: Connection, requireUpgrade: boolean, buildEvidence: Parameters<typeof verifyBuildDependencies>[1], onSimulation?: (value: { feeLamports: number; adminNetLamports: number; netRentRefundLamports: number }) => void): WorkerTransactionOperation {
  let before: StepObservation | undefined;
  let metadataVerified = false;
  return {
    ...recoveryOperation(plan, step),
    preflight: async () => {
      validatePlan(plan);
      if (requireUpgrade) await readSharedProgram(connection, elf);
      else await readSharedProgram(connection);
      await verifyBuildDependencies(connection, buildEvidence);
      before = await observeStep(connection, plan, step);
      assert.equal(before.state, 'needed', before.state === 'mixed' ? 'A URI batch is partially applied; reconcile its frozen transaction before continuing' : 'Step is already complete');
      if (step.kind === 'uris' && !metadataVerified) {
        const assets = plan.drops.find((drop) => drop.dropId === step.dropId)!.assets.filter((asset) => step.assetAddresses.includes(asset.address));
        await mapConcurrent(assets, 4, async (asset) => {
          for (const url of new Set([asset.sourceUri, asset.targetUri])) assert.equal(sha256(await fetchMetadataBytes(url)), asset.metadataSha256, 'Metadata changed after plan preparation');
        });
        metadataVerified = true;
      }
    },
    validateSimulation: (result) => {
      assert(before); validateStepSimulation(plan, step, before, result);
      const balances = result as typeof result & { fee?: number; preBalances?: number[]; postBalances?: number[] };
      if (Number.isSafeInteger(balances.fee) && balances.preBalances?.length && balances.postBalances?.length) {
        const adminNetLamports = balances.postBalances[0] - balances.preBalances[0];
        onSimulation?.({ feeLamports: balances.fee!, adminNetLamports, netRentRefundLamports: adminNetLamports + balances.fee! });
      }
    },
    verify: async (currentConnection, slot) => {
      const after = await observeStep(currentConnection, plan, step, slot);
      assert.equal(after.state, 'complete', 'Finalized migration step is incomplete');
    },
  };
}
export function workerJournalState(root: string, id: string): 'absent' | 'settlement-required' | 'inactive' | 'complete' {
  const files = ['.operations', '.cache'].map((base) => path.join(root, base, 'worker-transactions', id, 'journal.json')).filter(existsSync);
  assert(files.length <= 1, 'Duplicate Worker recovery journals');
  if (!files.length) return 'absent';
  const journal = JSON.parse(readFileSync(files[0], 'utf8'));
  assert(journal.version === 1 && journal.operationId === id, 'Invalid Worker recovery journal');
  const cleanupComplete = journal.cleanup?.expired === true || journal.cleanup?.absent === true;
  assert(!journal.finalized || journal.signed, 'Finalized Worker journal has no signed transaction');
  if (journal.signed && journal.finalized && cleanupComplete) return 'complete';
  return journal.signed || (!cleanupComplete && (journal.uploadStarted || journal.workerVersion || journal.restoration?.started)) ? 'settlement-required' : 'inactive';
}
async function verifyRecordedOperations(bundle: ReturnType<typeof loadBundle>, root: string, connection: Connection) {
  for (const step of bundle.plan.steps) {
    const state = workerJournalState(root, operationId(bundle.plan, step));
    assert(state !== 'settlement-required', `Pending Worker recovery for ${step.id}; resume apply with the same bundle`);
    if (state === 'complete') {
      const result = await runWorkerTransaction(operationForStep(bundle.plan, step, bundle.elf, connection, true, bundle.buildEvidence), { root, write: false }, { connection });
      assert(result.mode === 'verified' && result.cleanupComplete, 'Recorded Worker outcome or cleanup is not verified');
    }
  }
}
async function recoverRecordedOperations(plan: RestorationPlan, root: string) {
  const failures: unknown[] = [];
  for (const step of plan.steps) {
    try {
      if (workerJournalState(root, operationId(plan, step)) !== 'settlement-required') continue;
      const result = await runWorkerTransaction(recoveryOperation(plan, step), { root, write: true, recoverOnly: true });
      assert(result.mode === 'recovered' && result.cleanupComplete, 'Recorded Worker cleanup is incomplete');
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'Recorded Worker recovery is incomplete; preserve all journals');
}
export async function preflightRestoration(directory: string, root = ROOT) {
  const bundle = loadBundle(directory, root), connection = createScriptSolanaConnection({ cluster: 'mainnet-beta', root });
  return withBundleLock(bundle.directory, async () => {
    await verifyRecordedOperations(bundle, root, connection);
    let upgraded = true;
    try { await readSharedProgram(connection, bundle.elf); } catch { upgraded = false; await readSharedProgram(connection); }
    await validateFrozenEnvironment(connection, bundle.plan);
    await verifyBuildDependencies(connection, bundle.buildEvidence);
    const results = await mapConcurrent(bundle.plan.steps, 4, async (step) => {
      const observation = await observeStep(connection, bundle.plan, step);
      assert(observation.state !== 'mixed', 'A batch is partially applied; inspect its journal');
      if (observation.state === 'complete') return { stepId: step.id, status: 'complete' };
      if (step.kind === 'import' && !upgraded) return { stepId: step.id, status: 'requires-reviewed-shared-upgrade' };
      let effects: { feeLamports: number; adminNetLamports: number; netRentRefundLamports: number } | undefined;
      const result = await runWorkerTransaction(operationForStep(bundle.plan, step, bundle.elf, connection, upgraded, bundle.buildEvidence, (value) => { effects = value; }), { root, write: false }, { connection });
      return { stepId: step.id, status: result.mode, ...(result.mode === 'preflight' ? { feeLamports: result.feeLamports, unitsConsumed: result.unitsConsumed } : {}), ...(effects ? { simulatedLamportEffects: effects } : {}) };
    });
    const report = { status: upgraded ? 'ready' : 'awaiting-shared-upgrade', checkedAt: new Date().toISOString(), planSha256: planHash(bundle.plan), noSignaturesOrBroadcasts: true, sharedProgramMatchesReviewedElf: upgraded, steps: results };
    save(path.join(bundle.directory, 'preflight.json'), report);
    return report;
  });
}
export async function withBundleLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const file = path.join(directory, 'apply.lock');
  let descriptor: number;
  try { descriptor = openSync(file, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let owner = 'unknown';
    try { const value = readFileSync(file, 'utf8').trim(); if (/^\d+$/.test(value)) owner = value; } catch {}
    throw new Error(`Restoration bundle is locked by PID ${owner}. Verify that it stopped before removing only the lock; preserve every journal.`);
  }
  try { writeFileSync(descriptor, String(process.pid)); return await operation(); }
  finally { closeSync(descriptor); rmSync(file); }
}
export async function applyRestoration(directory: string, options: { write: boolean; root?: string }) {
  assert(options.write === true, 'Mainnet application requires explicit --write authorization');
  const root = options.root || ROOT, frozen = loadPlan(directory, root);
  return withBundleLock(frozen.directory, async () => {
    try {
      const bundle = { ...frozen, ...loadExecutionArtifacts(frozen, root) };
      const connection = createScriptSolanaConnection({ cluster: 'mainnet-beta', root });
      await readSharedProgram(connection, bundle.elf);
      await validateFrozenEnvironment(connection, bundle.plan);
      await verifyBuildDependencies(connection, bundle.buildEvidence);
      const journalFile = path.join(bundle.directory, 'journal.json');
      const journal: Journal = existsSync(journalFile) ? JSON.parse(readFileSync(journalFile, 'utf8')) : { version: 1, planSha256: planHash(bundle.plan), steps: {} };
      assert(journal.version === 1 && journal.planSha256 === planHash(bundle.plan), 'Migration journal belongs to another plan');
      save(journalFile, journal);
      for (const step of bundle.plan.steps) {
        const id = operationId(bundle.plan, step), state = await observeStep(connection, bundle.plan, step);
        assert(state.state !== 'mixed', 'A URI batch is partially applied; reconcile before execution');
        const recovery = workerJournalState(root, id);
        if (state.state === 'complete' && recovery === 'complete') {
          const result = await runWorkerTransaction(operationForStep(bundle.plan, step, bundle.elf, connection, true, bundle.buildEvidence), { root, write: false }, { connection });
          assert(result.mode === 'verified' && result.cleanupComplete);
          journal.steps[step.id] = { stepId: step.id, operationId: id, status: 'finalized', signature: result.signature, finalizedSlot: result.slot, feeLamports: result.feeLamports, verifiedAt: new Date().toISOString() };
        } else if (state.state === 'complete' && recovery !== 'settlement-required') {
          journal.steps[step.id] ??= { stepId: step.id, operationId: id, status: 'observed-complete', verifiedAt: new Date().toISOString() };
        } else {
          const result = await runWorkerTransaction(operationForStep(bundle.plan, step, bundle.elf, connection, true, bundle.buildEvidence), { root, write: true }, { connection });
          assert(result.mode === 'complete');
          journal.steps[step.id] = { stepId: step.id, operationId: id, status: 'finalized', signature: result.signature, finalizedSlot: result.finalizedSlot, feeLamports: result.feeLamports, verifiedAt: new Date().toISOString() };
        }
        save(journalFile, journal);
        console.log(JSON.stringify({ step: step.id, status: journal.steps[step.id].status }));
      }
      const result = await verifyPlanCompletion(connection, bundle.plan, bundle.elf);
      await verifyBuildDependencies(connection, bundle.buildEvidence);
      await verifyPublishedMetadata(bundle.plan);
      const report = { ...result, status: 'completed', completedAt: new Date().toISOString(), planSha256: planHash(bundle.plan), applicationDeploymentIncluded: false };
      save(path.join(bundle.directory, 'completion.json'), report);
      return report;
    } catch (error) {
      try { await recoverRecordedOperations(frozen.plan, root); }
      catch (recoveryError) { throw new AggregateError([error, recoveryError], 'Restoration stopped and Worker recovery remains incomplete'); }
      throw error;
    }
  });
}
export async function verifyRestoration(directory: string, root = ROOT) {
  const bundle = loadBundle(directory, root), connection = createScriptSolanaConnection({ cluster: 'mainnet-beta', root });
  return withBundleLock(bundle.directory, async () => {
    await verifyRecordedOperations(bundle, root, connection);
    const result = await verifyPlanCompletion(connection, bundle.plan, bundle.elf);
    await verifyBuildDependencies(connection, bundle.buildEvidence);
    await verifyPublishedMetadata(bundle.plan);
    const report = { status: 'verified', checkedAt: new Date().toISOString(), planSha256: planHash(bundle.plan), ...result };
    save(path.join(bundle.directory, 'verification.json'), report);
    return report;
  });
}
async function verifyPublishedMetadata(plan: RestorationPlan) {
  await mapConcurrent(plan.drops.flatMap((drop) => drop.assets), 8, async (asset) => {
    assert.equal(sha256(await fetchMetadataBytes(asset.targetUri)), asset.metadataSha256, 'Published compact metadata changed');
  });
}
