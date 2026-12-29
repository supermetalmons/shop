import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { syncDirectory, syncParentDirectory } from '../shared/durableFile.ts';
import { writeDurableJsonJournal } from '../shared/durableJsonJournal.ts';
import { recoverMixedFreeze, trackExternalMixedBundle, trackMixedFreeze } from '../shared/ethereumMixedReleaseLocations.ts';
import { privateHatchPath } from './privateHatchPath.ts';
import { mixedReleaseFileCommand } from './promoteMixedRelease.ts';
import { mixedPredecessorFile } from './mixedReleasePredecessor.ts';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.int().nonnegative();
export const mixedRunMedia = z.strictObject({ mediaObjects: count, traitSources: count, checkedAt: z.iso.datetime(), definitionSha256: digest });
const inputKind = z.enum(['policy', 'source', 'gif-receipt', 'predecessor-source', 'template-file']);
export const mixedBundleFiles = ['original-input.json', 'source.json', 'definition.json', 'manifest.json', 'predecessor.json',
  'owner-supplement.json', 'collection-blocks.json', 'catalog-package.json', mixedPredecessorFile];

function runJournal(root: string) {
  const storedPath = (folder: string) => z.codec(z.string().min(1), z.string().refine(isAbsolute), {
    encode: file => file.startsWith(join(root, folder) + sep) ? relative(root, file) : file,
    decode: file => {
      if (isAbsolute(file)) return file;
      const full = resolve(root, file);
      if (!file.startsWith(folder + sep) || relative(root, full) !== file) throw new Error('Invalid relative mixed release path.');
      return full;
    },
  });
  const applicationJournal = storedPath('.operations');
  return z.strictObject({
    version: z.literal(1),
    inputs: z.array(z.strictObject({ kind: inputKind, gzip: z.boolean(), sha256: digest })).min(1),
    predecessorSupportSha256: digest.optional(),
    review: z.strictObject({ definitionSha256: digest, packageSha256: digest, bundleSha256: digest }).optional(),
    approval: z.strictObject({
      deploymentId: z.string().optional(),
      expectedRevision: z.int().positive(), sourceCatalogRevision: count, journal: applicationJournal,
    }).optional(),
    priorJournals: z.array(applicationJournal).optional(),
    promotionMedia: mixedRunMedia.optional(),
    staged: digest.optional(),
    applyMedia: mixedRunMedia.optional(),
    recheckedMedia: mixedRunMedia.optional(),
    complete: z.strictObject({ directory: storedPath('releases'), definitionSha256: digest, verifiedUtc: z.iso.datetime() }).optional(),
  });
}
type Journal = z.infer<ReturnType<typeof runJournal>>;
type Input = { kind: z.infer<typeof inputKind>; path: string };

export function parseMixedRun(args: string[]) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    source: { type: 'string', multiple: true }, 'gif-receipt': { type: 'string', multiple: true },
    policy: { type: 'string' }, 'predecessor-source': { type: 'string' }, 'template-file': { type: 'string' },
    bundle: { type: 'string' }, write: { type: 'boolean' }, 'definition-sha256': { type: 'string' },
    'package-sha256': { type: 'string' }, 'expected-revision': { type: 'string' },
    'deployment-id': { type: 'string' }, journal: { type: 'string' },
  } });
  const single = tokens.flatMap(token => token.kind === 'option' && !['source','gif-receipt'].includes(token.name) ? [token.name] : []);
  const revision = values['expected-revision'];
  if (!values.bundle || single.length !== new Set(single).size ||
    tokens.some(token => token.kind === 'option' && token.value !== undefined && !token.value.trim()) ||
    revision !== undefined && (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision))) ||
    !values.write && (revision || values.journal || values['deployment-id'] || values['definition-sha256'] || values['package-sha256'])) {
    throw new Error('Invalid mixed run arguments. Supply a private --bundle and use approval flags only with --write.');
  }
  const inputs: Input[] = [];
  for (const kind of inputKind.options) {
    const value = values[kind];
    if (value) for (const path of Array.isArray(value) ? value : [value]) inputs.push({ kind, path });
  }
  if (inputs.length && (!values.source || !values.policy)) throw new Error('Supply both --policy and --source when freezing inputs.');
  const bundle = privateHatchPath(values.bundle);
  return {
    bundle, directory: privateHatchPath(bundle + '.run'), inputs, write: !!values.write, deploymentId: values['deployment-id'],
    definitionSha256: values['definition-sha256'], packageSha256: values['package-sha256'],
    revision: revision ? Number(revision) : undefined, journalPath: values.journal && privateHatchPath(values.journal),
  };
}
type Options = ReturnType<typeof parseMixedRun>;

