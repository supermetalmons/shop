import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock, test } from 'node:test';
import { Connection, PublicKey, type AccountInfo } from '@solana/web3.js';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_LEGACY_RETIREMENT_SLOT } from '../../shared/solanaLegacyRestoration.ts';
import { SOLANA_LEGACY_RESTORATION_ADMIN } from '../shared/retiredDropImport.ts';
import { BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, MPL_CORE_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS, SPL_NOOP_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { operationId, sha256, type FrozenAccount, type FrozenDrop, type RestorationPlan } from './plan.ts';

const FILE = fileURLToPath(import.meta.url);
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const CASE = process.env.RESTORATION_RECOVERY_TEST_CASE;
const SLOT = SOLANA_LEGACY_RETIREMENT_SLOT + 100;
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const key = (seed: string) => new PublicKey(Buffer.from(sha256(seed), 'hex')).toBase58();
const image = (flag: number, seed: number) => {
  const bytes = Buffer.alloc(64);
  bytes.set([127, 69, 76, 70, 2, 1]); bytes.writeUInt32LE(flag, 48); bytes[63] = seed;
  return bytes;
};
function account(owner: string, data: Buffer, executable = false): AccountInfo<Buffer> {
  return { owner: new PublicKey(owner), data, executable, lamports: 1_000_000, rentEpoch: 0 };
}
function frozen(address: string, owner: string, data = Buffer.from([0])): FrozenAccount {
  return { address, owner, bytes: data.length, lamports: 1_000_000, dataBase64: data.toString('base64'), dataSha256: sha256(data) };
}

async function runCase(name: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'solana-restoration-recovery-'));
  for (const entry of ['shared', 'scripts', 'onchain', 'releases', 'package-lock.json']) symlinkSync(path.join(REPO, entry), path.join(root, entry));
  const bundle = path.join(root, '.operations/migration');
  const spec = SOLANA_LEGACY_RESTORATION_SPECS[0];
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures/retired-configs.json', import.meta.url), 'utf8'));
  const fixture = fixtures[spec.dropId];
  const metadata = '{"id":1}';
  const elf = image(3, 99);
  const asset = {
    address: key('recovery-nft'), ownerAtPreparation: key('recovery-holder'), name: 'box 1',
    sourceUri: `${spec.legacyMetadataBase}/json/boxes/1.json`, targetUri: `${spec.metadataBase}/b1.json`,
    referenceId: 1, kind: 'box' as const, accountSha256: sha256('nft'),
  };
  const drop: FrozenDrop = {
    dropId: spec.dropId,
    legacyConfig: frozen(spec.legacyConfig, spec.legacyProgramId, Buffer.from(fixture.configBase64, 'base64')),
    collection: frozen(spec.collection, MPL_CORE_PROGRAM_ADDRESS, Buffer.from(fixture.collectionBase64, 'base64')),
    tree: frozen(spec.tree, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS),
    treeConfig: frozen(spec.treeConfig, BUBBLEGUM_PROGRAM_ADDRESS),
    lookupTable: frozen(spec.lookupTable, 'AddressLookupTab1e1111111111111111111111111'),
    delegates: [SOLANA_LEGACY_RESTORATION_ADMIN], lookupAddresses: [spec.legacyProgramId, spec.legacyConfig], assets: [],
  };
  const dependencies = Object.entries({ mpl_core: MPL_CORE_PROGRAM_ADDRESS, bubblegum: BUBBLEGUM_PROGRAM_ADDRESS, compression: MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, mpl_noop: MPL_NOOP_PROGRAM_ADDRESS, spl_noop: SPL_NOOP_PROGRAM_ADDRESS });
  const accounts = new Map<string, AccountInfo<Buffer>>();
  let coreData = '';
  const dependencyEvidence = dependencies.map(([dependencyName, address], index) => {
    const bytes = image(0, index + 1), programData = key(`${dependencyName}-program-data`);
    const stub = Buffer.alloc(36); stub.writeUInt32LE(2); new PublicKey(programData).toBuffer().copy(stub, 4);
    const data = Buffer.alloc(45 + bytes.length); data.writeUInt32LE(3); bytes.copy(data, 45);
    accounts.set(address, account(LOADER, stub, true)); accounts.set(programData, account(LOADER, data));
    if (dependencyName === 'mpl_core') coreData = programData;
    return { name: dependencyName, address, programData, bytes: bytes.length, sha256: sha256(bytes), elfFlags: 0 };
  });
  const sources = [
    'onchain/Anchor.toml', 'onchain/Cargo.lock', 'onchain/Cargo.toml', 'onchain/programs/box_minter/Cargo.toml',
    'onchain/programs/box_minter/src/lib.rs', 'onchain/programs/box_minter/src/retired_drop.rs',
    'onchain/programs/box_minter/tests/split_payments_sbf.rs', 'onchain/programs/box_minter/tests/support/retired_drop_existing_programs.rs',
  ];
  const evidence = {
    status: 'built-and-tested', cluster: 'mainnet-beta', builtAt: '2026-12-11T14:00:00Z', sha256: sha256(elf), bytes: elf.length, sbpfVersion: 3,
    noSignaturesOrBroadcasts: true, tests: ['split_payments_sbf', 'retired_drop_existing_programs'],
    sourceHashes: Object.fromEntries(sources.map((file) => [file, sha256(readFileSync(path.join(REPO, file)))])), dependencies: dependencyEvidence,
  };
  writeFileSync(path.join(root, 'shared-minter.so'), elf);
  writeFileSync(path.join(root, 'build-report.json'), JSON.stringify(evidence));
  writeFileSync(path.join(root, 'cdn.json'), JSON.stringify({ files: [{ sourceUrl: asset.sourceUri, targetUrl: asset.targetUri, sha256: sha256(metadata) }] }));
  const events: string[] = [];
  let preparing = true, changedCore = false, changedShared = false, normalSubmissions = 0, cleanupCalls = 0;
  let journalFile = '';
  let runtimePlan: RestorationPlan | undefined;
  const completedSteps = new Set<string>();
  const originalChain = await import('./chain.ts');
  const originalWorker = await import('../ops/worker-transaction/index.ts');
  const sharedState = {
    slot: SLOT, programData: key('shared-program-data'), deploymentSlot: SLOT - 1,
    payloadBytes: elf.length, payloadSha256: sha256(elf), lamports: 1_000_000,
  };
  mock.module('./chain.ts', { namedExports: {
    ...originalChain,
    readSharedProgram: async () => { if (!preparing) events.push('shared-check'); if (changedShared) throw new Error('Shared image changed'); return sharedState; },
    readDrop: async () => ({ slot: SLOT, frozen: drop, sharedConfig: null }),
    readAssets: async () => ({ slot: SLOT, assets: [asset] }),
    observeStep: async (_connection: unknown, _plan: unknown, step: { id: string }) => { events.push('observe'); return { state: name.startsWith('verify-') || completedSteps.has(step.id) ? 'complete' : 'needed', owners: {}, collectionFingerprint: 'frozen' }; },
    verifyPlanCompletion: async () => { events.push('chain-completion'); return { completed: true, nftCount: 1, ownershipChanges: [] }; },
  } });
  mock.module('../ops/worker-transaction/index.ts', { namedExports: {
    ...originalWorker,
    runWorkerTransaction: async (operation: any, options: any, supplied: any) => {
      if (options.recoverOnly) {
        assert.equal(options.write, true);
        events.push('cleanup'); cleanupCalls++;
        const journal = JSON.parse(readFileSync(journalFile, 'utf8'));
        writeFileSync(journalFile, JSON.stringify({ ...journal, cleanup: { expired: true } }));
        return { mode: 'recovered', outcome: { status: name === 'recover-unknown-stops' ? 'unknown' : 'unsigned' }, cleanupComplete: true };
      }
      if (options.write === false) {
        events.push('recorded-verification');
        return { mode: 'verified', signature: 'recorded-signature', slot: SLOT, feeLamports: 5000, cleanupComplete: true };
      }
      await operation.preflight(supplied.connection);
      normalSubmissions++;
      if (name === 'healthy-recorded-resume' && normalSubmissions === 1) {
        const journal = JSON.parse(readFileSync(journalFile, 'utf8'));
        assert.equal(journal.operationId, operation.id);
        events.push('recorded-resume');
        writeFileSync(journalFile, JSON.stringify({ ...journal, finalized: { slot: SLOT, feeLamports: 5000 }, cleanup: { expired: true } }));
      }
      if (name === 'dependency-change') {
        if (normalSubmissions > 1) throw new Error('Second submission reached unreviewed Core');
        changedCore = true;
      }
      const step = runtimePlan?.steps.find((candidate) => operationId(runtimePlan!, candidate) === operation.id);
      assert(step); completedSteps.add(step.id);
      await operation.verify(supplied.connection, SLOT);
      return { mode: 'complete', signature: 'recorded-signature', finalizedSlot: SLOT, feeLamports: 5000 };
    },
  } });
  mock.method(Connection.prototype, 'getSignatureStatuses', async () => ({ context: { slot: SLOT }, value: [{ confirmationStatus: 'finalized', err: null, slot: SOLANA_LEGACY_RETIREMENT_SLOT }] }));
  mock.method(Connection.prototype, 'getAccountInfo', async (address: PublicKey) => {
    const value = accounts.get(address.toBase58());
    if (address.toBase58() === coreData) {
      if (!preparing) events.push('core-check');
      if (changedCore && value) { const data = Buffer.from(value.data); data[data.length - 1] ^= 1; return { ...value, data }; }
    }
    return value ?? null;
  });
  mock.method(Connection.prototype, 'getMinimumBalanceForRentExemption', async () => 1_000_000);
  mock.method(Connection.prototype, 'getLatestBlockhash', async () => ({ blockhash: key('test-blockhash'), lastValidBlockHeight: 1_000_000 }));
  mock.method(Connection.prototype, 'getFeeForMessage', async () => ({ context: { slot: SLOT }, value: 5000 }));
  process.env.SOLANA_MAINNET_RPC_URL = 'https://recovery-test.invalid';
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    assert(url === asset.sourceUri || url === asset.targetUri, `Unexpected external request: ${url}`);
    return new Response(metadata, { headers: { 'content-type': 'application/json' } });
  });
  try {
    const runner = await import(`./runner.ts?recovery=${name}`);
    await runner.prepareRestoration({ root, directory: bundle, elfPath: path.join(root, 'shared-minter.so'), cdnManifestPath: path.join(root, 'cdn.json'), dropId: spec.dropId, connection: new Connection('https://recovery-test.invalid') });
    const plan = JSON.parse(readFileSync(path.join(bundle, 'plan.json'), 'utf8')) as RestorationPlan;
    runtimePlan = plan;
    preparing = false;
    const id = operationId(plan, plan.steps[0]);
    journalFile = path.join(root, '.operations/worker-transactions', id, 'journal.json');
    const writeJournal = (extra: object) => { mkdirSync(path.dirname(journalFile), { recursive: true }); writeFileSync(journalFile, JSON.stringify({ version: 1, operationId: id, uploadStarted: true, ...extra })); };
    if (['source-drift', 'missing-elf', 'changed-build-report'].includes(name)) {
      writeJournal({ signerTransport: 'remote-preview', signerExpiresAt: Date.now() - 1000 });
      let expected: RegExp;
      if (name === 'source-drift') {
        unlinkSync(path.join(root, 'package-lock.json'));
        writeFileSync(path.join(root, 'package-lock.json'), readFileSync(path.join(REPO, 'package-lock.json'), 'utf8') + '\n');
        expected = /Reviewed restoration source changed/;
      } else if (name === 'missing-elf') {
        unlinkSync(path.join(bundle, 'shared-minter.so'));
        expected = /ENOENT/;
      } else {
        writeFileSync(path.join(bundle, 'build-report.json'), '{}');
        expected = /Tested build report changed/;
      }
      await assert.rejects(runner.applyRestoration(bundle, { root, write: true }), expected);
      assert.equal(cleanupCalls, 1); assert.equal(normalSubmissions, 0);
      assert.deepEqual(events, ['cleanup']);
      assert.equal(JSON.parse(readFileSync(journalFile, 'utf8')).cleanup.expired, true);
    } else if (name === 'changed-plan') {
      writeJournal({ signerTransport: 'remote-preview', signerExpiresAt: Date.now() - 1000 });
      writeFileSync(path.join(bundle, 'plan.sha256'), '0'.repeat(64));
      await assert.rejects(runner.applyRestoration(bundle, { root, write: true }), /Frozen plan hash differs/);
      assert.equal(cleanupCalls, 0); assert.equal(normalSubmissions, 0);
      assert.equal(JSON.parse(readFileSync(journalFile, 'utf8')).cleanup, undefined);
    } else if (name === 'dependency-change') {
      await assert.rejects(runner.applyRestoration(bundle, { root, write: true }), /Tested protocol image changed/);
      assert.equal(normalSubmissions, 1);
      assert(events.filter((event) => event === 'core-check').length >= 3);
    } else if (name === 'recover-before-gates') {
      writeJournal({ signerTransport: 'remote-preview', signerExpiresAt: Date.now() - 1000 });
      changedShared = true;
      await assert.rejects(runner.applyRestoration(bundle, { root, write: true }), /Shared image changed/);
      assert.equal(cleanupCalls, 1); assert.equal(normalSubmissions, 0);
      assert(events.indexOf('cleanup') > events.indexOf('shared-check'));
      assert.equal(JSON.parse(readFileSync(journalFile, 'utf8')).cleanup.expired, true);
    } else if (name === 'healthy-recorded-resume') {
      writeJournal({ signed: { signature: 'recorded-signature' }, signerTransport: 'remote-preview', signerExpiresAt: Date.now() + 120000 });
      const result = await runner.applyRestoration(bundle, { root, write: true });
      assert.equal(result.status, 'completed');
      assert(events.includes('recorded-resume')); assert.equal(cleanupCalls, 0);
      assert.equal(normalSubmissions, plan.steps.length);
    } else if (name === 'verify-uploaded') {
      writeJournal({ signerTransport: 'remote-preview', signerExpiresAt: Date.now() + 120000 });
      await assert.rejects(runner.verifyRestoration(bundle, root), /Pending Worker recovery/);
      assert.equal(cleanupCalls, 0); assert.equal(normalSubmissions, 0);
      await assert.rejects(runner.preflightRestoration(bundle, root), /Pending Worker recovery/);
    } else if (name === 'recover-unknown-stops') {
      writeJournal({ signed: { signature: 'recorded-signature' } });
      changedShared = true;
      await assert.rejects(runner.applyRestoration(bundle, { root, write: true }));
      assert.equal(cleanupCalls, 1); assert.equal(normalSubmissions, 0);
      assert(events.indexOf('cleanup') > events.indexOf('shared-check'));
      const journal = JSON.parse(readFileSync(journalFile, 'utf8'));
      assert.equal(journal.signed.signature, 'recorded-signature'); assert.equal(journal.cleanup.expired, true);
    } else if (name === 'verify-unknown-signed') {
      writeJournal({ signed: { signature: 'recorded-signature' }, cleanup: { expired: true } });
      await assert.rejects(runner.verifyRestoration(bundle, root), /Pending Worker recovery/);
      assert.equal(cleanupCalls, 0); assert.equal(normalSubmissions, 0);
    } else if (name === 'verify-complete') {
      writeJournal({ signed: { signature: 'recorded-signature' }, finalized: { slot: SLOT, feeLamports: 5000 }, cleanup: { expired: true } });
      const result = await runner.verifyRestoration(bundle, root);
      assert.equal(result.status, 'verified'); assert.equal(result.completed, true);
      assert(events.includes('recorded-verification')); assert.equal(normalSubmissions, 0);
    } else throw new Error('Unknown recovery regression case');
  } finally { mock.restoreAll(); rmSync(root, { recursive: true, force: true }); }
}

if (CASE) {
  await runCase(CASE);
} else {
  for (const [name, title] of [
    ['source-drift', 'source changes stop execution but still clean the recorded signer'],
    ['missing-elf', 'missing build artifacts stop execution but still clean the recorded signer'],
    ['changed-build-report', 'changed build evidence stops execution but still cleans the recorded signer'],
    ['changed-plan', 'invalid frozen plan identity cannot authorize cleanup'],
    ['dependency-change', 'changed protocol code blocks the next migration submission'],
    ['recover-before-gates', 'changed-environment rejection still cleans an existing signer without resubmission'],
    ['healthy-recorded-resume', 'healthy recorded transactions use normal recovery without premature signer cleanup'],
    ['recover-unknown-stops', 'failed readiness cleans the signer while preserving an unknown signed transaction'],
    ['verify-uploaded', 'verification and preflight reject an unfinished signer upload'],
    ['verify-unknown-signed', 'verification rejects signed operations without established finality even after cleanup'],
    ['verify-complete', 'verification accepts a settled child only after read-only recorded-transaction verification'],
  ]) test(title, () => {
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', 'tsx', FILE], { cwd: REPO, env: { ...process.env, RESTORATION_RECOVERY_TEST_CASE: name }, encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}
