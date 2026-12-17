import assert from 'node:assert/strict';
import test from 'node:test';
import { drainReconciliationCandidates } from '../src/reconciliationPass.ts';

function singlePage(load: () => Promise<readonly number[]>) {
  return {
    loadPage: async () => ({ candidates: await load(), hasMore: false }),
    candidateKey: String,
    probeBacklog: async () => ({ hasMore: false, oldestDueAgeMs: null }),
    monotonicNowMs: () => 0,
  };
}

test('an aborted pass never queries and preserves the original cancellation', async () => {
  const cancellation = new Error('cancelled');
  const summaries: unknown[] = [];
  await assert.rejects(drainReconciliationCandidates({
    signal: AbortSignal.abort(cancellation),
    paging: singlePage(async () => assert.fail('cancelled pass must not query')),
    processCandidate: async () => assert.fail('cancelled pass must not publish'),
    failureMessage: 'reconciliation failed',
    onResult: (result) => { summaries.push(result); },
  }), (error: unknown) => error === cancellation);
  assert.deepEqual(summaries, [{
    attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0,
    inspected: 0, pages: 0, stopReason: 'cancelled', hasMore: null, oldestDueAgeMs: null,
  }]);
});

test('candidate query failures propagate without being wrapped', async () => {
  const failure = new Error('database unavailable');
  const summaries: unknown[] = [];
  await assert.rejects(drainReconciliationCandidates({
    signal: new AbortController().signal,
    paging: singlePage(async () => { throw failure; }),
    processCandidate: async () => assert.fail('failed query must not publish'),
    failureMessage: 'reconciliation failed',
    onResult: (result) => { summaries.push(result); throw new Error('reporter unavailable'); },
  }), (error: unknown) => error === failure);
  assert.deepEqual(summaries, [{
    attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0,
    inspected: 0, pages: 1, stopReason: 'failed', hasMore: false, oldestDueAgeMs: null,
  }]);
});

test('an empty first page reports no backlog without a second read', async () => {
  for (const page of [[], { candidates: [], hasMore: false }]) {
    const reads: string[] = [];
    const result = await drainReconciliationCandidates<number>({
      signal: new AbortController().signal,
      failureMessage: 'reconciliation failed',
      paging: {
        loadPage: async () => { reads.push('page'); return page; },
        candidateKey: String,
        probeBacklog: async () => { reads.push('probe'); return { hasMore: true, oldestDueAgeMs: 100 }; },
      },
      processCandidate: async () => assert.fail('no work'),
    });
    assert.deepEqual(reads, ['page']);
    assert.deepEqual(result, {
      attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0,
      inspected: 0, pages: 1, stopReason: 'drained', hasMore: false, oldestDueAgeMs: null,
    });
  }
});

test('an empty last page still probes for deferred work behind the cursor', async () => {
  const result = await drainReconciliationCandidates<number>({
    signal: new AbortController().signal,
    failureMessage: 'reconciliation failed',
    paging: {
      loadPage: async (startAfter, limit) => startAfter === undefined ? Array.from({ length: limit }, (_, i) => i) : [],
      candidateKey: String,
      probeBacklog: async () => ({ hasMore: true, oldestDueAgeMs: 100 }),
    },
    processCandidate: async () => 'deferred',
  });
  assert.equal(result.pages, 2);
  assert.equal(result.hasMore, true);
  assert.equal(result.oldestDueAgeMs, 100);
});

test('a bounded pass counts candidate outcomes and preserves the stop boundary', async () => {
  const visited: number[] = [];
  assert.deepEqual(await drainReconciliationCandidates({
    signal: new AbortController().signal,
    paging: singlePage(async () => [2, 0, 3, -1, 4]),
    processCandidate: async (candidate) => {
      visited.push(candidate);
      return candidate < 0 ? 'stop' : candidate === 0 ? 'skipped' : 'completed';
    },
    failureMessage: 'reconciliation failed',
  }), {
    attempted: 3, completed: 2, deferred: 0, skipped: 1, failed: 0,
    inspected: 4, pages: 1, stopReason: 'stopped', hasMore: false, oldestDueAgeMs: null,
  });
  assert.deepEqual(visited, [2, 0, 3, -1]);
});

