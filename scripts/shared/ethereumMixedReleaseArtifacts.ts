import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { mixedAllocationHash, validateMixedAllocationDefinition, type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { mixedBundleFiles, readMixedRun } from '../ethereum-metadata/mixedReleaseRunJournal.ts';
import { privateHatchPath } from '../ethereum-metadata/privateHatchPath.ts';
import type { ReplacementArtifactScope } from './ethereum111kReplacementArtifacts.ts';
import { discoverMixedEvidence, type MixedArtifactOwner } from './ethereumMixedReleaseEvidenceArtifacts.ts';
import { externalMixedBundles } from './ethereumMixedReleaseLocations.ts';

type Definition = Extract<MixedAllocationDefinition, { version: 2 }>;
export type MixedFileBinding = { kind: 'bundle' | 'journal'; base: string };
const digest = /^[a-f0-9]{64}$/;
const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;
const sidecars = ['', '.verified.json', '.acknowledged.json'];
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const json = (file: string) => {
  assert.ok(stat(file)?.isFile() && fs.realpathSync(file) === file, `Invalid mixed release file: ${file}`);
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `Invalid mixed release record: ${file}`);
  return value;
};

function privateLocation(repository: string, file: string) {
  assert.ok(isAbsolute(file) && resolve(file) === file && file !== repository && !repository.startsWith(file + sep),
    'Invalid mixed release retirement path');
  if (file.startsWith(repository + sep)) {
    assert.ok(file.startsWith(join(repository, '.operations') + sep) && !file.startsWith(join(repository, '.operations/mixed-locations') + sep),
      'Mixed release retirement requires an ignored operations path');
  } else if (stat(file)) privateHatchPath(file);
}

export function checkMixedFile(repository: string, file: string, binding?: MixedFileBinding) {
  assert.ok(binding && (binding.kind === 'bundle' || binding.kind === 'journal'), 'Missing private mixed file binding');
  const { base } = binding;
  privateLocation(repository, base);
  const valid = binding.kind === 'journal' ? sidecars.some(suffix => file === base + suffix)
    : dirname(file) === base && mixedBundleFiles.includes(basename(file)) ||
      dirname(file) === base + '.run' && /^(?:journal|template|(?:source|policy|template-file|gif-receipt|predecessor-source)-[1-9]\d*)\.json(?:\.gz)?$/.test(basename(file));
  assert.ok(valid && resolve(file) === file && (!stat(file) || stat(file)?.isFile()), 'Invalid private mixed file target');
}

export function requireIdleMixedBundle(bundle: string) {
  assert.ok(!stat(bundle + '.run.lock'), `Mixed release operation lock remains: ${bundle}`);
}

function localBundles(directory: string, candidates: Set<string>) {
  if (!stat(directory)) return;
  assert.ok(stat(directory)?.isDirectory(), 'Mixed operations directory cannot be a symlink');
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some(entry => entry.name === 'definition.json') && entries.some(entry => entry.name === 'owner-supplement.json')) {
    candidates.add(directory);
  }
  for (const entry of entries) {
    const file = join(directory, entry.name);
    if (entry.name.endsWith('.run')) {
      const bundle = file.slice(0, -4);
      const prepared = stat(bundle)?.isDirectory() && stat(join(bundle, 'definition.json'));
      if (prepared) assert.ok(entry.isDirectory(), 'Mixed run directory cannot be a symlink');
      if (entry.isDirectory() && stat(join(file, 'journal.json')) && (prepared || stat(join(file, 'policy-1.json')))) candidates.add(bundle);
    }
    if (entry.isDirectory() && !['mixed-locations', 'mixed-observations', 'node_modules', '.git'].includes(entry.name)) {
      localBundles(file, candidates);
    }
  }
}

