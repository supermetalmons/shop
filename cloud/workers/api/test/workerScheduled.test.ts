import assert from 'node:assert/strict';
import test from 'node:test';
import { DUE_OPS_EXPIRY_SQL, OPS_EXPIRY_CLEANUP_STATEMENTS } from '../../../../shared/opsExpiryCleanupSql.ts';
import { PASSKEY_TRANSFER_WORK_SQL } from '../src/passkeyTransferQueries.ts';
import { runScheduledReconciliations, type ScheduledReconcilers } from '../src/workerScheduled.ts';
import { emptyReconciliationResult } from '../src/reconciliationResult.ts';
import { createCommerceD1Harness, d1Database, type CommerceD1CallObservation } from './commerceD1Harness.ts';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { reconcileEthereum111k } from '../src/ethereumReconciliation.ts';

type CleanupTable = 'rate_limit_buckets' | 'staff_auth_sessions' | 'anonymous_auth_sessions' | 'mi_note_auth_sessions' | 'passkey_challenges' | 'ethereum_auth_sessions';
const CLEANUP_TABLES: CleanupTable[] = ['rate_limit_buckets', 'staff_auth_sessions', 'anonymous_auth_sessions', 'mi_note_auth_sessions', 'passkey_challenges', 'ethereum_auth_sessions'];

function cleanupDatabase(options: {
  probe?: () => unknown;
  onBatch?: (table: CleanupTable) => void | Promise<void>;
  deleted?: Partial<Record<CleanupTable | 'staff_auth_challenges' | 'mi_note_auth_challenges' | 'ethereum_auth_challenges', number>>;
  hasMore?: boolean;
} = {}) {
  const calls: CleanupTable[] = [];
  const transferCutoffs: number[] = [];
  let active = 0;
  let maxActive = 0;
  const db = {
    prepare(sql: string) {
      let values: unknown[] = [];
      return {
        sql,
        bind(...args: unknown[]) { values = args; return this; },
        async first() {
          if (sql === PASSKEY_TRANSFER_WORK_SQL) {
            transferCutoffs.push(Number(values[0]));
            return { due: 1 };
          }
          assert.equal(sql, DUE_OPS_EXPIRY_SQL);
          if (options.probe) return options.probe();
          return Object.fromEntries(Object.keys(OPS_EXPIRY_CLEANUP_STATEMENTS).map(key => [key, 1]));
        },
        async run() {
          assert.match(sql, /UPDATE passkey_transfer_intents SET authorization = NULL/);
          transferCutoffs.push(Number(values[0]));
          return { meta: { changes: 0 } };
        },
        async all() {
          assert.match(sql, /FROM passkey_transfer_intents/);
          transferCutoffs.push(Number(values[1]));
          return { results: [] };
        },
      };
    },
    async batch(statements: Array<{ sql: string }>) {
      const table = statements[0].sql.match(/^DELETE FROM (\w+)/)?.[1] as CleanupTable;
      assert.ok(CLEANUP_TABLES.includes(table));
      calls.push(table);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await options.onBatch?.(table);
        return statements.map(({ sql }) => {
          const deletedTable = sql.match(/^DELETE FROM (\w+)/)?.[1];
          const deleted = options.deleted?.[deletedTable as CleanupTable | 'staff_auth_challenges' | 'mi_note_auth_challenges' | 'ethereum_auth_challenges'] || 0;
          return {
            success: true,
            meta: { changes: deleted },
            results: deletedTable ? [] : [{ has_more: options.hasMore ? 1 : 0 }],
          };
        });
      } finally {
        active -= 1;
      }
    },
  } as unknown as D1Database;
  return { db, calls, transferCutoffs, maxActive: () => maxActive };
}

