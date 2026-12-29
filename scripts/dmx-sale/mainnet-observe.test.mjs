import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {runScheduledReconciliations} from '../../cloud/workers/api/src/workerScheduled.ts';
import {emptyReconciliationResult} from '../../cloud/workers/api/src/reconciliationResult.ts';
import {jsonObjectStream, mainnetTailArguments, observeScheduledChild, scheduledJobs, scheduledObservation} from './mainnet-observe.mjs';

const versionId = '65c449af-9cd7-4001-9afd-1de2a27ec4b2';
const afterMs = 1796240000000;
const options = {versionId, afterMs};
function event() {
  return {scriptName: 'mons-shop-api', scriptVersion: {id: versionId}, outcome: 'ok', exceptions: [],
    event: {cron: '*/5 * * * *', scheduledTime: afterMs + 300000}, eventTimestamp: afterMs + 300001,
    logs: scheduledJobs.map((job, i) => ({level: 'log', timestamp: afterMs + 300002 + i,
      message: [{event: 'scheduled_reconciliation_job', job, outcome: 'succeeded', durationMs: 10,
        attempted: 1, completed: 1, deferred: 0, skipped: 0, failed: 0,
        privateIdentity: 'DO-NOT-PUBLISH', arbitraryError: 'DO-NOT-PUBLISH'}]}))};
}
function child() {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.signals = [];
  child.kill = signal => {child.signals.push(signal); queueMicrotask(() => child.emit('close', 0, signal)); return true;};
  return child;
}

test('scheduler observation accepts the Worker logs and preserves report order and job counters', async t => {
  const logs = [];
  t.mock.method(console, 'log', entry => logs.push({message: [entry]}));
  const reconcilers = Object.fromEntries(scheduledJobs.map((job, i) => [
    job, async () => ({...emptyReconciliationResult(), attempted: i + 1, completed: i + 1}),
  ]));
  await runScheduledReconciliations({}, new AbortController().signal, reconcilers);
  const result = scheduledObservation({...event(), logs}, options, afterMs + 301000);
  assert.equal(result.status, 'observed');
  assert.equal(result.workerVersionId, versionId); assert.equal(result.exceptionCount, 0);
  assert.deepEqual(result.jobs.map(row => row.job), [
    'notifications', 'ops', 'packStatus', 'stripe', 'stripeNotifications', 'shippedNotifications', 'receiptClaims',
    'receiptClaimNotifications', 'preorders', 'ethereum', 'dmxRedemptions', 'passkeyMints', 'ethereumReveal',
  ]);
  assert.deepEqual(result.jobs.map(row => row.completed), scheduledJobs.map((_, i) => i + 1));
});

test('scheduler accepts structured or JSON-string console records and ISO event timestamps', () => {
  const entry = event();
  entry.event.scheduledTime = new Date(entry.event.scheduledTime).toISOString();
  entry.eventTimestamp = new Date(entry.eventTimestamp).toISOString();
  entry.logs = entry.logs.map(row => ({...row, message: [JSON.stringify(row.message[0])]}));
  const result = scheduledObservation(entry, options);
  assert.equal(result.jobCount, scheduledJobs.length);
  assert.ok(!JSON.stringify(result).includes('DO-NOT-PUBLISH'));
});

test('scheduler ignores older, other-version, other-worker and nonscheduled events', () => {
  for (const change of [row => {row.event.scheduledTime = afterMs - 1;}, row => {row.eventTimestamp = afterMs - 1;},
    row => {row.scriptName = 'another-worker';}, row => {row.scriptVersion.id = '00000000-0000-4000-8000-000000000000';},
    row => {delete row.scriptVersion;}, row => {row.event = {request: {url: 'https://example.test'}};},
    row => {row.event.cron = '* * * * *';}]) {
    const row = event(); change(row); assert.equal(scheduledObservation(row, options), null);
  }
});

test('scheduler rejects failures, exceptions, partial summaries and duplicate jobs without leaking raw messages', () => {
  for (const change of [row => {row.outcome = 'exception';}, row => {row.exceptions = [{message: 'DO-NOT-PUBLISH'}];},
    row => {row.logs[0].message[0].outcome = 'failed';}, row => {row.logs[0].message[0].failed = 1;},
    row => {row.logs.pop();}, row => {row.logs.push(row.logs[0]);}, row => {row.logs[0].message[0].job = 'unknown';},
    row => {delete row.logs[0].message[0].attempted;}, row => {row.logs[0].message[0].durationMs = -1;},
    row => {delete row.event.scheduledTime;}, row => {delete row.exceptions;}, row => {row.truncated = true;}]) {
    const row = event(); change(row);
    assert.throws(() => scheduledObservation(row, options), error => !error.message.includes('DO-NOT-PUBLISH'));
  }
});

