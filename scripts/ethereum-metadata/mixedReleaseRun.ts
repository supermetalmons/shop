import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { mixedAllocationCounts, mixedAllocationHash, validateMixedAllocationDefinition, type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { sameRevealCatalog, validateRevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import type { runMixedOperation } from '../ops/ethereumMixedAllocationControl.ts';
import { writeDurableFile } from '../shared/durableFile.ts';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { withRevealAssetImportLock } from './assetImport.ts';
import { withMetadataLock } from './lock.ts';
import type { EvidenceInput } from './mixedReleaseEvidenceChecks.ts';
import { activeMixedPredecessor, mixedPredecessorFile, readMixedPredecessor } from './mixedReleasePredecessor.ts';
import { mixedRunMedia, openMixedRun, parseMixedRun } from './mixedReleaseRunJournal.ts';
import { mixedReleaseFileCommand } from './promoteMixedRelease.ts';

const root = resolve(import.meta.dirname, '../..');
type Options = ReturnType<typeof parseMixedRun>;
type Run = Awaited<ReturnType<typeof openMixedRun>>;
type Definition = Extract<MixedAllocationDefinition, { version: 2 }>;
type Dependencies = {
  root?: string;
  files?: typeof mixedReleaseFileCommand;
  predecessor?: Parameters<typeof activeMixedPredecessor>[3];
  rehearse?: typeof import('./rehearseMixedAllocation.ts').rehearseMixedBundle;
  prepare?: typeof import('./stageMixedRelease.ts').prepareMixedPackage;
  stage?: typeof import('./stageMixedRelease.ts').stageMixedRelease;
  availability?: typeof import('./mixedReleaseEvidenceChecks.ts').checkMixedReleaseAvailability;
  finalize?: typeof import('./mixedReleaseEvidence.ts').finalizeMixedRelease;
  control?: Parameters<typeof runMixedOperation>[1];
  check?: () => void;
};

function checkAssets() {
  const [command, ...args] = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : ['npm'];
  execFileSync(command, [...args, 'run', 'check:ethereum-assets'], { cwd: root, stdio: ['ignore', 2, 2] });
}

function shellPath(path: string) {
  return "'" + path.replaceAll("'", "'\"'\"'") + "'";
}

async function requirePromotion(options: Options, run: Run, definition: Definition, control: Dependencies['control']) {
  const { definitionSha256, packageSha256 } = run.state.review!;
  try {
    const installed = control?.installed ?? (await import('../ops/ethereumMixedAllocationControl.ts')).readPromotedRelease;
    const local = installed(definition.batchId);
    if (mixedAllocationHash(local.definition) !== definitionSha256) throw new Error('Installed definition changed.');
    validateRevealAssetCatalog(local.targetCatalog, definition.target);
  } catch (cause) {
    const template = run.template ?? join(options.directory, 'template.json');
    throw new Error('Missing or conflicting local mixed release. Restore the reviewed checkout or repeat local promotion with the frozen inputs, then resume the same run.\n' +
      'npm run ethereum:mixed-allocation -- promote --bundle ' + shellPath(options.bundle) +
      ' --definition-sha256 ' + definitionSha256 + ' --package-sha256 ' + packageSha256 +
      ' --template-file ' + shellPath(template) + ' --write\nnpm run check:ethereum-assets', { cause });
  }
}

async function retryUnclaimedRelease(definition: Definition, options: Options, run: Run, control: Dependencies['control']) {
  const { state, save } = run;
  const approved = state.approval!;
  const { journalPath, revision, deploymentId, packageSha256 } = options;
  if (!options.definitionSha256 || !packageSha256 || !revision || revision <= approved.expectedRevision ||
    !journalPath || journalPath === approved.journal || existsSync(journalPath) || state.priorJournals?.includes(journalPath)) {
    throw new Error('Resume the original deployment, revision and journal. A lost initial claim requires both reviewed digests, a higher revision and a fresh journal.');
  }
  const { runMixedOperation, resolveMixedOperation } = await import('../ops/ethereumMixedAllocationControl.ts');
  const { registeredRevealCatalog } = await import('../../shared/ethereum/revealCatalogRegistry.ts');
  const { batchId, predecessor } = definition;
  const original = existsSync(approved.journal) ? { revision: approved.expectedRevision, journalPath: approved.journal } : { revision, journalPath };
  const { registry, operation } = await resolveMixedOperation(definition, {
    command: 'apply', batchId, deploymentId, packageSha256, ...original,
  }, control);
  if (operation.sourceCatalogRevision !== approved.sourceCatalogRevision || registry.catalogRevision !== approved.sourceCatalogRevision ||
    registry.catalogVersion !== definition.originCatalogVersion || registry.revision !== revision || registry.catalogUpdateId != null ||
    registry.catalogUpdateStartedAtMs != null || !sameRevealCatalog(registeredRevealCatalog(registry), predecessor)) throw new Error('Retry requires the same idle predecessor and catalog revision.');
  if (state.staged) {
    const status = await runMixedOperation({ command: 'status', batchId, journalPath, packageSha256, revision, deploymentId }, control);
    if (status.phase !== 'unstarted' || status.registryRevision !== revision || status.catalogUpdateId !== null ||
      status.catalogRevision !== approved.sourceCatalogRevision) {
      throw new Error('Only a confirmed unstarted release may retry its initial claim.');
    }
  }
  if (existsSync(journalPath)) throw new Error('The requested retry journal is no longer unused.');
  (state.priorJournals ??= []).push(approved.journal);
  state.approval = { ...approved, expectedRevision: revision, journal: journalPath };
  delete state.applyMedia;
  save();
}

async function reviewCandidate({ bundle, write }: Options, run: Run, dependencies: Dependencies) {
  const { state, save, prepareArgs, verifyFiles } = run;
  const files = dependencies.files ?? mixedReleaseFileCommand;
  if (!state.review && write) throw new Error('Finish local rehearsal before approving the mixed release.');
  const prepared = run.prepared ?? (!state.review && prepareArgs.length ? await files('prepare', prepareArgs) : undefined);
  const definition: unknown = JSON.parse(readFileSync(join(bundle, 'definition.json'), 'utf8'));
  validateMixedAllocationDefinition(definition);
  if (definition.version !== 2) throw new Error('The mixed release runner requires a v2 definition.');
  const definitionSha256 = mixedAllocationHash(definition);
  const { batchId, predecessor, target: catalog, sourceSha256 } = definition;
  const counts = mixedAllocationCounts(definition);
  if ((state.review?.definitionSha256 ?? prepared?.definitionSha256 ?? definitionSha256) !== definitionSha256) {
    throw new Error('Mixed release definition changed after preparation.');
  }
  if (!state.review) {
    if (!state.predecessorSupportSha256) {
      const { resolveMixedOperation } = await import('../ops/ethereumMixedAllocationControl.ts');
      const { registry } = await resolveMixedOperation(definition, {
        command: 'status', batchId, deploymentId: definition.deploymentId, revision: undefined, journalPath: undefined, packageSha256: undefined,
      }, dependencies.control);
      const { row, blocks } = await activeMixedPredecessor(bundle, definition, registry, dependencies.predecessor);
      const savedRevision = readMixedPredecessor(bundle, definition, blocks)?.row.expectedRevision ?? row.expectedRevision;
      if (savedRevision > row.expectedRevision) throw new Error('The live registry revision predates the saved predecessor.');
      const file = join(bundle, mixedPredecessorFile);
      writeJsonOnce(file, { ...row, expectedRevision: savedRevision });
      state.predecessorSupportSha256 = hash('sha256', readFileSync(file));
      save();
    }
    const rehearse = dependencies.rehearse ?? (await import('./rehearseMixedAllocation.ts')).rehearseMixedBundle;
    const rehearsal = await rehearse(bundle);
    if (rehearsal.batchId !== batchId || rehearsal.ready !== counts.readyCount || rehearsal.published !== counts.readyCount ||
      rehearsal.preassigned !== counts.preassignedCount || rehearsal.future !== counts.futureCount || rehearsal.supply !== 111_111 ||
      rehearsal.verificationPasses < 2) throw new Error('Mixed release rehearsal did not verify the reviewed allocation.');
    const prepare = dependencies.prepare ?? (await import('./stageMixedRelease.ts')).prepareMixedPackage;
    const { packageSha256 } = await prepare({ bundle, definition, definitionSha256 }, join(dependencies.root ?? root, 'releases'));
    state.review = { definitionSha256, packageSha256, bundleSha256: verifyFiles() };
    save();
  } else if (!state.complete) verifyFiles();
  const summary = { batchId, deploymentId: definition.deploymentId, chainId: definition.chainId, predecessor, catalog, sourceSha256,
    definitionSha256, packageSha256: state.review.packageSha256, ...counts };
  return { definition, summary };
}

async function advance(options: Options, dependencies: Dependencies) {
  const { bundle, directory, deploymentId, write } = options;
  const run = await openMixedRun(options, dependencies.root ?? root, dependencies.files);
  const { state, save, sources, template } = run;
  const { definition, summary } = await reviewCandidate(options, run, dependencies);
  const { batchId, definitionSha256, packageSha256 } = summary;
  if (!write) {
    const catalogChanges = state.complete ? undefined : await (await import('./stageMixedRelease.ts')).previewMixedPackage({
      bundle, definition, definitionSha256, packageSha256,
    });
    return { ...summary, phase: state.complete ? 'complete' : state.approval ? 'approved' : 'review', catalogChanges, ...state.complete };
  }
  if (definition.chainId === 1 && !deploymentId) throw new Error('Mainnet writes require the explicit --deployment-id on every run.');
  if (deploymentId && deploymentId !== definition.deploymentId ||
    (!state.approval || options.definitionSha256 !== undefined) && options.definitionSha256 !== definitionSha256 ||
    (!state.approval || options.packageSha256 !== undefined) && options.packageSha256 !== packageSha256 ||
    state.approval && state.approval.deploymentId !== deploymentId) {
    throw new Error('Use the reviewed --definition-sha256 and --package-sha256, original deployment, revision and journal.');
  }
  const changedClaim = state.approval && (options.revision !== undefined && options.revision !== state.approval.expectedRevision ||
    options.journalPath && options.journalPath !== state.approval.journal);
  if (state.complete) {
    if (changedClaim) throw new Error('Resume the original deployment, revision and journal.');
    return { ...summary, phase: 'complete', ...state.complete };
  }
  const finish = async (status?: EvidenceInput['status']) => {
    run.verifyFiles();
    const finalize = dependencies.finalize ?? (await import('./mixedReleaseEvidence.ts')).finalizeMixedRelease;
    const report = await finalize({ bundle, sources, ...state.approval!, packageSha256, status,
      promotionMedia: state.promotionMedia, applyMedia: state.applyMedia, recheckedMedia: state.recheckedMedia });
    if (report.definitionSha256 !== definitionSha256) throw new Error('Final evidence does not match the approved release.');
    state.complete = { directory: report.directory, definitionSha256, verifiedUtc: report.verifiedUtc };
    save();
    return { ...summary, phase: 'complete', ...state.complete };
  };
  const checkpoint = state.approval && lstatSync(state.approval.journal + '.verified.json', { throwIfNoEntry: false });
  if (checkpoint) {
    if (changedClaim) throw new Error('Resume the verified release with its original journal and revision.');
    if (!state.staged || !checkpoint.isFile()) throw new Error('Invalid mixed verification checkpoint.');
    return finish();
  }
  if (state.approval && !state.promotionMedia) await withRevealAssetImportLock(dependencies.root ?? root, async () => {});
  if (state.promotionMedia) await requirePromotion(options, run, definition, dependencies.control);
  const candidate = { bundle, definition, definitionSha256, packageSha256 };
  const prepare = dependencies.prepare ?? (await import('./stageMixedRelease.ts')).prepareMixedPackage;
  const releases = join(dependencies.root ?? root, 'releases');
  const resumingStaged = !!state.staged;
  if ((await prepare(candidate, resumingStaged ? null : releases)).packageSha256 !== packageSha256) {
    throw new Error('Catalog package changed after review. Restore the reviewed files before resuming.');
  }
  run.verifyFiles();
  if (changedClaim) await retryUnclaimedRelease(definition, options, run, dependencies.control);
  const approved = state.approval;
  const { runMixedOperation, resolveMixedOperation } = await import('../ops/ethereumMixedAllocationControl.ts');
  const { operation, path: journal, registry } = await resolveMixedOperation(definition, {
    command: 'apply', batchId, deploymentId, packageSha256, revision: approved?.expectedRevision ?? options.revision,
    journalPath: approved?.journal ?? options.journalPath,
  }, dependencies.control);
  const { expectedRevision, sourceCatalogRevision } = operation;
  if (registry.catalogVersion !== definition.originCatalogVersion ||
    approved && (approved.sourceCatalogRevision !== sourceCatalogRevision || approved.expectedRevision !== expectedRevision)) {
    throw new Error('Mixed release registry origin or original journal revision changed.');
  }
  if (!state.promotionMedia) {
    const active = await activeMixedPredecessor(bundle, definition, registry, dependencies.predecessor);
    const { checkPromotionPredecessor } = await import('./stageMixedRelease.ts');
    await checkPromotionPredecessor(candidate, active);
    run.verifyFiles();
  }
  if (!approved) {
    state.approval = { deploymentId, expectedRevision, sourceCatalogRevision, journal };
    save();
  }
  if (!state.promotionMedia) {
    const files = dependencies.files ?? mixedReleaseFileCommand;
    const registeredTemplate = template ?? join(directory, 'template.json');
    if (!template && !existsSync(registeredTemplate)) writeDurableFile({
      filePath: registeredTemplate, source: registry.templateJson, mode: 'create', verificationMessage: 'Could not freeze the registered artwork template.',
    });
    if (!isDeepStrictEqual(JSON.parse(readFileSync(registeredTemplate, 'utf8')), JSON.parse(registry.templateJson))) {
      throw new Error('The supplied artwork template differs from the registered deployment.');
    }
    const promoted = await files('promote', ['--bundle', bundle, '--definition-sha256', definitionSha256,
      '--package-sha256', packageSha256, '--template-file', registeredTemplate, '--write']);
    const receipt = mixedRunMedia.parse('mediaPreflight' in promoted && promoted.mediaPreflight);
    if (receipt.definitionSha256 !== definitionSha256 || promoted.definitionSha256 !== definitionSha256) {
      throw new Error('Promotion did not verify media for the reviewed release.');
    }
    state.promotionMedia = receipt;
    save();
    await requirePromotion(options, run, definition, dependencies.control);
  }
  if (!state.staged) {
    (dependencies.check ?? checkAssets)();
    run.verifyFiles();
    const stage = dependencies.stage ?? (await import('./stageMixedRelease.ts')).stageMixedRelease;
    const staged = await stage({ ...candidate, expectedRevision });
    if (staged.packageSha256 !== packageSha256) throw new Error('Staged package differs from the approved release.');
    state.staged = packageSha256;
    save();
  }
  const { checkMixedReleaseAvailability, completedMixedRelease } = await import('./mixedReleaseEvidenceChecks.ts');
  const preflight: typeof import('./mixedMedia.ts').preflightMixedMedia = dependencies.control?.preflight ??
    (async (_definition, _catalog, request, templateJson) => (await import('./stageMixedRelease.ts')).preflightFrozenMixedMedia(
      candidate, request, templateJson));
  run.verifyFiles();
  const { mediaPreflight, ...status } = await runMixedOperation({
    command: 'apply', batchId, revision: expectedRevision, journalPath: journal, packageSha256, deploymentId,
  }, {
    ...dependencies.control,
    async checkPendingInput() {
      const { checkPendingMixedInput } = await import('./stageMixedRelease.ts');
      await checkPendingMixedInput(candidate, releases);
    },
    async preflight(...args) {
      const receipt = await preflight(...args);
      await (dependencies.availability ?? checkMixedReleaseAvailability)(definition, sourceCatalogRevision);
      return receipt;
    },
    beforeActivate: run.verifyFiles,
    onProgress: dependencies.control?.onProgress ?? (result => process.stderr.write(JSON.stringify(result) + '\n')),
    onMediaPreflight(receipt) {
      run.verifyFiles();
      if (receipt.definitionSha256 !== definitionSha256) throw new Error('Live preflight differs from the approved release.');
      state.applyMedia = receipt;
      save();
    },
  });
  const evidence = { bundle, sources, deploymentId, journal, expectedRevision, sourceCatalogRevision, packageSha256, status };
  completedMixedRelease(evidence, definition, status, Date.now());
  if (!state.applyMedia && !state.recheckedMedia) {
    const { readPreparedMixedRelease } = await import('./mixedAllocation.ts');
    const { targetCatalog } = await readPreparedMixedRelease(bundle);
    state.recheckedMedia = await preflight(definition, targetCatalog, fetch, registry.templateJson);
    save();
  }
  return finish(status);
}

export async function runMixedRelease(args: string[], dependencies: Dependencies = {}) {
  const options = parseMixedRun(args);
  return withMetadataLock(options.directory + '.lock', () => advance(options, dependencies));
}