function commerceReconcilers(calls: string[] = []): Omit<ScheduledReconcilers, 'ops'> {
  return {
    notifications: async () => { calls.push('notifications'); return { ...emptyReconciliationResult(), attempted: 0, completed: 0 }; },
    packStatus: async () => { calls.push('packStatus'); return { ...emptyReconciliationResult(), attempted: 0, completed: 0 }; },
    stripe: async () => { calls.push('stripe'); return emptyReconciliationResult(); },
    stripeNotifications: async () => { calls.push('stripeNotifications'); return { ...emptyReconciliationResult(), attempted: 0, completed: 0 }; },
    shippedNotifications: async () => { calls.push('shippedNotifications'); return { ...emptyReconciliationResult(), attempted: 0, completed: 0 }; },
    receiptClaims: async () => { calls.push('receiptClaims'); return { ...emptyReconciliationResult(), attempted: 0, completed: 0 }; },
    receiptClaimNotifications: async () => { calls.push('receiptClaimNotifications'); return emptyReconciliationResult(); },
    preorders: async () => { calls.push('preorders'); return { ...emptyReconciliationResult(), attempted: 0, completed: 0 }; },
    ethereum: async () => { calls.push('ethereum'); return emptyReconciliationResult(); },
    dmxRedemptions: async () => emptyReconciliationResult(),
    passkeyMints: async () => emptyReconciliationResult(),
    ethereumReveal: async () => emptyReconciliationResult(),
  };
}

function assertOpsFailures(error: unknown, failures: unknown[]): boolean {
  assert.ok(error instanceof AggregateError);
  assert.equal(error.message, 'Scheduled reconciliation failed');
  assert.equal(error.errors.length, 1);
  const opsError: unknown = error.errors[0];
  assert.ok(opsError instanceof AggregateError);
  assert.equal(opsError.message, 'Scheduled OPS cleanup failed');
  assert.deepEqual(opsError.errors, failures);
  return true;
}

test('Ethereum maintenance skips its chain work while every other scheduled job runs', async context => {
  context.mock.method(console, 'log', () => {});
  const commerce = createCommerceD1Harness();
  const ops = new DatabaseSync(':memory:');
  context.after(() => { commerce.database.close(); ops.close(); });
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0008_ethereum_profiles.sql', 'utf8'));
  const calls: string[] = [];
  await runScheduledReconciliations({
    COMMERCE_DB: commerce.db, OPS_DB: d1Database(ops),
    ETHEREUM_111K_CHAIN_ID: '31337',
    ETHEREUM_111K_CONTRACT_ADDRESS: '0x1111111111111111111111111111111111111111',
    ETHEREUM_111K_RPC_URL: 'http://127.0.0.1:8545',
  } as Env, AbortSignal.timeout(10_000), {
    ...commerceReconcilers(calls),
    ethereum: (env, signal, options) => reconcileEthereum111k(env, signal, {
      ...options, fetch: async () => assert.fail('Paused Ethereum cron must not access the chain'),
    }),
    ops: async () => { calls.push('ops'); return emptyReconciliationResult(); },
  });
  assert.deepEqual(calls.sort(), [
    'notifications', 'ops', 'packStatus', 'preorders', 'receiptClaimNotifications', 'receiptClaims',
    'shippedNotifications', 'stripe', 'stripeNotifications',
  ]);
  assert.equal(commerce.database.prepare('SELECT COUNT(*) AS n FROM ethereum_reconciliation_cursor').get()!.n, 0);
});