test('stream parser handles multiline, adjacent objects, escaped braces and split UTF-8 safely', () => {
  const expected = [{text: 'quote " brace { } slash \\ snow ☀', nested: {x: ['}']}}, event()];
  const raw = Buffer.from('Wrangler connected\n' + expected.map(row => JSON.stringify(row, null, 2)).join('\n'));
  const output = []; const stream = jsonObjectStream(row => output.push(row));
  for (let i = 0; i < raw.length; i += 7) stream.push(raw.subarray(i, i + 7));
  stream.finish(); assert.deepEqual(output, expected);
  assert.throws(() => jsonObjectStream(() => {}).push(Buffer.from('{invalid}')), /invalid JSON/);
  const partial = jsonObjectStream(() => {}); partial.push(Buffer.from('{"foo":'));
  assert.throws(() => partial.finish(), /incomplete JSON/);
  assert.throws(() => jsonObjectStream(() => {}, 20).push(Buffer.from(JSON.stringify({x: 'a'.repeat(100)}))), /size limit/);
});

test('a qualifying cron stops the child automatically and returns only aggregate results', async () => {
  const process = child(); const captured = [];
  const waiting = observeScheduledChild(process, {...options, timeoutMs: 1000}, {onStdout: bytes => captured.push(bytes),
    now: () => afterMs + 310000});
  const old = event(); old.event.scheduledTime = afterMs - 1;
  process.stdout.write(JSON.stringify(old) + '\n');
  process.stdout.write(JSON.stringify(event(), null, 2));
  const result = await waiting;
  assert.deepEqual(process.signals, ['SIGINT']); assert.equal(result.jobCount, scheduledJobs.length);
  assert.equal(result.observedAtMs, afterMs + 310000); assert.equal(captured.length, 2);
});

test('failed cron evidence stops the child and cannot be replaced by a later healthy event', async () => {
  const process = child(); const bad = event(); bad.logs[0].message[0].failed = 1;
  const waiting = observeScheduledChild(process, {...options, timeoutMs: 1000});
  process.stdout.write(JSON.stringify(bad) + JSON.stringify(event()));
  await assert.rejects(waiting, /job failed/); assert.deepEqual(process.signals, ['SIGINT']);
});

test('deadline, early stream exit, child errors and caller abort never report success', async () => {
  const timeout = child();
  await assert.rejects(observeScheduledChild(timeout, {...options, timeoutMs: 5}), /timeout/);
  assert.deepEqual(timeout.signals, ['SIGINT']);
  const exited = child(); const end = observeScheduledChild(exited, {...options, timeoutMs: 1000});
  exited.emit('close', 0); await assert.rejects(end, /before a qualifying/);
  const failed = child(); const fail = observeScheduledChild(failed, {...options, timeoutMs: 1000});
  failed.emit('error', new Error('DO-NOT-PUBLISH')); await assert.rejects(fail, /could not start/);
  const aborted = child(); const controller = new AbortController();
  const abort = observeScheduledChild(aborted, {...options, timeoutMs: 1000}, {signal: controller.signal});
  controller.abort(new Error('DO-NOT-PUBLISH')); await assert.rejects(abort, /interrupted/);
});

test('tail arguments retain default sampling and pin the version without hiding failing invocations', () => {
  const args = mainnetTailArguments(versionId);
  assert.deepEqual(args.slice(1), ['tail', 'mons-shop-api',
    '--config', resolve('scripts/ops/cli.wrangler.jsonc'),
    '--env-file', resolve('cloud/workers/api/release.env'), '--format', 'json', '--search', 'scheduled_reconciliation_job',
    '--version-id', versionId]);
  assert.ok(!args.includes('--status'));
  assert.throws(() => mainnetTailArguments('invalid'));
  assert.throws(() => scheduledObservation(event(), {...options, afterMs: 0}));
  assert.throws(() => observeScheduledChild(child(), {...options, timeoutMs: 660001}));
});

const watchdog = {deploymentId: 'test-111k', catalogRevision: 4, registryRevision: 15, catalogVersion: '111k-v42',
  manifestSha256: 'b'.repeat(64), packageSha256: 'c'.repeat(64)};
const mixed = {...options, watchdog};
const proof = {event: 'scheduled_reconciliation_job_reveal_watchdog', outcome: 'succeeded', ...watchdog, privateText: 'DO-NOT-PUBLISH'};

function mixedEvent(...proofs) {
  const row = event();
  row.logs.push({message: proofs});
  return row;
}