test('a failed candidate does not block later work and cancellation retains prior failures', async () => {
  const controller = new AbortController();
  const failure = new Error('queue unavailable');
  const cancellation = new Error('cancelled');
  const visited: number[] = [];
  const failures: Array<{ candidate: number; error: unknown }> = [];
  const summaries: unknown[] = [];
  await assert.rejects(drainReconciliationCandidates({
    signal: controller.signal,
    paging: singlePage(async () => [1, 2, 3]),
    processCandidate: async (candidate) => {
      visited.push(candidate);
      if (candidate === 1) throw failure;
      controller.abort(cancellation);
      return 'completed';
    },
    onFailure: (candidate, error) => { failures.push({ candidate, error }); },
    onResult: (result) => { summaries.push(result); },
    failureMessage: 'reconciliation failed',
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'reconciliation failed');
    assert.deepEqual(error.errors, [failure, cancellation]);
    return true;
  });
  assert.deepEqual(visited, [1, 2]);
  assert.deepEqual(failures, [{ candidate: 1, error: failure }]);
  assert.deepEqual(summaries, [{
    attempted: 2, completed: 1, deferred: 0, skipped: 0, failed: 1,
    inspected: 2, pages: 1, stopReason: 'cancelled', hasMore: null, oldestDueAgeMs: null,
  }]);
});

test('cancellation during the final successful publication does not discard its result', async () => {
  const controller = new AbortController();
  assert.deepEqual(await drainReconciliationCandidates({
    signal: controller.signal,
    paging: singlePage(async () => [1]),
    processCandidate: async () => {
      controller.abort(new Error('cancelled after enqueue'));
      return 'completed';
    },
    failureMessage: 'reconciliation failed',
    onResult: () => { throw new Error('reporter unavailable'); },
  }), {
    attempted: 1, completed: 1, deferred: 0, skipped: 0, failed: 0,
    inspected: 1, pages: 1, stopReason: 'drained', hasMore: null, oldestDueAgeMs: null,
  });
});

test('failure logging cannot stop the next candidate or replace its original error', async () => {
  const failure = { privateDetail: 'original rejection' };
  const visited: number[] = [];
  const summaries: unknown[] = [];
  await assert.rejects(drainReconciliationCandidates({
    signal: new AbortController().signal,
    paging: singlePage(async () => [1, 2]),
    processCandidate: async (candidate) => {
      visited.push(candidate);
      if (candidate === 1) throw failure;
      return 'deferred';
    },
    onFailure: () => { throw new Error('logger unavailable'); },
    onResult: (result) => { summaries.push(result); },
    failureMessage: 'reconciliation failed',
  }), (error: unknown) => error instanceof AggregateError && error.errors[0] === failure);
  assert.deepEqual(visited, [1, 2]);
  assert.deepEqual(summaries, [{
    attempted: 2, completed: 0, deferred: 1, skipped: 0, failed: 1,
    inspected: 2, pages: 1, stopReason: 'failed', hasMore: false, oldestDueAgeMs: null,
  }]);
});