test('scheduled jobs report their own result counts and preserve immediate invocation order', async (context) => {
  const logs: Array<Record<string, unknown>> = [];
  context.mock.method(console, 'log', (entry: Record<string, unknown>) => { logs.push(entry); });
  const calls: string[] = [];
  const reconciliation = runScheduledReconciliations({} as Env, new AbortController().signal, {
    stripe: async () => { calls.push('stripe'); return { ...emptyReconciliationResult(), attempted: 3, completed: 2, failed: 1 }; },
    stripeNotifications: async () => { calls.push('stripeNotifications'); return { ...emptyReconciliationResult(), attempted: 3, completed: 3 }; },
    shippedNotifications: async () => { calls.push('shippedNotifications'); return { ...emptyReconciliationResult(), attempted: 4, completed: 4 }; },
    packStatus: async () => { calls.push('packStatus'); return { ...emptyReconciliationResult(), attempted: 5, completed: 5 }; },
    notifications: async () => { calls.push('notifications'); return {
      ...emptyReconciliationResult(), attempted: 6, completed: 6,
      inspected: 6, pages: 1, stopReason: 'time-limit', hasMore: true, oldestDueAgeMs: 12_000,
    }; },
    receiptClaims: async () => { calls.push('receiptClaims'); return { ...emptyReconciliationResult(), attempted: 7, completed: 7 }; },
    receiptClaimNotifications: async () => { calls.push('receiptClaimNotifications'); return emptyReconciliationResult(); },
    preorders: async () => { calls.push('preorders'); return { ...emptyReconciliationResult(), attempted: 0, completed: 0 }; },
    ethereum: async () => { calls.push('ethereum'); return emptyReconciliationResult(); },
    ops: async () => { calls.push('ops'); return emptyReconciliationResult(); },
    dmxRedemptions: async () => { calls.push('dmxRedemptions'); return emptyReconciliationResult(); },
    passkeyMints: async () => { calls.push('passkeyMints'); return emptyReconciliationResult(); },
    ethereumReveal: async () => { calls.push('ethereumReveal'); return emptyReconciliationResult(); },
  });
  assert.deepEqual(calls, [
    'stripe', 'stripeNotifications', 'shippedNotifications', 'packStatus',
    'notifications', 'receiptClaims', 'receiptClaimNotifications', 'preorders', 'ethereum', 'dmxRedemptions', 'passkeyMints', 'ops', 'ethereumReveal',
  ]);
  await reconciliation;
  assert.equal(logs.length, 13);
  for (const entry of logs) {
    assert.equal(entry.event, 'scheduled_reconciliation_job');
    assert.equal(entry.outcome, 'succeeded');
    assert.equal(typeof entry.durationMs, 'number');
    assert.ok(Number.isFinite(entry.durationMs));
    assert.ok((entry.durationMs as number) >= 0);
  }
  assert.deepEqual(Object.fromEntries(logs.map(({ job, durationMs: _durationMs, ...entry }) => [job, entry])), {
    stripe: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 3, completed: 2, deferred: 0, skipped: 0, failed: 1 },
    stripeNotifications: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 3, completed: 3, deferred: 0, skipped: 0, failed: 0 },
    shippedNotifications: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 4, completed: 4, deferred: 0, skipped: 0, failed: 0 },
    packStatus: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 5, completed: 5, deferred: 0, skipped: 0, failed: 0 },
    notifications: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 6, completed: 6, deferred: 0, skipped: 0, failed: 0,
      inspected: 6, pages: 1, stopReason: 'time-limit', hasMore: true, oldestDueAgeMs: 12_000 },
    receiptClaims: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 7, completed: 7, deferred: 0, skipped: 0, failed: 0 },
    receiptClaimNotifications: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
    preorders: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
    ethereum: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
    passkeyMints: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
    dmxRedemptions: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
    ethereumReveal: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
    ops: { event: 'scheduled_reconciliation_job', outcome: 'succeeded', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
  });
});

test('failed scheduled jobs report only error names and preserve original failures', async (context) => {
  const errors: Array<Record<string, unknown>> = [];
  context.mock.method(console, 'log', () => {});
  context.mock.method(console, 'error', (entry: Record<string, unknown>) => { errors.push(entry); });
  const stripeFailure = new TypeError('private provider details');
  const opsFailure = { secret: 'private cleanup details' };
  await assert.rejects(runScheduledReconciliations({} as Env, new AbortController().signal, {
    ...commerceReconcilers(),
    stripe: async () => { throw stripeFailure; },
    ops: async () => { throw opsFailure; },
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], stripeFailure);
    assert.equal(error.errors[1], opsFailure);
    return true;
  });
  assert.deepEqual(errors.map(({ durationMs: _durationMs, ...entry }) => entry), [
    { event: 'scheduled_reconciliation_job', job: 'stripe', outcome: 'failed', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0, errorName: 'TypeError' },
    { event: 'scheduled_reconciliation_job', job: 'ops', outcome: 'failed', attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0, errorName: 'UnknownError' },
  ]);
});