export async function discoverMixedArtifacts(repository: string, old: ReplacementArtifactScope, definitions: Definition[]) {
  const owners = new Map<string, MixedArtifactOwner>();
  const files = new Map<string, MixedFileBinding>();
  const locations = externalMixedBundles(repository, old.deploymentId);
  const bundles = new Set(locations.map(row => row.bundle));
  const journals = new Set<string>();
  const matches = (value: ReplacementArtifactScope) => value.chainId === old.chainId && value.deploymentId === old.deploymentId &&
    value.contractAddress === old.contractAddress && value.metadataBaseUri === old.metadataBaseUri;
  function register(owner: MixedArtifactOwner) {
    const before = owners.get(owner.batchId);
    assert.ok(slug.test(owner.batchId) && digest.test(owner.definitionSha256) && digest.test(owner.targetSha256) &&
      /^111k-v[1-9]\d{0,8}$/.test(owner.targetVersion) && (!owner.packageSha256 || digest.test(owner.packageSha256)) &&
      (!before || before.definitionSha256 === owner.definitionSha256 && before.targetVersion === owner.targetVersion &&
        before.targetSha256 === owner.targetSha256 && (!owner.packageSha256 || !before.packageSha256 || owner.packageSha256 === before.packageSha256)),
    'Conflicting retired mixed release identities');
    owners.set(owner.batchId, { ...owner, packageSha256: owner.packageSha256 ?? before?.packageSha256 });
  }
  function recordDefinition(definition: Definition, packageSha256?: string) {
    assert.ok(matches(definition), 'Conflicting mixed release ownership');
    register({ batchId: definition.batchId, definitionSha256: mixedAllocationHash(definition), packageSha256,
      targetVersion: definition.target.catalogVersion, targetSha256: definition.target.manifestSha256 });
  }
  for (const definition of definitions) recordDefinition(definition);
  const directory = join(repository, '.operations', old.deploymentId);
  if (stat(directory)) {
    assert.ok(stat(directory)?.isDirectory(), 'Mixed journal directory cannot be a symlink');
    for (const name of fs.readdirSync(directory)) {
      const match = /^([a-z0-9][a-z0-9-]{0,63})\.journal\.json(?:\.(?:verified|acknowledged)\.json)?$/.exec(name);
      if (match) journals.add(join(directory, match[1] + '.journal.json'));
    }
  }
  localBundles(join(repository, '.operations'), bundles);
  for (const bundle of bundles) {
    const directory = bundle + '.run';
    if (!stat(bundle) && !stat(directory)) continue;
    privateLocation(repository, bundle);
    const binding: MixedFileBinding = { kind: 'bundle', base: bundle };
    if (!stat(join(bundle, 'definition.json'))) {
      const policy = json(join(directory, 'policy-1.json'));
      if (policy.deploymentId !== old.deploymentId) continue;
      requireIdleMixedBundle(bundle);
      const { state, frozenFiles } = readMixedRun(bundle, repository);
      assert.ok(matches(policy) && slug.test(policy.batchId) && !state.review && state.inputs[0].kind === 'policy',
        'Cannot confirm interrupted mixed release ownership');
      for (const file of [...frozenFiles, join(directory, 'journal.json')]) files.set(file, binding);
      continue;
    }
    const definition = json(join(bundle, 'definition.json'));
    if (definition.deploymentId !== old.deploymentId) continue;
    validateMixedAllocationDefinition(definition);
    assert.ok(definition.version === 2 && matches(definition),
      'Invalid retired mixed release bundle');
    requireIdleMixedBundle(bundle);
    const { batchId } = definition;
    const prepared = mixedBundleFiles.map(name => join(bundle, name));
    for (const file of prepared) if (stat(file)) {
      assert.ok(stat(file)?.isFile(), 'Invalid prepared mixed release file');
      files.set(file, binding);
    }
    const hasRun = stat(directory);
    assert.ok(!hasRun || hasRun.isDirectory() && fs.realpathSync(directory) === directory, 'Linked mixed run directory');
    const run = hasRun && stat(join(directory, 'journal.json')) ? readMixedRun(bundle, repository) : undefined;
    if (run?.state.review) {
      const { review } = run.state;
      assert.equal(review.definitionSha256, mixedAllocationHash(definition), 'Mixed bundle differs from its reviewed definition');
      run.verifyFiles();
      assert.equal(mixedAllocationHash(json(join(bundle, 'catalog-package.json'))), review.packageSha256,
        'Mixed package differs from its reviewed digest');
      if (run.state.staged) recordDefinition(definition, review.packageSha256);
    } else {
      const { readPreparedMixedRelease } = await import('../ethereum-metadata/mixedAllocation.ts');
      const validated = await readPreparedMixedRelease(bundle);
      assert.deepEqual(validated.definition, definition, 'Prepared release changed during discovery');
      const pkg = join(bundle, 'catalog-package.json');
      if (stat(pkg)) assert.deepEqual(json(pkg).definition, definition, 'Unverified mixed package');
    }
    if (!run) continue;
    const { state, frozenFiles, template } = run;
    const policy = frozenFiles.find(file => basename(file).startsWith('policy-'));
    if (policy) {
      const input = json(policy);
      assert.ok(matches(input) && input.batchId === batchId, 'Frozen mixed release policy scope changed');
    }
    for (const file of [...frozenFiles, join(directory, 'journal.json')]) files.set(file, binding);
    const savedTemplate = join(directory, 'template.json');
    if (state.approval && !template && stat(savedTemplate)) {
      json(savedTemplate);
      files.set(savedTemplate, binding);
    }
    if (state.staged && state.approval) {
      for (const journal of [...(state.priorJournals ?? []), state.approval.journal]) journals.add(journal);
    }
  }
  for (const base of journals) {
    privateLocation(repository, base);
    const checkpoint = base + '.verified.json', receipt = base + '.acknowledged.json';
    if (!stat(base)) {
      assert.ok(!stat(checkpoint) && !stat(receipt), 'Unverified retired mixed release sidecar');
      continue;
    }
    const entry = json(base);
    if (entry.deploymentId !== old.deploymentId) continue;
    assert.ok(matches(entry) && Number.isSafeInteger(entry.expectedRevision) && entry.expectedRevision > 0 &&
      Number.isSafeInteger(entry.sourceCatalogRevision) && entry.sourceCatalogRevision >= 0, 'Invalid retired mixed release journal');
    register(entry);
    const { batchId } = entry;
    const proof = stat(checkpoint) ? json(checkpoint) : undefined;
    if (proof) {
      const watch = proof.watchdog;
      assert.ok(watch?.deploymentId === old.deploymentId && watch.catalogVersion === entry.targetVersion &&
        watch.manifestSha256 === entry.targetSha256 && digest.test(watch.packageSha256) && watch.catalogRevision === proof.catalogRevision &&
        Number.isSafeInteger(proof.catalogRevision) && proof.catalogRevision > 0 &&
        proof.catalogRevision === entry.sourceCatalogRevision + 1, 'Mismatched retired verification checkpoint');
      register({ ...entry, packageSha256: watch.packageSha256 });
    }
    if (stat(receipt)) {
      const ack = json(receipt);
      assert.ok(ack.deploymentId === old.deploymentId && ack.batchId === batchId && ack.packageSha256 === owners.get(batchId)?.packageSha256 &&
        ack.expectedRevision === entry.expectedRevision && proof && ack.catalogRevision === proof.catalogRevision &&
        ack.checkpointSha256 === hash('sha256', fs.readFileSync(checkpoint)), 'Mismatched retired release acknowledgment');
    }
    for (const path of [base, checkpoint, receipt]) if (stat(path)) files.set(path, { kind: 'journal', base });
  }
  return { files, evidence: [...locations.map(row => row.file), ...discoverMixedEvidence(repository, old, owners)] };
}
