import {apiWorkerName} from '../../cloud/workers/api/resources.ts';
import {operatorEnvironment, wranglerOperatorArgs} from '../shared/cloudflareCli.ts';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {closeSync, mkdtempSync, openSync, writeFileSync, writeSync} from 'node:fs';
import {resolve} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {loadMainnetEnvironment, mainnetDirectory, root} from './mainnet-state.mjs';

export const scheduledJobs = Object.freeze(['notifications', 'ops', 'packStatus', 'stripe', 'stripeNotifications',
  'shippedNotifications', 'receiptClaims', 'receiptClaimNotifications', 'preorders', 'ethereum', 'dmxRedemptions', 'passkeyMints', 'ethereumReveal']);
const cron = '*/5 * * * *';
const maximumTimeoutMs = 11 * 60_000;
const versionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const counterFields = ['attempted', 'completed', 'deferred', 'skipped', 'failed'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateOptions({versionId, afterMs, timeoutMs = maximumTimeoutMs}) {
  assert.ok(typeof versionId === 'string' && versionPattern.test(versionId), 'A Worker version UUID is required');
  assert.ok(Number.isSafeInteger(afterMs) && afterMs > 0, 'An explicit publication cutoff in milliseconds is required');
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= maximumTimeoutMs, 'Observation timeout must be at most eleven minutes');
}

function milliseconds(value) {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function scheduledObservation(event, {versionId, afterMs}, observedAtMs = Date.now()) {
  validateOptions({versionId, afterMs});
  if (!record(event) || event.scriptName !== 'mons-shop-api' || !record(event.event) || event.event.cron !== cron ||
    event.scriptVersion?.id !== versionId) return null;
  const scheduledTimeMs = milliseconds(event.event.scheduledTime);
  const eventTimestampMs = milliseconds(event.eventTimestamp);
  if (scheduledTimeMs === null || eventTimestampMs === null) throw new Error('Scheduled invocation timestamps are missing');
  if (scheduledTimeMs < afterMs || eventTimestampMs < afterMs) return null;
  if (event.truncated !== undefined && event.truncated !== false) throw new Error('Scheduled invocation evidence was truncated');
  if (event.outcome !== 'ok') throw new Error('Scheduled invocation did not complete successfully');
  if (!Array.isArray(event.exceptions) || event.exceptions.length !== 0) throw new Error('Scheduled invocation has exceptions or missing exception evidence');
  if (!Array.isArray(event.logs)) throw new Error('Scheduled invocation logs are missing');
  const jobs = new Map();
  for (const log of event.logs) {
    if (!record(log) || !Array.isArray(log.message)) continue;
    for (const message of log.message) {
      let entry = message;
      if (typeof entry === 'string') {
        try { entry = JSON.parse(entry); } catch { continue; }
      }
      if (!record(entry) || entry.event !== 'scheduled_reconciliation_job') continue;
      if (!scheduledJobs.includes(entry.job) || jobs.has(entry.job)) throw new Error('Scheduled job evidence is duplicated or unexpected');
      if (entry.outcome !== 'succeeded' || entry.failed !== 0) throw new Error('A scheduled reconciliation job failed');
      if (!Number.isSafeInteger(entry.durationMs) || entry.durationMs < 0 ||
        counterFields.some(key => !Number.isSafeInteger(entry[key]) || entry[key] < 0)) {
        throw new Error('Scheduled reconciliation counters are invalid');
      }
      jobs.set(entry.job, {job: entry.job, outcome: 'succeeded', durationMs: entry.durationMs,
        ...Object.fromEntries(counterFields.map(key => [key, entry[key]]))});
    }
  }
  if (jobs.size !== scheduledJobs.length) throw new Error('Scheduled invocation did not report every reconciliation job');
  return {version: 1, status: 'observed', workerVersionId: versionId, cron, afterMs, scheduledTimeMs, eventTimestampMs,
    observedAtMs, invocationOutcome: 'ok', exceptionCount: 0, jobCount: jobs.size,
    jobs: scheduledJobs.map(job => jobs.get(job))};
}

export function jsonObjectStream(onObject, maximumBytes = 2 * 1024 * 1024) {
  const decoder = new StringDecoder('utf8');
  let object = '', depth = 0, quoted = false, escaped = false;
  const consume = text => {
    for (const character of text) {
      if (!depth) {
        if (character !== '{') continue;
        depth = 1; object = '{'; continue;
      }
      object += character;
      if (object.length > maximumBytes) throw new Error('Tail JSON exceeds the observation size limit');
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === '{') depth++;
      else if (character === '}' && --depth === 0) {
        if (Buffer.byteLength(object) > maximumBytes) throw new Error('Tail JSON exceeds the observation size limit');
        let value;
        try { value = JSON.parse(object); } catch { throw new Error('Tail output contains invalid JSON'); }
        object = ''; onObject(value);
      }
    }
  };
  return {push: bytes => consume(decoder.write(bytes)), finish: () => {
    consume(decoder.end());
    if (depth) throw new Error('Tail output ended with incomplete JSON');
  }};
}