test('scheduled job logging cannot change successful results or replace failures', async (context) => {
  const loggerFailure = new Error('logger unavailable');
  context.mock.method(console, 'log', () => { throw loggerFailure; });
  context.mock.method(console, 'error', () => { throw loggerFailure; });
  await runScheduledReconciliations({} as Env, new AbortController().signal, {
    ...commerceReconcilers(),
    ops: async () => emptyReconciliationResult(),
  });
  const jobFailure = new Error('job failed');
  await assert.rejects(runScheduledReconciliations({} as Env, new AbortController().signal, {
    ...commerceReconcilers(),
    stripe: async () => { throw jobFailure; },
    ops: async () => emptyReconciliationResult(),
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 1);
    assert.equal(error.errors[0], jobFailure);
    return true;
  });
});

test('synchronous commerce failure still skips later commerce jobs and waits for OPS', async (context) => {
  const errors: Array<Record<string, unknown>> = [];
  context.mock.method(console, 'log', () => {});
  context.mock.method(console, 'error', (entry: Record<string, unknown>) => { errors.push(entry); });
  const failure = new Error('synchronous commerce failure');
  const opsFinished = Promise.withResolvers<void>();
  const calls: string[] = [];
  let settled = false;
  const reconciliation = runScheduledReconciliations({} as Env, new AbortController().signal, {
    ...commerceReconcilers(calls),
    stripe: () => { calls.push('stripe'); throw failure; },
    ops: () => { calls.push('ops'); return opsFinished.promise.then(() => emptyReconciliationResult()); },
  }).finally(() => { settled = true; });
  const rejection = assert.rejects(reconciliation, (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 1);
    assert.equal(error.errors[0], failure);
    return true;
  });
  assert.deepEqual(calls, ['stripe', 'ops']);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  opsFinished.resolve();
  await rejection;
  assert.equal(errors.length, 1);
  assert.equal(errors[0].job, 'stripe');
  assert.equal(errors[0].outcome, 'failed');
});

test('synchronous OPS failure remains the direct rejection', async (context) => {
  const errors: Array<Record<string, unknown>> = [];
  context.mock.method(console, 'log', () => {});
  context.mock.method(console, 'error', (entry: Record<string, unknown>) => { errors.push(entry); });
  const failure = new Error('synchronous OPS failure');
  await assert.rejects(runScheduledReconciliations({} as Env, new AbortController().signal, {
    ...commerceReconcilers(),
    ops: () => { throw failure; },
  }), (error: unknown) => error === failure);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].job, 'ops');
  assert.equal(errors[0].outcome, 'failed');
});

test('OPS cleanup probes expiry once, deletes only due tables and still checks passkey transfers on idle runs', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const migrations = 'cloud/workers/api/ops-migrations';
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`${migrations}/${name}`, 'utf8'));
  }
  sqlite.exec(`INSERT INTO rate_limit_buckets VALUES ('caller', printf('%064x', 1), 2, NULL, NULL, NULL, 0, 600000, 1, 0);
    INSERT INTO staff_auth_challenges VALUES (printf('%036x', 1), '11111111111111111111111111111111', 'mons.shop', 0, 719999, NULL);`);
  const calls: CommerceD1CallObservation[] = [];
  const db = d1Database(sqlite, undefined, undefined, call => calls.push(call));
  const logs: Record<string, unknown>[] = [];
  t.mock.method(console, 'log', (entry: Record<string, unknown>) => { logs.push(entry); });
  let now = 719_999;
  t.mock.method(Date, 'now', () => now);
  const run = async () => {
    calls.length = 0;
    logs.length = 0;
    await runScheduledReconciliations({ OPS_DB: db } as Env, new AbortController().signal, commerceReconcilers());
    assert.deepEqual(calls.filter(call => call.method === 'first'), [
      { method: 'first', sql: DUE_OPS_EXPIRY_SQL }, { method: 'first', sql: PASSKEY_TRANSFER_WORK_SQL },
    ]);
    assert.equal(logs.find(entry => entry.job === 'ops')?.completed, 6);
    return calls.flatMap(call => call.method === 'batch' ? call.statements.map(statement => statement.sql) : []);
  };
  const first = await run();
  assert.equal(first.length, 2);
  assert.equal(first[0], OPS_EXPIRY_CLEANUP_STATEMENTS.staffAuthChallenges.sql);
  assert.deepEqual(logs.find(entry => entry.event === 'staff_auth_cleanup_completed'), {
    event: 'staff_auth_cleanup_completed', sessionsDeleted: 0, challengesDeleted: 1, limitReached: false, hasMore: false,
  });
  now++;
  const second = await run();
  assert.equal(second.length, 2);
  assert.equal(second[0], OPS_EXPIRY_CLEANUP_STATEMENTS.rateLimitBuckets.sql);
  assert.equal(logs.find(entry => entry.event === 'receipt_transfer_rate_limit_cleanup_completed')?.deletedCount, 1);
  assert.deepEqual(await run(), []);
  assert.equal(calls.length, 2);
});