test('throw cancellation mode preserves the original reason and earlier outcome counts', async () => {
  const controller = new AbortController();
  const failure = new Error('processing failed');
  const cancellation = new Error('cancelled');
  const visited: number[] = [];
  const summaries: unknown[] = [];
  await assert.rejects(drainReconciliationCandidates({
    signal: controller.signal,
    cancellationMode: 'throw',
    paging: singlePage(async () => [1, 2, 3]),
    processCandidate: async (candidate) => {
      visited.push(candidate);
      if (candidate === 1) throw failure;
      controller.abort(cancellation);
      return 'deferred';
    },
    failureMessage: 'reconciliation failed',
    onResult: (result) => { summaries.push(result); },
  }), (error: unknown) => error === cancellation);
  assert.deepEqual(visited, [1, 2]);
  assert.deepEqual(summaries, [{
    attempted: 2, completed: 0, deferred: 1, skipped: 0, failed: 1,
    inspected: 2, pages: 1, stopReason: 'cancelled', hasMore: null, oldestDueAgeMs: null,
  }]);
});

test('disabled pre-load cancellation still loads candidates and checks before processing', async () => {
  const cancellation = new Error('cancelled');
  for (const candidates of [[], [1]]) {
    let loaded = false;
    const summaries: unknown[] = [];
    const pass = drainReconciliationCandidates({
      signal: AbortSignal.abort(cancellation),
      checkAbortedBeforeLoad: false,
      cancellationMode: 'throw',
      paging: singlePage(async () => { loaded = true; return candidates; }),
      processCandidate: async () => assert.fail('cancelled pass must not process candidates'),
      failureMessage: 'reconciliation failed',
      onResult: (result) => { summaries.push(result); },
    });
    if (candidates.length) await assert.rejects(pass, (error: unknown) => error === cancellation);
    else assert.deepEqual(await pass, {
      attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0,
      inspected: 0, pages: 1, stopReason: 'drained', hasMore: null, oldestDueAgeMs: null,
    });
    assert.equal(loaded, true);
    assert.deepEqual(summaries, [{
      attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0,
      inspected: 0, pages: 1, stopReason: candidates.length ? 'cancelled' : 'drained', hasMore: null, oldestDueAgeMs: null,
    }]);
  }
});

test('failed outcomes resolve but thrown failures reject after later candidates finish', async () => {
  for (const cancellationMode of ['aggregate', 'throw'] as const) {
    const observedFailures: unknown[] = [];
    assert.deepEqual(await drainReconciliationCandidates({
      signal: new AbortController().signal,
      cancellationMode,
      paging: singlePage(async () => [1, 2]),
      processCandidate: async (candidate) => candidate === 1 ? 'failed' : 'completed',
      onFailure: (_candidate, error) => { observedFailures.push(error); },
      failureMessage: 'reconciliation failed',
    }), {
      attempted: 2, completed: 1, deferred: 0, skipped: 0, failed: 1,
      inspected: 2, pages: 1, stopReason: 'drained', hasMore: false, oldestDueAgeMs: null,
    });
    assert.deepEqual(observedFailures, []);

    const failure = new Error('processing failed');
    const visited: number[] = [];
    const summaries: unknown[] = [];
    await assert.rejects(drainReconciliationCandidates({
      signal: new AbortController().signal,
      cancellationMode,
      paging: singlePage(async () => [1, 2]),
      processCandidate: async (candidate) => {
        visited.push(candidate);
        if (candidate === 1) throw failure;
        return 'completed';
      },
      failureMessage: 'reconciliation failed',
      onResult: (result) => { summaries.push(result); },
    }), (error: unknown) => error instanceof AggregateError && error.message === 'reconciliation failed' &&
      error.errors.length === 1 && error.errors[0] === failure);
    assert.deepEqual(visited, [1, 2]);
    assert.deepEqual(summaries, [{
      attempted: 2, completed: 1, deferred: 0, skipped: 0, failed: 1,
      inspected: 2, pages: 1, stopReason: 'failed', hasMore: false, oldestDueAgeMs: null,
    }]);
  }
});