function fileHash(bytes: Buffer, kind?: Input['kind']) {
  if (kind === 'source' && !isUtf8(bytes)) throw new Error('Mixed release source exports must be valid UTF-8.');
  return hash('sha256', bytes);
}

function filename(file: Journal['inputs'][number], index: number) {
  return file.kind + '-' + (index + 1) + '.json' + (file.gzip ? '.gz' : '');
}

function prepareArgs(bundle: string, directory: string, inputs: Journal['inputs']) {
  const args = inputs.flatMap((file, index) => file.kind === 'template-file' ? [] :
    ['--' + file.kind, join(directory, filename(file, index))]);
  return [...args, '--bundle', bundle];
}

async function trackBundle(root: string, bundle: string, directory: string) {
  const policy = join(directory, 'policy-1.json');
  await trackExternalMixedBundle(root, bundle, existsSync(policy) ? policy : join(bundle, 'definition.json'));
}

async function freezeInputs({ inputs, directory, bundle, write }: Options, root: string, command: typeof mixedReleaseFileCommand) {
  if (write) throw new Error('Run without --write using the original inputs to prepare and review this bundle first.');
  const existing = existsSync(join(bundle, 'definition.json'));
  if (!inputs.length && !existing) throw new Error('A new release requires --policy and --source.');
  const supplied: Input[] = inputs.length ? inputs : [{ kind: 'source', path: join(bundle, 'original-input.json') }];
  const bytes = supplied.map(input => readFileSync(input.path));
  const files = supplied.map(({ kind, path }, index) => ({
    kind, gzip: kind === 'predecessor-source' && path.endsWith('.gz'), sha256: fileHash(bytes[index], kind),
  }));
  const journal = JSON.stringify({ version: 1, inputs: files }, null, 2) + '\n';
  const inputsSha256 = hash('sha256', journal);
  recoverMixedFreeze(root, bundle, inputsSha256);
  const temp = mkdtempSync(directory + '.tmp-');
  let marker: string | undefined;
  try {
    marker = await trackMixedFreeze(root, bundle, existing ? join(bundle, 'definition.json') : inputs[0].path, temp, inputsSha256);
    for (const [index, file] of files.entries()) {
      writeFileSync(join(temp, filename(file, index)), bytes[index], { flag: 'wx', flush: true, mode: 0o600 });
    }
    const prepared = existing && inputs.length ? await command('prepare', prepareArgs(bundle, temp, files)) : undefined;
    writeFileSync(join(temp, 'journal.json'), journal, { flag: 'wx', flush: true, mode: 0o600 });
    await trackBundle(root, bundle, temp);
    syncDirectory(temp);
    renameSync(temp, directory);
    syncParentDirectory(directory);
    return prepared;
  } finally {
    rmSync(temp, { recursive: true, force: true });
    if (marker) unlinkSync(marker);
  }
}

export async function openMixedRun(options: Options, root: string, command = mixedReleaseFileCommand) {
  let prepared;
  if (existsSync(options.directory)) {
    recoverMixedFreeze(root, options.bundle);
    await trackBundle(root, options.bundle, options.directory);
  } else prepared = await freezeInputs(options, root, command);
  const run = readMixedRun(options.bundle, root, options.inputs);
  return { ...run, prepared };
}