test('passkey reconciliation includes transfers that became due during expiry cleanup', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'log', () => {});
  const harness = cleanupDatabase({
    onBatch(table) {
      if (table === 'passkey_challenges') now += 20;
    },
  });
  await runScheduledReconciliations({ OPS_DB: harness.db } as Env, new AbortController().signal, commerceReconcilers());
  assert.deepEqual(harness.transferCutoffs, [1_000_020, 1_000_020, 1_000_020, 1_000_020]);
});

test('failed or incomplete expiry probes fall back to independent cleanup batches', async t => {
  const errors: unknown[] = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', (entry: unknown) => { errors.push(entry); });
  for (const probe of [() => { throw new Error('private database details'); }, () => ({ rateLimitBuckets: 0 })]) {
    const harness = cleanupDatabase({ probe });
    await runScheduledReconciliations({ OPS_DB: harness.db } as Env, new AbortController().signal, commerceReconcilers());
    assert.deepEqual(harness.calls, CLEANUP_TABLES);
  }
  assert.deepEqual(errors, Array(2).fill({ event: 'ops_expiry_probe_failed', error: { name: 'Error' } }));
});

test('OPS cleanup does not start deletes if cancelled during the expiry probe', async () => {
  const controller = new AbortController();
  const reason = new Error('deadline');
  const harness = cleanupDatabase({ probe() { controller.abort(reason); return null; } });
  await assert.rejects(runScheduledReconciliations({ OPS_DB: harness.db } as Env, controller.signal, commerceReconcilers()),
    error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === reason);
  assert.deepEqual(harness.calls, []);
});

test('OPS cleanup continues sequentially after failures and aggregates all errors', async () => {
  const rateLimitFailure = new Error('rate-limit cleanup failed');
  const staffFailure = new Error('staff cleanup failed');
  const harness = cleanupDatabase({
    onBatch: (table) => {
      if (table === 'rate_limit_buckets') throw rateLimitFailure;
      if (table === 'staff_auth_sessions') throw staffFailure;
    },
  });
  await assert.rejects(
    runScheduledReconciliations({ OPS_DB: harness.db } as Env, new AbortController().signal, commerceReconcilers()),
    (error) => assertOpsFailures(error, [rateLimitFailure, staffFailure]),
  );
  assert.deepEqual(harness.calls, CLEANUP_TABLES);
  assert.equal(harness.maxActive(), 1);
});