test('final-candidate cancellation never replaces a completed outcome or thrown failure', async () => {
  for (const cancellationMode of ['aggregate', 'throw'] as const) {
    for (const fails of [false, true]) {
      const controller = new AbortController();
      const failure = new Error('final processing failed');
      const pass = drainReconciliationCandidates({
        signal: controller.signal,
        cancellationMode,
        paging: singlePage(async () => [1]),
        processCandidate: async () => {
          controller.abort(new Error('cancelled'));
          if (fails) throw failure;
          return 'completed';
        },
        failureMessage: 'reconciliation failed',
      });
      if (fails) {
        await assert.rejects(pass, (error: unknown) => error instanceof AggregateError &&
          error.errors.length === 1 && error.errors[0] === failure);
      } else {
        assert.deepEqual(await pass, {
          attempted: 1, completed: 1, deferred: 0, skipped: 0, failed: 0,
          inspected: 1, pages: 1, stopReason: 'drained', hasMore: null, oldestDueAgeMs: null,
        });
      }
    }
  }
});

test('paged reconciliation stops after thirty-two inspections and reports remaining due work', async () => {
  const remaining = new Set(Array.from({ length: 40 }, (_, index) => index));
  const pages: Array<{ startAfter: number | undefined; limit: number }> = [];
  const result = await drainReconciliationCandidates<number>({
    signal: new AbortController().signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      monotonicNowMs: () => 0,
      loadPage: async (startAfter, limit) => {
        pages.push({ startAfter, limit });
        return [...remaining].filter((value) => startAfter === undefined || value > startAfter).slice(0, limit);
      },
      candidateKey: String,
      probeBacklog: async () => ({ hasMore: remaining.size > 0, oldestDueAgeMs: remaining.size ? 500 : null }),
    },
    processCandidate: async (candidate) => { remaining.delete(candidate); return 'completed'; },
  });
  assert.deepEqual(pages, [undefined, 7, 15, 23].map((startAfter) => ({ startAfter, limit: 8 })));
  assert.deepEqual(result, {
    attempted: 32, completed: 32, deferred: 0, skipped: 0, failed: 0,
    inspected: 32, pages: 4, stopReason: 'item-limit', hasMore: true, oldestDueAgeMs: 500,
  });
  assert.deepEqual([...remaining], [32, 33, 34, 35, 36, 37, 38, 39]);
});

test('explicit pages preserve a twenty-item cap without adding a soft time limit', async () => {
  let elapsedMs = 0;
  const remaining = new Set(Array.from({ length: 21 }, (_, index) => index));
  const limits: number[] = [];
  const result = await drainReconciliationCandidates<number>({
    signal: new AbortController().signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      inspectionLimit: 20,
      budgetMs: null,
      monotonicNowMs: () => elapsedMs,
      loadPage: async (startAfter, limit) => {
        limits.push(limit);
        const due = [...remaining].filter((value) => startAfter === undefined || value > startAfter);
        return { candidates: due.slice(0, limit), hasMore: due.length > limit };
      },
      candidateKey: String,
      probeBacklog: async () => ({ hasMore: remaining.size > 0, oldestDueAgeMs: 100 }),
    },
    processCandidate: async (candidate) => {
      elapsedMs += 2000;
      remaining.delete(candidate);
      return 'completed';
    },
  });
  assert.deepEqual(limits, [8, 8, 4]);
  assert.deepEqual([...remaining], [20]);
  assert.deepEqual(result, {
    attempted: 20, completed: 20, deferred: 0, skipped: 0, failed: 0,
    inspected: 20, pages: 3, stopReason: 'item-limit', hasMore: true, oldestDueAgeMs: 100,
  });
});