export function observeScheduledChild(child, options, {onStdout = () => {}, onStderr = () => {}, now = Date.now, signal} = {}) {
  validateOptions(options);
  return new Promise((resolveResult, reject) => {
    let stopping = false, finished = false, report, failure, stopTimer, killTimer;
    const cleanup = () => {
      clearTimeout(deadline); clearTimeout(stopTimer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
    };
    const complete = () => {
      if (finished) return;
      finished = true; cleanup();
      if (failure) reject(failure);
      else if (report) resolveResult(report);
      else reject(new Error('Tail subscription ended before a qualifying scheduled invocation'));
    };
    const stop = error => {
      if (finished || stopping) return;
      failure = error; stopping = true;
      clearTimeout(deadline);
      stopTimer = setTimeout(() => {
        child.kill('SIGKILL');
        killTimer = setTimeout(() => {
          failure = new Error('Tail child did not exit after termination'); complete();
        }, 1000);
      }, 5000);
      child.kill('SIGINT');
    };
    const stream = jsonObjectStream(event => {
      if (stopping) return;
      report = scheduledObservation(event, options, now());
      if (report) stop();
    });
    const abort = () => stop(new Error('Scheduler observation was interrupted'));
    const deadline = setTimeout(() => stop(new Error('No qualifying scheduled invocation arrived before the observation timeout')),
      options.timeoutMs ?? maximumTimeoutMs);
    child.stdout.on('data', bytes => {
      try { onStdout(bytes); if (!stopping) stream.push(bytes); }
      catch (error) { stop(error); }
    });
    child.stderr.on('data', bytes => {
      try { onStderr(bytes); } catch (error) { stop(error); }
    });
    child.once('error', () => stop(new Error('Tail subscription could not start')));
    child.once('close', () => {
      if (!stopping) {
        try { stream.finish(); } catch (error) { failure = error; }
      }
      complete();
    });
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
  });
}

export function mainnetTailArguments(versionId) {
  assert.match(versionId, versionPattern, 'Invalid Worker version');
  return [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), 'tail', apiWorkerName,
    ...wranglerOperatorArgs,
    '--format', 'json', '--search', 'scheduled_reconciliation_job', '--version-id', versionId];
}

export async function runMainnetObservation(options) {
  validateOptions(options);
  loadMainnetEnvironment();
  const directory = resolve(options.directory ?? mainnetDirectory, 'observation');
  privateDirectory(directory, root);
  const runDirectory = mkdtempSync(resolve(directory, 'cron-'));
  const stdout = openSync(resolve(runDirectory, 'tail.stdout.private.log'), 'wx', 0o600);
  const stderr = openSync(resolve(runDirectory, 'tail.stderr.private.log'), 'wx', 0o600);
  let captured = 0;
  const capture = fd => bytes => {
    captured += bytes.length;
    if (captured > 20 * 1024 * 1024) throw new Error('Tail capture exceeds the private observation size limit');
    writeSync(fd, bytes);
  };
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  try {
    const child = spawn(process.execPath, mainnetTailArguments(options.versionId), {cwd: resolve(root, 'scripts/ops'),
      env: {...operatorEnvironment(process.env, 'wrangler'), WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: resolve(runDirectory, 'wrangler')},
      stdio: ['ignore', 'pipe', 'pipe']});
    const report = await observeScheduledChild(child, options, {onStdout: capture(stdout), onStderr: capture(stderr), signal: abort.signal});
    writeFileSync(resolve(runDirectory, 'report.json'), JSON.stringify(report, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    return report;
  } catch (error) {
    const failure = {version: 1, status: 'failed', workerVersionId: options.versionId, afterMs: options.afterMs,
      observedAtMs: Date.now(), reason: error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, '[endpoint]') : 'Observation failed'};
    writeFileSync(resolve(runDirectory, 'failure.json'), JSON.stringify(failure, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    throw new Error(failure.reason);
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    closeSync(stdout); closeSync(stderr);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {values} = parseArgs({options: {'version-id': {type: 'string'}, 'after-ms': {type: 'string'}, 'timeout-ms': {type: 'string'}, directory: {type: 'string'}}});
    const report = await runMainnetObservation({versionId: values['version-id'], afterMs: Number(values['after-ms']),
      directory: values.directory,
      ...(values['timeout-ms'] === undefined ? {} : {timeoutMs: Number(values['timeout-ms'])})});
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } catch (error) { process.stderr.write((error instanceof Error ? error.message : 'Scheduler observation failed') + '\n'); process.exitCode = 1; }
}
