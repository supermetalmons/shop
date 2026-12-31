import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { accountId, apiWorkerName, frontendWorkerName } from '../../cloud/workers/api/resources.ts';
import { syncDirectory, syncParentDirectory } from './durableFile.ts';
import { writeJsonOnce } from './durableJsonJournal.ts';
import {
  currentWorkerDeployment, readWorkerDeploymentsSince, readWorkerMetadata, workerDeploymentAfter, WorkerVerificationPending,
} from './workerDeployment.ts';

export class WorkerCommandFailed extends Error {}

type StagedWorker = {
  output: string;
  digest: string;
  publish: (tag: string, receipt: string) => void;
};
type NewRelease = {
  api?: StagedWorker;
  frontend?: StagedWorker;
  prepareDatabases: () => void;
  verifySource: () => void;
};
type Deployment = { deploymentId: string; versionId: string };
type PreparedWorker = StagedWorker & { previous: Deployment };
type PairedRelease = {
  id: string;
  accountId: string;
  apiWorkerName: string;
  frontendWorkerName: string;
  apiDigest: string;
  frontendDigest: string;
  previousFrontend: Deployment;
} & ({ format: 1 } | { format: 2; previousApi: Deployment });

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function workerOutputDigest(output: string, copyTo?: string): string {
  const entries: [string, string][] = [];
  function visit(relative: string) {
    const path = join(output, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      if (copyTo) mkdirSync(join(copyTo, relative), { recursive: true, mode: 0o700 });
      entries.push([relative, 'directory']);
      for (const name of readdirSync(path).sort()) visit(join(relative, name));
      if (copyTo) syncDirectory(join(copyTo, relative));
    } else {
      assert.ok(stat.isFile() && relative, 'Expected only regular Worker output files.');
      const bytes = readFileSync(path);
      entries.push([relative, sha256(bytes)]);
      if (copyTo) writeFileSync(join(copyTo, relative), bytes, { flag: 'wx', mode: 0o600, flush: true });
    }
  }
  visit('');
  return sha256(JSON.stringify(entries));
}

export function verifyWorkerTarget(output: string, target: 'api' | 'frontend') {
  const config = JSON.parse(readFileSync(join(output, 'config.json'), 'utf8'));
  const worker = JSON.parse(readFileSync(join(output, 'workers/default/worker.config.json'), 'utf8'));
  const matches = target === 'api' ? worker.name === apiWorkerName :
    worker.name === frontendWorkerName && worker.env?.MONS_API?.type === 'worker' && worker.env.MONS_API.worker === apiWorkerName;
  assert.ok(config.settings?.accountId === accountId && config.buildContext?.isPreview === false &&
    config.buildContext.mode === 'production' && matches,
  `The ${target} package does not target the configured shop Workers.`);
}

function deploymentRows(worker: string) {
  const result = readWorkerMetadata(worker, ['deployments', 'list']) as { deployments?: unknown };
  return result?.deployments;
}

function identity(deployment: ReturnType<typeof currentWorkerDeployment>): Deployment {
  return { deploymentId: deployment.id, versionId: deployment.versions[0].version_id };
}

function current(worker: string, previous?: Deployment): Deployment {
  const rows = deploymentRows(worker);
  return identity(previous ? workerDeploymentAfter(rows, previous) : currentWorkerDeployment(rows));
}

function matchesTag(worker: string, deployment: Deployment, tag: string) {
  const version = readWorkerMetadata(worker, ['versions', 'get', deployment.versionId]) as {
    id?: string; annotations?: Record<string, string>;
  };
  return version?.id === deployment.versionId && version.annotations?.['workers/tag'] === tag;
}

function receiptFiles(dir: string, role: 'api' | 'frontend') {
  return readdirSync(dir).filter(file => file === role + '.jsonl' ||
    (role === 'frontend' && /^frontend\.[0-9a-f-]{36}\.jsonl$/.test(file)));
}

function receiptVersion(dir: string, role: 'api' | 'frontend'): string | undefined {
  const name = role === 'api' ? apiWorkerName : frontendWorkerName;
  let version: string | undefined;
  for (const file of receiptFiles(dir, role)) {
    const path = join(dir, file);
    const stat = lstatSync(path);
    assert.ok(stat.isFile(), 'Invalid Worker receipt file.');
    if (!stat.size) continue;
    const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'deploy');
    assert.ok(rows.length, `Invalid deployment receipt for ${name}.`);
    for (const row of rows) {
      assert.ok(row.version === 1 && row.worker_name === name && row.worker_name_overridden === false &&
        (row.version_id === null || (typeof row.version_id === 'string' && uuid.test(row.version_id))),
      `Invalid deployment receipt for ${name}.`);
      if (row.version_id === null) continue;
      assert.ok(!version || version === row.version_id, `Conflicting deployment receipts for ${name}.`);
      version = row.version_id;
    }
  }
  return version;
}

