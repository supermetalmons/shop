import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cfBinary, createOperatorDirectory, operatorEnvironment } from './cloudflareCli.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type DeploymentRow = {
  id: string;
  created_on: string;
  versions: unknown;
};
type WorkerDeployment = DeploymentRow & { versions: [{ version_id: string; percentage: 100 }] };
type DeploymentIdentity = { deploymentId: string; versionId: string };

export class WorkerVerificationPending extends Error {}

function orderedWorkerDeployments(rows: unknown): DeploymentRow[] {
  assert.ok(Array.isArray(rows) && rows.length > 0 && rows.every(row =>
    typeof row?.id === 'string' && uuid.test(row.id) &&
    typeof row.created_on === 'string' && Number.isFinite(Date.parse(row.created_on))),
  'Current Worker deployment metadata is unavailable');
  const sorted = rows.toSorted((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  assert.ok(sorted.length === 1 || Date.parse(sorted[0].created_on) > Date.parse(sorted[1].created_on),
    'Current Worker deployment is ambiguous');
  return sorted;
}

function singleVersionDeployment({ id, created_on, versions }: DeploymentRow): WorkerDeployment {
  assert.ok(Array.isArray(versions) && versions.length === 1 &&
    typeof versions[0]?.version_id === 'string' && uuid.test(versions[0].version_id) && versions[0].percentage === 100,
  'The Worker must serve one version at 100 percent');
  return { id, created_on, versions: [versions[0]] };
}

export function currentWorkerDeployment(rows: unknown): WorkerDeployment {
  return singleVersionDeployment(orderedWorkerDeployments(rows)[0]);
}

export function workerDeploymentsSince(rows: unknown, previous: DeploymentIdentity): WorkerDeployment[] {
  const history = orderedWorkerDeployments(rows);
  const index = history.findIndex(row => row.id === previous.deploymentId);
  assert.ok(index >= 0, 'Previous Worker deployment is missing.');
  assert.equal(new Set(history.map(row => row.id)).size, history.length, 'Duplicate Worker deployment ID.');
  const prior = singleVersionDeployment(history[index]);
  assert.equal(prior.versions[0].version_id, previous.versionId, 'Previous Worker version differs from the release record.');
  const changes = history.slice(0, index).map(singleVersionDeployment);
  const newerVersions = new Set<string>();
  for (const [i, { versions, created_on }] of history.entries()) {
    if (i > 0 && i <= index + 1) {
      assert.ok(Date.parse(history[i - 1].created_on) > Date.parse(created_on), 'Worker deployment history is ambiguous.');
    }
    assert.ok(Array.isArray(versions) && versions.length > 0 && versions.every(version =>
      typeof version?.version_id === 'string' && uuid.test(version.version_id)), 'Invalid Worker deployment history.');
    assert.ok(!versions.some(version => newerVersions.has(version.version_id)), 'Worker history contains a rollback or redeployment.');
    if (i < index) newerVersions.add(versions[0].version_id);
  }
  return changes;
}

export function readWorkerDeploymentsSince(
  workerName: string, previous: DeploymentIdentity, attempts: number, read = readWorkerMetadata,
): WorkerDeployment[] {
  const pageSize = 10;
  const pageLimit = Math.max(10, Math.ceil((attempts + 1) / pageSize));
  const pages: DeploymentRow[][] = [];
  function readPage(page: number) {
    const result = read(workerName, ['deployments', 'list', '--page', String(page), '--per-page', String(pageSize)]) as {
      deployments?: unknown;
    };
    const rows = result?.deployments;
    assert.ok(Array.isArray(rows) && rows.length <= pageSize, 'Invalid Worker deployment history page.');
    assert.ok(rows.length, 'Previous Worker deployment is missing.');
    return orderedWorkerDeployments(rows);
  }
  for (let page = 1; page <= pageLimit; page++) {
    const rows = readPage(page);
    const last = pages.at(-1)?.at(-1);
    assert.ok(!last || Date.parse(last.created_on) > Date.parse(rows[0].created_on), 'Worker deployment pages overlap.');
    pages.push(rows);
    if (rows.some(row => row.id === previous.deploymentId)) {
      const changes = workerDeploymentsSince(pages.flat(), previous);
      for (let i = pages.length - 2; i >= 0; i--) {
        assert.deepEqual(readPage(i + 1), pages[i], 'Worker deployment history changed during pagination.');
      }
      return changes;
    }
    assert.equal(rows.length, pageSize, 'Previous Worker deployment is missing.');
  }
  throw new Error(`Previous Worker deployment is outside the ${pageLimit * pageSize} most recent deployments.`);
}

export function workerDeploymentAfter(rows: unknown, previous: DeploymentIdentity): WorkerDeployment {
  const changes = workerDeploymentsSince(rows, previous);
  if (!changes.length) throw new WorkerVerificationPending('Cloudflare still reports the previous Worker deployment.');
  assert.equal(changes.length, 1, 'The current Worker deployment does not immediately follow the recorded deployment.');
  return changes[0];
}

export function readWorkerMetadata(workerName: string, args: string[]): unknown {
  const env = operatorEnvironment();
  let output: string;
  try {
    using directory = createOperatorDirectory(workerName);
    output = execFileSync(process.execPath, [cfBinary, 'workers', ...args, '--worker', workerName], {
      cwd: directory.path, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    throw new WorkerVerificationPending(`Deployment lookup failed for ${workerName}. Retry verification.`);
  }
  try {
    return JSON.parse(output);
  } catch {
    throw new WorkerVerificationPending(`Deployment lookup for ${workerName} returned invalid JSON.`);
  }
}