export function readMixedRun(bundle: string, root: string, inputs: Input[] = []) {
  const journal = runJournal(root);
  const directory = bundle + '.run';
  const path = join(directory, 'journal.json');
  if (!lstatSync(path).isFile()) throw new Error('Invalid mixed run journal.');
  let source = readFileSync(path, 'utf8');
  const state = journal.parse(JSON.parse(source));
  if (inputs.length && inputs.length !== state.inputs.length ||
    state.approval && !state.review ||
    state.promotionMedia && (!state.approval || state.promotionMedia.definitionSha256 !== state.review?.definitionSha256) ||
    state.staged && (!state.promotionMedia || state.staged !== state.review?.packageSha256) ||
    state.complete && !state.applyMedia && !state.recheckedMedia ||
    [state.applyMedia, state.recheckedMedia, state.complete].some(value => value && (!state.staged || value.definitionSha256 !== state.review?.definitionSha256))) {
    throw new Error('Mixed run journal does not match its frozen inputs or approval.');
  }
  const reads = new Map<string, { stamp: string; digest: string }>();
  function fileDigest(path: string, kind?: Input['kind']) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error('A frozen release file is missing or invalid. Restore the reviewed files before resuming.');
    const stamp = [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('/');
    const cached = reads.get(path);
    if (cached?.stamp === stamp) return cached.digest;
    const digest = fileHash(readFileSync(path), kind);
    reads.set(path, { stamp, digest });
    return digest;
  }
  const frozen = state.inputs.map((file, index) => {
    const path = join(directory, filename(file, index));
    if (fileDigest(path, file.kind) !== file.sha256 ||
      inputs.length && (inputs[index].kind !== file.kind || hash('sha256', readFileSync(inputs[index].path)) !== file.sha256)) {
      throw new Error('Mixed run inputs differ from the frozen release.');
    }
    return { kind: file.kind, path, sha256: file.sha256 };
  });
  const predecessorPath = join(bundle, mixedPredecessorFile);
  function verifyPredecessor() {
    if (state.predecessorSupportSha256 && fileDigest(predecessorPath) !== state.predecessorSupportSha256) {
      throw new Error('Frozen predecessor changed. Restore the reviewed files before resuming.');
    }
  }
  verifyPredecessor();
  function verifyFiles() {
    if (frozen.some((file, index) => fileDigest(file.path, file.kind) !== state.inputs[index].sha256)) {
      throw new Error('Mixed run inputs differ from the frozen release.');
    }
    verifyPredecessor();
    const files = mixedBundleFiles.filter(name => name !== mixedPredecessorFile || lstatSync(predecessorPath, { throwIfNoEntry: false }))
      .map(name => [name, fileDigest(join(bundle, name))]);
    const bundleSha256 = hash('sha256', JSON.stringify([state.inputs, files]));
    if (state.review && state.review.bundleSha256 !== bundleSha256) {
      throw new Error('Frozen package or prepared files changed. Restore the reviewed files before resuming.');
    }
    return bundleSha256;
  }
  function save() {
    source = writeDurableJsonJournal({ filePath: path, expectedSource: source, value: journal.encode(state),
      changedMessage: 'Mixed run journal changed during the release.', verificationMessage: 'Mixed run journal could not be verified.' });
  }
  return {
    state, save, verifyFiles, frozenFiles: frozen.map(file => file.path),
    prepareArgs: frozen.some(file => file.kind === 'policy') ? prepareArgs(bundle, directory, state.inputs) : [],
    sources: frozen.filter(file => file.kind === 'source').map(({ path, sha256 }) => ({ path, sha256 })),
    template: frozen.find(file => file.kind === 'template-file')?.path,
  };
}