function publish(worker: StagedWorker, tag: string, receipt: string) {
  assert.equal(readJournal(dirname(receipt)).tag, tag, 'Worker release journal changed before publication.');
  const file = openSync(receipt, 'wx', 0o600);
  try {
    syncParentDirectory(receipt);
    worker.publish(tag, receipt);
  } finally {
    try { fsyncSync(file); } finally { closeSync(file); }
  }
}

function verifyPublished(worker: string, version: string, tag: string, previous?: Deployment) {
  const live = current(worker, previous);
  assert.ok(live.versionId === version && matchesTag(worker, live, tag), `Live ${worker} does not match this release.`);
  assert.deepEqual(current(worker), live, `The ${worker} deployment changed during verification.`);
  return live;
}

function prepareRelease(dir: string, id: string, start: NewRelease) {
  const api = start.api && { ...start.api, previous: current(apiWorkerName) };
  const frontend = start.frontend && { ...start.frontend, previous: current(frontendWorkerName) };
  const first = api ?? frontend;
  assert.ok(first, 'A Worker is required for publication.');
  const record = {
    format: api && frontend ? 2 : 3, id, accountId,
    apiWorkerName: api && apiWorkerName, apiDigest: api?.digest, previousApi: api?.previous,
    frontendWorkerName: frontend && frontendWorkerName, frontendDigest: frontend?.digest, previousFrontend: frontend?.previous,
  };
  if (api) start.prepareDatabases();
  mkdirSync(dir, { mode: 0o700 });
  syncParentDirectory(dir);
  try {
    if (api && frontend) {
      assert.equal(workerOutputDigest(frontend.output, join(dir, 'frontend')), frontend.digest, 'Validated frontend changed.');
    }
    if (api) assert.deepEqual(current(apiWorkerName), api.previous, 'The API deployment changed during preparation.');
    if (frontend) assert.deepEqual(current(frontendWorkerName), frontend.previous, 'The frontend changed during preparation.');
    start.verifySource();
    assert.equal(workerOutputDigest(first.output), first.digest, 'Validated Worker package changed before publication.');
    writeJsonOnce(join(dir, 'release.json'), record);
    return { api, frontend };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function readJournal(dir: string) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  assert.ok(stat?.isDirectory() && !(stat.mode & 0o077), 'Missing or invalid private Worker release directory.');
  const file = join(dir, 'release.json');
  assert.ok(lstatSync(file).isFile(), 'Invalid Worker release journal.');
  const text = readFileSync(file, 'utf8');
  return { text, tag: `shop-${sha256(text)}` };
}

function completeRelease(dir: string, tag: string, live: Record<string, Deployment>) {
  assert.equal(readJournal(dir).tag, tag, 'Worker release journal changed during publication.');
  writeJsonOnce(join(dir, 'complete.json'), live);
}

function verifyApi(dir: string, release: PairedRelease, version: string, tag: string) {
  const checkpoint = join(dir, 'api-live.json');
  const pinned = lstatSync(checkpoint, { throwIfNoEntry: false });
  const previous = release.format === 2 ? release.previousApi : undefined;
  assert.ok(pinned || previous, 'Missing API deployment history. Start a new paired release.');
  assert.notEqual(version, previous?.versionId, 'The API receipt refers to the version from before this release.');
  const api = verifyPublished(apiWorkerName, version, tag, pinned ? undefined : previous);
  writeJsonOnce(checkpoint, api);
  return api;
}

function verifyFrontendHistory(dir: string, previous: Deployment, tag: string, receipt?: string): Deployment {
  assert.notEqual(receipt, previous.versionId, 'The frontend receipt refers to the version from before this release.');
  const changes = readWorkerDeploymentsSince(frontendWorkerName, previous, receiptFiles(dir, 'frontend').length).map(identity);
  for (const deployment of changes) {
    assert.ok(matchesTag(frontendWorkerName, deployment, tag), 'Another release intervened in frontend publication.');
  }
  const active = changes[0] ?? previous;
  if (receipt && active.versionId !== receipt) {
    assert.ok(!changes.some(change => change.versionId === receipt), 'The published frontend has been superseded.');
    throw new WorkerVerificationPending('Cloudflare has not yet reported the frontend version in the receipt.');
  }
  if (changes.length) assert.deepEqual(current(frontendWorkerName), active, 'The frontend changed during verification.');
  return active;
}

function publishFrontend(dir: string, release: PairedRelease, api: Deployment, tag: string, frontend: StagedWorker) {
  verifyFrontendHistory(dir, release.previousFrontend, tag);
  assert.deepEqual(current(apiWorkerName), api, 'The API deployment changed before frontend publication.');
  assert.equal(workerOutputDigest(frontend.output), release.frontendDigest, 'Validated frontend changed.');
  if (receiptVersion(dir, 'frontend')) return;
  console.log('API verified. Publishing the validated frontend.');
  publish(frontend, tag, join(dir, `frontend.${randomUUID()}.jsonl`));
}

function publishSingle(dir: string, id: string, role: 'api' | 'frontend', worker: PreparedWorker) {
  const name = role === 'api' ? apiWorkerName : frontendWorkerName;
  const { tag } = readJournal(dir);
  console.log(`Worker release ${id} for ${name}`);
  try {
    publish(worker, tag, join(dir, role + '.jsonl'));
    const version = receiptVersion(dir, role);
    assert.ok(version, `Missing completed deployment receipt for ${name}.`);
    const live = verifyPublished(name, version, tag, worker.previous);
    completeRelease(dir, tag, { [role]: live });
    console.log(`Verified Worker release ${id}. ${name} ${version}.`);
  } catch (error) {
    console.error(`Publication of ${name} is unconfirmed. Check the live deployment and ${dir} before retrying.`);
    throw error;
  }
}

export function publishWorkers(
  root: string,
  request: NewRelease | string,
  restore: (saved: string, digest: string) => StagedWorker,
) {
  const id = typeof request === 'string' ? request : randomUUID();
  assert.match(id, uuid, 'Expected a paired release ID.');
  const dir = join(root, id);
  const staged = typeof request === 'string' ? undefined : prepareRelease(dir, id, request);
  if (staged?.api && !staged.frontend) return publishSingle(dir, id, 'api', staged.api);
  if (staged?.frontend && !staged.api) return publishSingle(dir, id, 'frontend', staged.frontend);

  const saved = join(dir, 'frontend');
  const { text, tag } = readJournal(dir);
  const release: PairedRelease = JSON.parse(text);
  assert.ok((release.format === 1 || release.format === 2) && release.id === id && release.accountId === accountId &&
    release.apiWorkerName === apiWorkerName && release.frontendWorkerName === frontendWorkerName,
  'Worker release identity differs from the configured shop.');
  console.log(`Paired Worker release ${id}`);
  const done = lstatSync(join(dir, 'complete.json'), { throwIfNoEntry: false }) !== undefined;
  let apiVersion: string | undefined;
  try {
    try {
      if (staged?.api) publish(staged.api, tag, join(dir, 'api.jsonl'));
    } finally {
      apiVersion = receiptVersion(dir, 'api');
    }
    assert.ok(apiVersion, 'Missing completed deployment receipt for the API.');
    const api = verifyApi(dir, release, apiVersion, tag);
    if (!done && !receiptVersion(dir, 'frontend')) {
      const frontend = staged?.frontend ?? restore(saved, release.frontendDigest);
      publishFrontend(dir, release, api, tag, frontend);
    }
    const frontendVersion = receiptVersion(dir, 'frontend');
    if (!frontendVersion) throw new WorkerCommandFailed('Missing completed deployment receipt for the frontend.');
    const frontend = done ? verifyPublished(frontendWorkerName, frontendVersion, tag)
      : verifyFrontendHistory(dir, release.previousFrontend, tag, frontendVersion);
    assert.deepEqual(current(apiWorkerName), api, 'The API deployment changed during frontend publication.');
    completeRelease(dir, tag, { api, frontend });
    rmSync(saved, { recursive: true, force: true });
    console.log(`Verified paired release ${id}. API ${api.versionId}, frontend ${frontend.versionId}.`);
  } catch (error) {
    if (!done && !apiVersion) {
      console.error('API publication is unconfirmed. Check the live deployment before starting a new paired release.');
    } else if (!done && (error instanceof WorkerCommandFailed || error instanceof WorkerVerificationPending)) {
      console.error(`Paired release incomplete. Resume with npm run deploy:both:resume -- ${id}`);
    } else if (!done) {
      console.error('Recovery blocked. Keep the release journal and check the live deployments before starting a new release.');
    }
    throw error;
  }
}