test('OPS cleanup awaits the active batch after cancellation and retains prior failures', async () => {
  const controller = new AbortController();
  const rateLimitFailure = new Error('rate-limit cleanup failed');
  const abortReason = new Error('scheduled deadline exceeded');
  const staffStarted = Promise.withResolvers<void>();
  const staffFinished = Promise.withResolvers<void>();
  const harness = cleanupDatabase({
    onBatch: async (table) => {
      if (table === 'rate_limit_buckets') throw rateLimitFailure;
      if (table === 'staff_auth_sessions') {
        staffStarted.resolve();
        await staffFinished.promise;
      }
    },
  });
  let settled = false;
  const reconciliation = runScheduledReconciliations(
    { OPS_DB: harness.db } as Env,
    controller.signal,
    commerceReconcilers(),
  ).finally(() => { settled = true; });
  const rejection = assert.rejects(reconciliation, (error) => assertOpsFailures(error, [rateLimitFailure, abortReason]));
  await staffStarted.promise;
  controller.abort(abortReason);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.deepEqual(harness.calls, ['rate_limit_buckets', 'staff_auth_sessions']);
  staffFinished.resolve();
  await rejection;
  assert.deepEqual(harness.calls, ['rate_limit_buckets', 'staff_auth_sessions']);
  assert.equal(harness.maxActive(), 1);
});

test('OPS cleanup records a batch rejection matching the abort reason only once', async () => {
  const controller = new AbortController();
  const abortReason = new Error('scheduled deadline exceeded');
  const harness = cleanupDatabase({
    onBatch: () => {
      controller.abort(abortReason);
      throw abortReason;
    },
  });
  await assert.rejects(
    runScheduledReconciliations({ OPS_DB: harness.db } as Env, controller.signal, commerceReconcilers()),
    (error) => assertOpsFailures(error, [abortReason]),
  );
  assert.deepEqual(harness.calls, ['rate_limit_buckets']);
});

test('OPS cleanup does not start a batch when already cancelled', async () => {
  const controller = new AbortController();
  const abortReason = new Error('already cancelled');
  controller.abort(abortReason);
  const harness = cleanupDatabase();
  await assert.rejects(
    runScheduledReconciliations({ OPS_DB: harness.db } as Env, controller.signal, commerceReconcilers()),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [abortReason]);
      return true;
    },
  );
  assert.deepEqual(harness.calls, []);
});

test('OPS cleanup runs while commerce authority is pending', async () => {
  const authority = Promise.withResolvers<{ authority_state: string; revision: number; documents_revision: number }>();
  const opsFinished = Promise.withResolvers<void>();
  const commerceCalls: string[] = [];
  let settled = false;
  const reconciliation = runScheduledReconciliations({
    COMMERCE_DB: { prepare: () => ({ bind() { return this; }, first: () => authority.promise }) },
  } as unknown as Env, new AbortController().signal, {
    ...commerceReconcilers(commerceCalls),
    ops: async () => { opsFinished.resolve(); return emptyReconciliationResult(); },
  }).finally(() => { settled = true; });
  await opsFinished.promise;
  assert.equal(settled, false);
  assert.deepEqual(commerceCalls, []);
  authority.resolve({ authority_state: 'd1', revision: 1, documents_revision: 0 });
  await reconciliation;
  assert.equal(commerceCalls.length, 9);
});

test('commerce authority failure waits for independent OPS cleanup and retains both failures', async (context) => {
  const logs: Array<Record<string, unknown>> = [];
  context.mock.method(console, 'log', (entry: Record<string, unknown>) => { logs.push(entry); });
  context.mock.method(console, 'error', (entry: Record<string, unknown>) => { logs.push(entry); });
  const opsStarted = Promise.withResolvers<void>();
  const opsFinished = Promise.withResolvers<void>();
  const opsFailure = new Error('ops cleanup failed');
  const commerceCalls: string[] = [];
  let settled = false;
  const reconciliation = runScheduledReconciliations({
    COMMERCE_DB: { prepare: () => ({ bind() { return this; }, first: async () => { throw new Error('commerce offline'); } }) },
  } as unknown as Env, new AbortController().signal, {
    ...commerceReconcilers(commerceCalls),
    ops: async () => {
      opsStarted.resolve();
      await opsFinished.promise;
      throw opsFailure;
    },
  }).finally(() => { settled = true; });
  const rejection = assert.rejects(reconciliation, (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'Scheduled reconciliation failed');
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0].code, 'unavailable');
    assert.equal(error.errors[1], opsFailure);
    return true;
  });
  await opsStarted.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.deepEqual(commerceCalls, []);
  opsFinished.resolve();
  await rejection;
  assert.equal(logs.length, 2);
  assert.equal(logs.find(entry => entry.job === 'ops')?.outcome, 'failed');
  assert.equal(logs.find(entry => entry.job === 'ethereumReveal')?.outcome, 'succeeded');
});