test('explicit final pages and the item cap preserve final-candidate cancellation outcomes', async () => {
  for (const count of [8, 16, 20, 21]) {
    for (const fails of [false, true]) {
      const controller = new AbortController();
      const failure = new Error('final processing failed');
      const visited: number[] = [];
      const all = Array.from({ length: count }, (_, index) => index);
      const pass = drainReconciliationCandidates<number>({
        signal: controller.signal,
        cancellationMode: 'throw',
        failureMessage: 'paged reconciliation failed',
        paging: {
          inspectionLimit: 20,
          budgetMs: null,
          loadPage: async (startAfter, limit) => {
            const due = all.filter((value) => startAfter === undefined || value > startAfter);
            return { candidates: due.slice(0, limit), hasMore: due.length > limit };
          },
          candidateKey: String,
          probeBacklog: async () => assert.fail('cancelled pass must not probe'),
        },
        processCandidate: async (candidate) => {
          visited.push(candidate);
          if (candidate === Math.min(count, 20) - 1) {
            controller.abort(new Error('cancelled after final candidate'));
            if (fails) throw failure;
          }
          return 'completed';
        },
      });
      if (fails) {
        await assert.rejects(pass, (error: unknown) => error instanceof AggregateError &&
          error.errors.length === 1 && error.errors[0] === failure);
      } else {
        const result = await pass;
        assert.equal(result.completed, Math.min(count, 20));
        assert.equal(result.stopReason, count > 20 ? 'item-limit' : 'drained');
      }
      assert.deepEqual(visited, all.slice(0, 20));
    }
  }
});

test('paged pre-load cancellation opt-out awaits discovery and accepts an empty page', async () => {
  const cancellation = new Error('cancelled');
  for (const candidates of [[], [1]]) {
    let loaded = false;
    const pass = drainReconciliationCandidates<number>({
      signal: AbortSignal.abort(cancellation),
      checkAbortedBeforeLoad: false,
      cancellationMode: 'throw',
      failureMessage: 'paged reconciliation failed',
      paging: {
        inspectionLimit: 20,
        budgetMs: null,
        loadPage: async () => {
          await Promise.resolve();
          loaded = true;
          return { candidates, hasMore: false };
        },
        candidateKey: String,
        probeBacklog: async () => assert.fail('cancelled pass must not probe'),
      },
      processCandidate: async () => assert.fail('cancelled pass must not process'),
    });
    if (candidates.length) await assert.rejects(pass, (error: unknown) => error === cancellation);
    else assert.equal((await pass).attempted, 0);
    assert.equal(loaded, true);
  }
});

test('paging passes stuck candidates and probes behind its cursor without hiding failures', async () => {
  const remaining = new Set(Array.from({ length: 10 }, (_, index) => index));
  const visited: number[] = [];
  const summaries: unknown[] = [];
  const failure = new Error('first row failed');
  await assert.rejects(drainReconciliationCandidates<number>({
    signal: new AbortController().signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      monotonicNowMs: () => 0,
      loadPage: async (startAfter, limit) => [...remaining]
        .filter((value) => startAfter === undefined || value > startAfter).slice(0, limit),
      candidateKey: String,
      probeBacklog: async () => ({ hasMore: remaining.size > 0, oldestDueAgeMs: 700 }),
    },
    processCandidate: async (candidate) => {
      visited.push(candidate);
      if (candidate === 0) throw failure;
      if (candidate === 1) return 'skipped';
      remaining.delete(candidate);
      return 'completed';
    },
    onResult: (value) => { summaries.push(value); },
  }), (error: unknown) => error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === failure);
  assert.deepEqual(visited, Array.from({ length: 10 }, (_, index) => index));
  assert.deepEqual([...remaining], [0, 1]);
  assert.deepEqual(summaries, [{
    attempted: 10, completed: 8, deferred: 0, skipped: 1, failed: 1,
    inspected: 10, pages: 2, stopReason: 'failed', hasMore: true, oldestDueAgeMs: 700,
  }]);
});

