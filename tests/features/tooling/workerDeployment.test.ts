import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  currentWorkerDeployment, readWorkerDeploymentsSince, workerDeploymentAfter, workerDeploymentsSince, WorkerVerificationPending,
} from '../../../scripts/shared/workerDeployment.ts';

function deployment(second: number, version = randomUUID()) {
  return {
    id: randomUUID(),
    created_on: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    versions: [{ version_id: version, percentage: 100 }],
  };
}

const older = deployment(1);
const prior = deployment(2);
const current = deployment(4);
const previous = { deploymentId: prior.id, versionId: prior.versions[0].version_id };

function pagedHistory(read: (page: number) => unknown, attempts = 0) {
  return readWorkerDeploymentsSince('shop', previous, attempts, (worker, args) => {
    const page = Number(args[3]);
    assert.equal(worker, 'shop');
    assert.deepEqual(args, ['deployments', 'list', '--page', String(page), '--per-page', '10']);
    return { deployments: read(page) };
  });
}

test('history stops at the starting deployment and rechecks earlier pages for drift', () => {
  const rows = Array.from({ length: 28 }, (_, i) => deployment(30 - i));
  for (const [count, expected] of [[9, [1]], [10, [1, 2, 1]], [21, [1, 2, 3, 2, 1]]] as const) {
    const pages: number[] = [];
    const changes = rows.slice(0, count);
    const history = [...changes, prior, older];
    const result = pagedHistory(page => {
      pages.push(page);
      return history.slice((page - 1) * 10, page * 10);
    });
    assert.deepEqual(result, changes);
    assert.deepEqual(pages, expected);
  }
  let reads = 0;
  assert.throws(() => pagedHistory(page => {
    if (page === 1) return rows.slice(0, 10);
    if (page === 2) return ++reads === 1 ? rows.slice(10, 20) : rows.slice(11, 21);
    return [prior];
  }), /changed during pagination/);
});

test('the history bound always leaves space for the starting deployment after the last upload', () => {
  const changes = Array.from({ length: 100 }, (_, i) => deployment(102 - i));
  const rows = [...changes, prior];
  assert.deepEqual(pagedHistory(page => rows.slice((page - 1) * 10, page * 10), changes.length), changes);
});

test('pagination refuses missing, repeated, overlapping, malformed and unbounded deployment pages', () => {
  const head = Array.from({ length: 10 }, (_, i) => deployment(30 - i));
  for (const next of [undefined, [], [null], [current], head, [...head, prior], [head[9], prior],
    [{ ...current, id: head[0].id }, prior], [deployment(3, head[0].versions[0].version_id), prior]]) {
    assert.throws(() => pagedHistory(page => page === 1 ? head : next));
  }
  let pages = 0;
  assert.throws(() => pagedHistory(page => {
    pages++;
    assert.ok(pages <= 10);
    return Array.from({ length: 10 }, (_, i) => deployment(150 - page * 10 - i));
  }), /outside the 100/);
  assert.equal(pages, 10);
});

test('a release can observe several consecutive versions, while an API receipt requires exactly one', () => {
  const middle = deployment(3);
  const rows = [middle, older, current, prior];
  assert.deepEqual(workerDeploymentsSince(rows, previous), [current, middle]);
  assert.throws(() => workerDeploymentAfter(rows, previous), /immediately follow/);
  assert.deepEqual(workerDeploymentsSince([older, prior], previous), []);
  assert.throws(() => workerDeploymentAfter([prior, older], previous), WorkerVerificationPending);
});

test('an earlier rollback or split invalidates the full deployment sequence even with a fresh head', () => {
  const middle = deployment(3);
  const split = { ...middle, versions: [middle, deployment(0)].map(row => ({
    version_id: row.versions[0].version_id, percentage: 50,
  })) };
  assert.throws(() => workerDeploymentsSince([current, split, prior], previous), /100 percent/);
  assert.throws(() => workerDeploymentsSince([current, deployment(3, previous.versionId), prior], previous), /rollback/);
  assert.throws(() => workerDeploymentsSince([deployment(5), current, deployment(3, current.versions[0].version_id), prior], previous), /rollback/);
  assert.throws(() => workerDeploymentsSince([current, middle, deployment(3), prior], previous), /ambiguous/);
  assert.throws(() => workerDeploymentsSince([current, middle, older], previous), /missing/);
});

test('a new Worker version must immediately follow both recorded IDs regardless of response order', () => {
  for (const rows of [[current, prior], [prior, older, current], [older, current, prior]]) {
    const input = Object.freeze(rows);
    assert.deepEqual(workerDeploymentAfter(input, previous), currentWorkerDeployment(input));
    assert.deepEqual(workerDeploymentAfter(input, previous), current);
  }
  assert.throws(() => workerDeploymentAfter([current, prior], { ...previous, deploymentId: randomUUID() }));
  assert.throws(() => workerDeploymentAfter([current, prior], { ...previous, versionId: randomUUID() }));
  assert.throws(() => workerDeploymentAfter([current, prior, deployment(3)], previous));
});

test('incomplete, malformed, ambiguous and duplicated Worker history cannot prove succession', () => {
  for (const rows of [
    undefined, [], [current], [prior], [current, older], [current, prior, null],
    [current, prior, { ...older, created_on: 'invalid' }],
    [current, prior, { ...older, versions: [null] }],
    [current, prior, { ...older, versions: [] }],
    [current, prior, { ...older, id: 'bad-id' }],
    [current, { ...prior, created_on: current.created_on }],
    [current, prior, deployment(2)],
    [current, prior, { ...older, id: prior.id }],
    [{ ...current, id: prior.id }, prior],
  ]) assert.throws(() => workerDeploymentAfter(rows, previous));
});

test('split traffic at either end, same-version redeployments and rollbacks are rejected', () => {
  const split = { ...older, versions: [older, deployment(0)].map(row => ({
    version_id: row.versions[0].version_id, percentage: 50,
  })) };
  assert.deepEqual(workerDeploymentAfter([current, prior, split], previous), current);
  assert.throws(() => workerDeploymentAfter([{ ...current, versions: split.versions }, prior], previous));
  assert.throws(() => workerDeploymentAfter([current, { ...prior, versions: split.versions }], previous));
  assert.throws(() => workerDeploymentAfter([deployment(4, previous.versionId), prior], previous));
  assert.throws(() => workerDeploymentAfter([deployment(4, older.versions[0].version_id), prior, split], previous));
});