test('mixed observations wait for the exact post-window watchdog when the scheduler rotates deployments', async () => {
  const missing = mixedEvent({...proof, deploymentId: 'other'});
  const early = mixedEvent(proof);
  early.event.scheduledTime = afterMs - 1;
  const ok = mixedEvent(JSON.stringify(proof));
  const process = child();
  const waiting = observeScheduledChild(process, {...mixed, timeoutMs: 1000});
  process.stdout.write(JSON.stringify(missing) + JSON.stringify(early) + JSON.stringify(ok));
  const report = await waiting;
  assert.equal(report.commercePaused, false);
  assert.equal(report.scheduledTimeMs, ok.event.scheduledTime);
  assert.deepEqual(report.watchdog, watchdog);
  assert.ok(!JSON.stringify(report).includes('DO-NOT-PUBLISH'));
});

test('mixed observations reject mismatched or duplicate proofs and inconsistent reveal counters', () => {
  for (const update of [{catalogRevision: 1}, {registryRevision: 3}, {packageSha256: 'd'.repeat(64)},
    {manifestSha256: 'd'.repeat(64)}, {catalogVersion: '111k-v1'}, {outcome: 'failed'}]) {
    assert.throws(() => scheduledObservation(mixedEvent({...proof, ...update}), mixed), /watchdog/);
  }
  assert.throws(() => scheduledObservation(mixedEvent(proof, proof), mixed), /watchdog/);
  for (const update of [{attempted: 0, completed: 0}, {completed: 0}, {attempted: 3}, {deferred: 1}, {skipped: 1}]) {
    const wrong = mixedEvent(proof);
    Object.assign(wrong.logs.find(row => row.message[0].job === 'ethereumReveal').message[0], update);
    assert.throws(() => scheduledObservation(wrong, mixed), /counters/);
  }
});

test('a real paused Commerce dispatch still proves a successful mixed watchdog and remains insufficient for DMX', async t => {
  const logs = [];
  t.mock.method(console, 'log', entry => logs.push({message: [entry]}));
  const data = {
    deployment_id: watchdog.deploymentId, drop_id: '111k_devnet', chain_id: 11155111,
    contract_address: '0x' + '1'.repeat(40), metadata_base_uri: 'https://cdn.mons.shop/111k-sepolia/test-111k/',
    deployment_block: 100, catalog_version: '111k-v5',
    template_json: JSON.stringify({name: 'test', description: '', image: '', attributes: []}),
    template_sha256: 'a'.repeat(64), state: 'active', revision: watchdog.registryRevision, created_at_ms: 1,
    updated_at_ms: 2, provisioned_at_ms: 1, activated_at_ms: 2, last_error: null,
    effective_package_sha256: watchdog.packageSha256, effective_catalog_sha256: watchdog.manifestSha256,
    effective_catalog_version: watchdog.catalogVersion, catalog_revision: watchdog.catalogRevision,
  };
  await runScheduledReconciliations({
    COMMERCE_DB: {prepare: () => ({bind: () => ({first: async () => ({authority_state: 'paused', revision: 1, documents_revision: 0})})})},
    OPS_DB: {prepare: () => ({bind: () => ({all: async () => ({results: [data]}), run: async () => {}})})},
    ETHEREUM_REVEAL: {getByName: () => ({watchdog: async () => ({...watchdog, private: 'DO-NOT-PUBLISH'})})},
  }, new AbortController().signal, {ops: async () => ({...emptyReconciliationResult(), attempted: 1, completed: 1})});
  const paused = {...event(), logs};
  const result = scheduledObservation(paused, mixed);
  assert.equal(result.commercePaused, true);
  assert.deepEqual(result.jobs.map(job => job.job), ['ops', 'ethereumReveal']);
  assert.deepEqual(result.watchdog, watchdog);
  assert.equal(result.jobCount, 2);
  assert.ok(!JSON.stringify(result).includes('DO-NOT-PUBLISH'));
  assert.throws(() => scheduledObservation(paused, options), /every reconciliation job/);
  for (const omitted of ['ops', 'ethereumReveal', 'pause']) {
    const filtered = logs.filter(({message: [entry]}) => omitted === 'pause'
      ? entry.event !== 'scheduled_reconciliation_job_commerce_paused' : entry.job !== omitted);
    assert.throws(() => scheduledObservation({...paused, logs: filtered}, mixed), /every reconciliation job/);
  }
  const bad = structuredClone(paused);
  bad.logs.find(({message: [entry]}) => entry.job === 'ops').message[0].failed = 1;
  assert.throws(() => scheduledObservation(bad, mixed), /job failed/);
  assert.throws(() => scheduledObservation({...paused, logs: [...logs, event().logs[0]]}, mixed), /every reconciliation job/);
});