test('rows that move forward are deduplicated and still consume the inspection cap', async () => {
  let published = 0;
  let nextPosition = 0;
  const cursors: Array<number | undefined> = [];
  const result = await drainReconciliationCandidates<{ key: string; position: number }>({
    signal: new AbortController().signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      monotonicNowMs: () => 0,
      loadPage: async (startAfter, limit) => {
        cursors.push(startAfter?.position);
        return Array.from({ length: limit }, () => ({ key: 'same-order', position: nextPosition++ }));
      },
      candidateKey: (candidate) => candidate.key,
      probeBacklog: async () => ({ hasMore: true, oldestDueAgeMs: 10 }),
    },
    processCandidate: async () => { published += 1; return 'deferred'; },
  });
  assert.equal(published, 1);
  assert.deepEqual(cursors, [undefined, 7, 15, 23]);
  assert.deepEqual(result, {
    attempted: 1, completed: 0, deferred: 1, skipped: 0, failed: 0,
    inspected: 32, pages: 4, stopReason: 'item-limit', hasMore: true, oldestDueAgeMs: 10,
  });
});

test('the soft time budget lets an active publication finish and then probes without starting later work', async () => {
  let elapsedMs = 0;
  const visited: number[] = [];
  let finalized = false;
  let probed = false;
  const controller = new AbortController();
  const result = await drainReconciliationCandidates<number>({
    signal: controller.signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      monotonicNowMs: () => elapsedMs,
      loadPage: async () => [1, 2],
      candidateKey: String,
      probeBacklog: async () => {
        assert.equal(finalized, true);
        assert.equal(elapsedMs, 25_000);
        probed = true;
        return { hasMore: true, oldestDueAgeMs: 25_000 };
      },
    },
    processCandidate: async (candidate) => {
      visited.push(candidate);
      elapsedMs = 25_000;
      await Promise.resolve();
      finalized = true;
      return 'completed';
    },
  });
  assert.deepEqual(visited, [1]);
  assert.equal(controller.signal.aborted, false);
  assert.equal(probed, true);
  assert.deepEqual(result, {
    attempted: 1, completed: 1, deferred: 0, skipped: 0, failed: 0,
    inspected: 1, pages: 1, stopReason: 'time-limit', hasMore: true, oldestDueAgeMs: 25_000,
  });
});

test('a later page query failure retains previous outcomes and processing errors', async () => {
  const failure = new Error('processing failed');
  const queryFailure = new Error('query unavailable');
  const summaries: unknown[] = [];
  await assert.rejects(drainReconciliationCandidates<number>({
    signal: new AbortController().signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      monotonicNowMs: () => 0,
      loadPage: async (startAfter) => {
        if (startAfter !== undefined) throw queryFailure;
        return Array.from({ length: 8 }, (_, index) => index);
      },
      candidateKey: String,
      probeBacklog: async () => { throw new Error('probe unavailable'); },
    },
    processCandidate: async (candidate) => {
      if (candidate === 0) throw failure;
      return 'completed';
    },
    onResult: (value) => { summaries.push(value); },
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failure, queryFailure]);
    return true;
  });
  assert.deepEqual(summaries, [{
    attempted: 8, completed: 7, deferred: 0, skipped: 0, failed: 1,
    inspected: 8, pages: 2, stopReason: 'failed', hasMore: null, oldestDueAgeMs: null,
  }]);
});

test('backlog observation failure leaves a successful drain successful with unknown backlog', async () => {
  const result = await drainReconciliationCandidates<number>({
    signal: new AbortController().signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      loadPage: async () => [1], candidateKey: String,
      probeBacklog: async () => { throw new Error('probe failed'); },
    },
    processCandidate: async () => 'completed',
    onResult: () => { throw new Error('reporting failed'); },
  });
  assert.equal(result.completed, 1);
  assert.equal(result.stopReason, 'drained');
  assert.equal(result.hasMore, null);
  assert.equal(result.oldestDueAgeMs, null);
});