test('commerce reconciliation and OPS failures retain their existing aggregate shape', async () => {
  const stripeFailure = new Error('stripe reconciliation failed');
  const notificationFailure = new Error('notification reconciliation failed');
  const rateLimitFailure = new Error('rate-limit cleanup failed');
  const harness = cleanupDatabase({
    onBatch: (table) => { if (table === 'rate_limit_buckets') throw rateLimitFailure; },
  });
  await assert.rejects(runScheduledReconciliations({ OPS_DB: harness.db } as Env,
    new AbortController().signal, {
      ...commerceReconcilers(),
      stripe: async () => { throw stripeFailure; },
      notifications: async () => { throw notificationFailure; },
    }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 3);
    assert.deepEqual(error.errors.slice(0, 2), [stripeFailure, notificationFailure]);
    assert.ok(error.errors[2] instanceof AggregateError);
    assert.equal(error.errors[2].message, 'Scheduled OPS cleanup failed');
    assert.deepEqual(error.errors[2].errors, [rateLimitFailure]);
    return true;
  });
  assert.deepEqual(harness.calls, CLEANUP_TABLES);
});

test('OPS cleanup preserves completion and backlog logs while commerce is paused', async (context) => {
  const logs: Array<Record<string, unknown>> = [];
  const errors: unknown[] = [];
  context.mock.method(console, 'log', (entry: Record<string, unknown>) => { logs.push(entry); });
  context.mock.method(console, 'error', (entry: unknown) => { errors.push(entry); });
  const rateLimitCount = OPS_EXPIRY_CLEANUP_STATEMENTS.rateLimitBuckets.limit;
  const staffCount = OPS_EXPIRY_CLEANUP_STATEMENTS.staffAuthSessions.limit;
  const anonymousCount = OPS_EXPIRY_CLEANUP_STATEMENTS.anonymousAuthSessions.limit;
  const miNoteCount = OPS_EXPIRY_CLEANUP_STATEMENTS.miNoteAuthChallenges.limit;
  const ethereumCount = OPS_EXPIRY_CLEANUP_STATEMENTS.ethereumAuthSessions.limit;
  const harness = cleanupDatabase({
    deleted: {
      rate_limit_buckets: rateLimitCount,
      staff_auth_sessions: staffCount,
      staff_auth_challenges: 2,
      anonymous_auth_sessions: anonymousCount,
      mi_note_auth_sessions: 1,
      mi_note_auth_challenges: miNoteCount,
      ethereum_auth_sessions: ethereumCount,
      ethereum_auth_challenges: 2,
    },
    hasMore: true,
  });
  const commerceCalls: string[] = [];
  await runScheduledReconciliations({
    OPS_DB: harness.db,
    COMMERCE_DB: {
      prepare: () => ({
        bind() { return this; },
        first: async () => ({ authority_state: 'paused', revision: 1, documents_revision: 0 }),
      }),
    },
  } as unknown as Env, new AbortController().signal, commerceReconcilers(commerceCalls));
  assert.deepEqual(commerceCalls, []);
  assert.deepEqual(harness.calls, CLEANUP_TABLES);
  assert.equal(harness.maxActive(), 1);
  const staffCounts = { sessionsDeleted: staffCount, challengesDeleted: 2, limitReached: true, hasMore: true };
  const anonymousCounts = { deletedCount: anonymousCount, limitReached: true, hasMore: true };
  const miNoteCounts = { sessionsDeleted: 1, challengesDeleted: miNoteCount, limitReached: true, hasMore: true };
  const ethereumCounts = { sessionsDeleted: ethereumCount, challengesDeleted: 2, limitReached: true, hasMore: true };
  const jobLogs = logs.filter((entry) => entry.event === 'scheduled_reconciliation_job');
  assert.equal(jobLogs.length, 2);
  const opsJob = jobLogs.find(entry => entry.job === 'ops')!;
  assert.equal(opsJob.outcome, 'succeeded');
  assert.equal(jobLogs.find(entry => entry.job === 'ethereumReveal')?.outcome, 'succeeded');
  assert.deepEqual(Object.fromEntries(['attempted', 'completed', 'deferred', 'skipped', 'failed']
    .map((field) => [field, opsJob[field]])), {
    attempted: 6, completed: 1, deferred: 5, skipped: 0, failed: 0,
  });
  assert.deepEqual(logs.filter((entry) => entry.event !== 'scheduled_reconciliation_job'), [
    { event: 'receipt_transfer_rate_limit_cleanup_completed', deletedCount: rateLimitCount, limitReached: true, hasMore: true },
    { event: 'staff_auth_cleanup_completed', ...staffCounts },
    { event: 'anonymous_auth_cleanup_completed', ...anonymousCounts },
    { event: 'mi_note_auth_cleanup_completed', ...miNoteCounts },
    { event: 'ethereum_auth_cleanup_completed', ...ethereumCounts },
  ]);
  assert.deepEqual(errors, [
    { event: 'receipt_transfer_rate_limit_cleanup_backlog', deletedCount: rateLimitCount },
    { event: 'staff_auth_cleanup_backlog', ...staffCounts },
    { event: 'anonymous_auth_cleanup_backlog', ...anonymousCounts },
    { event: 'mi_note_auth_cleanup_backlog', ...miNoteCounts },
    { event: 'ethereum_auth_cleanup_backlog', ...ethereumCounts },
  ]);
});

test('failed scheduled jobs retain reported partial counters without wrapping their rejection', async (context) => {
  const logs: Array<Record<string, unknown>> = [];
  context.mock.method(console, 'log', () => {});
  context.mock.method(console, 'error', (entry: Record<string, unknown>) => { logs.push(entry); });
  const failure = new AggregateError([new Error('private provider details')], 'original aggregate');
  await assert.rejects(runScheduledReconciliations({} as Env, new AbortController().signal, {
    ...commerceReconcilers(),
    stripe: async (_env, _signal, options) => {
      options?.onResult?.({ attempted: 3, completed: 1, deferred: 1, skipped: 0, failed: 1 });
      throw failure;
    },
    ops: async () => emptyReconciliationResult(),
  }), (error: unknown) => error instanceof AggregateError && error.errors[0] === failure);
  assert.deepEqual(logs.map(({ durationMs: _durationMs, ...entry }) => entry), [{
    event: 'scheduled_reconciliation_job', job: 'stripe', outcome: 'failed',
    attempted: 3, completed: 1, deferred: 1, skipped: 0, failed: 1, errorName: 'AggregateError',
  }]);
});

test('OPS completion and backlog logger failures cannot interrupt cleanup or replace its errors', async (context) => {
  context.mock.method(console, 'log', () => { throw new Error('logger unavailable'); });
  context.mock.method(console, 'error', () => { throw new Error('logger unavailable'); });
  const failure = { privateDetail: 'original cleanup rejection' };
  const harness = cleanupDatabase({
    deleted: { rate_limit_buckets: OPS_EXPIRY_CLEANUP_STATEMENTS.rateLimitBuckets.limit, anonymous_auth_sessions: 1 },
    hasMore: true,
    onBatch: (table) => { if (table === 'staff_auth_sessions') throw failure; },
  });
  await assert.rejects(runScheduledReconciliations({ OPS_DB: harness.db } as Env,
    new AbortController().signal, commerceReconcilers()), (error) => assertOpsFailures(error, [failure]));
  assert.deepEqual(harness.calls, CLEANUP_TABLES);
  assert.equal(harness.maxActive(), 1);
});