test('paged cancellation preserves finalized work and skips backlog probing', async () => {
  for (const isFinal of [false, true]) {
    const controller = new AbortController();
    const cancellation = new Error('cancelled');
    const summaries: Array<{ completed: number; hasMore?: boolean | null; oldestDueAgeMs?: number | null }> = [];
    const pass = drainReconciliationCandidates<number>({
      signal: controller.signal,
      failureMessage: 'paged reconciliation failed',
      paging: {
        loadPage: async () => isFinal ? [1] : [1, 2], candidateKey: String,
        probeBacklog: async () => assert.fail('aborted drain must not probe'),
      },
      processCandidate: async () => { controller.abort(cancellation); return 'completed'; },
      onResult: (value) => { summaries.push(value); },
    });
    if (isFinal) assert.equal((await pass).completed, 1);
    else await assert.rejects(pass, (error: unknown) => error instanceof AggregateError && error.errors[0] === cancellation);
    assert.equal(summaries[0].completed, 1);
    assert.equal(summaries[0].hasMore, null);
    assert.equal(summaries[0].oldestDueAgeMs, null);
  }
});

test('the outer cancellation bounds a pending backlog observation', async () => {
  const controller = new AbortController();
  const result = await drainReconciliationCandidates<number>({
    signal: controller.signal,
    failureMessage: 'paged reconciliation failed',
    paging: {
      loadPage: async () => [1], candidateKey: String,
      probeBacklog: () => {
        controller.abort(new Error('cron deadline reached'));
        return new Promise(() => undefined);
      },
    },
    processCandidate: async () => 'completed',
  });
  assert.equal(controller.signal.aborted, true);
  assert.equal(result.hasMore, null);
  assert.equal(result.oldestDueAgeMs, null);
  assert.equal(result.completed, 1);
});

test('the outer cancellation bounds a pending page read and reports prior outcomes', async () => {
  for (const afterPage of [false, true]) {
    const controller = new AbortController();
    const cancellation = new Error('cron deadline reached');
    const summaries: Array<{ completed: number; pages?: number; stopReason?: string; hasMore?: boolean | null }> = [];
    await assert.rejects(drainReconciliationCandidates<number>({
      signal: controller.signal,
      failureMessage: 'paged reconciliation failed',
      paging: {
        monotonicNowMs: () => 0,
        loadPage: (startAfter) => {
          if (afterPage && startAfter === undefined) return Promise.resolve(Array.from({ length: 8 }, (_, index) => index));
          queueMicrotask(() => controller.abort(cancellation));
          return new Promise(() => undefined);
        },
        candidateKey: String,
        probeBacklog: async () => assert.fail('cancelled page must not probe'),
      },
      processCandidate: async () => 'completed',
      onResult: (value) => { summaries.push(value); },
    }), (error) => error === cancellation);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].completed, afterPage ? 8 : 0);
    assert.equal(summaries[0].pages, afterPage ? 2 : 1);
    assert.equal(summaries[0].stopReason, 'cancelled');
    assert.equal(summaries[0].hasMore, null);
  }
});

test('a paged pass inherits a prior phase budget and skips loading when already exhausted', async () => {
  for (const elapsedBeforePass of [19_000, 20_000]) {
    let elapsedMs = elapsedBeforePass;
    let loaded = 0;
    let processed = 0;
    let probed = false;
    const result = await drainReconciliationCandidates<number>({
      signal: new AbortController().signal,
      failureMessage: 'reconciliation failed',
      paging: {
        monotonicNowMs: () => elapsedMs,
        budgetStartedAtMs: 0,
        loadPage: async () => { loaded += 1; return [1, 2]; },
        candidateKey: String,
        probeBacklog: async () => { probed = true; return { hasMore: true, oldestDueAgeMs: 500 }; },
      },
      processCandidate: async () => { processed += 1; elapsedMs += 2000; return 'completed'; },
    });
    assert.equal(loaded, elapsedBeforePass === 19_000 ? 1 : 0);
    assert.equal(processed, loaded);
    assert.equal(probed, true);
    assert.equal(result.stopReason, 'time-limit');
    assert.equal(result.hasMore, true);
  }
});
