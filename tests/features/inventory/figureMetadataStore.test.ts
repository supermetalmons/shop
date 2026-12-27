import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  figureMetadataCacheKey,
  getCachedFigureMetadata,
  getFigureMetadataSnapshot,
  loadFigureMetadata,
  loadFigureMetadataBatch,
  retainFigureMetadataTargets,
  subscribeFigureMetadata,
  type FigureMetadataTarget,
} from '../../../src/lib/figureMetadata.ts';

function target(figureId: number): FigureMetadataTarget {
  return { dropId: 'little_swag_hoodies', figureId };
}

function response(name = 'Hoodie'): Response {
  return new Response(JSON.stringify({ name, image: 'https://images.example/hoodie.webp' }));
}

function deferredResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flushRequests() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function trackRetryTimers(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const setTimeout = globalThis.setTimeout;
  const clearTimeout = globalThis.clearTimeout;
  const active = new Set<ReturnType<typeof globalThis.setTimeout>>();
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void, delay?: number) => {
    const timer = setTimeout(() => {
      active.delete(timer);
      callback();
    }, delay);
    active.add(timer);
    return timer;
  }) as typeof globalThis.setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((timer: ReturnType<typeof globalThis.setTimeout>) => {
    active.delete(timer);
    clearTimeout(timer);
  }) as typeof globalThis.clearTimeout);
  return active;
}

test('metadata snapshots publish immutable changes and remain stable for cache hits', async (t) => {
  const first = target(91001);
  const second = target(91002);
  const pending = deferredResponse();
  const fetch = t.mock.method(globalThis, 'fetch', () => pending.promise);
  const before = getFigureMetadataSnapshot();
  const snapshots: ReturnType<typeof getFigureMetadataSnapshot>[] = [];
  const unsubscribe = subscribeFigureMetadata(() => snapshots.push(getFigureMetadataSnapshot()));
  t.after(unsubscribe);

  const loading = loadFigureMetadata(first.dropId, first.figureId);
  assert.equal(getFigureMetadataSnapshot(), before);
  assert.equal(snapshots.length, 0);
  pending.resolve(response('First hoodie'));
  const record = await loading;
  const after = getFigureMetadataSnapshot();
  const key = figureMetadataCacheKey(first.dropId, first.figureId);

  assert.notEqual(after, before);
  assert.equal(before[key], undefined);
  assert.equal(after[key], record);
  assert.equal(getCachedFigureMetadata(first.dropId, first.figureId), record);
  assert.deepEqual(snapshots, [after]);
  assert.equal(await loadFigureMetadata(first.dropId, first.figureId), record);
  assert.equal(getFigureMetadataSnapshot(), after);
  assert.equal(snapshots.length, 1);
  assert.equal(fetch.mock.callCount(), 1);

  unsubscribe();
  fetch.mock.mockImplementation(async () => response('Second hoodie'));
  await loadFigureMetadata(second.dropId, second.figureId);
  assert.equal(getFigureMetadataSnapshot()[key], record);
  assert.equal(snapshots.length, 1);
});

test('a 3000-card batch publishes one complete immutable snapshot', async (t) => {
  const targets = Array.from({ length: 3000 }, (_, index) => ({ dropId: 'card_nft_2', figureId: index + 1 }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected metadata fetch'); });
  const before = getFigureMetadataSnapshot();
  const snapshots: ReturnType<typeof getFigureMetadataSnapshot>[] = [];
  t.after(subscribeFigureMetadata(() => snapshots.push(getFigureMetadataSnapshot())));

  const records = await loadFigureMetadataBatch([...targets, targets[0], targets[2999]]);
  const after = getFigureMetadataSnapshot();
  assert.equal(records.length, 3000);
  assert.notEqual(after, before);
  assert.deepEqual(snapshots, [after]);
  for (const record of records) {
    const key = figureMetadataCacheKey(record.dropId, record.id);
    assert.equal(before[key], undefined);
    assert.equal(after[key], record);
    assert.equal(getCachedFigureMetadata(record.dropId, record.id), record);
  }
  assert.equal(fetch.mock.callCount(), 0);
  await loadFigureMetadataBatch(targets);
  assert.equal(getFigureMetadataSnapshot(), after);
  assert.equal(snapshots.length, 1);
});

test('3000 synchronous target registrations share a single snapshot publication', async (t) => {
  const targets = Array.from({ length: 3000 }, (_, index) => ({ dropId: 'card_nft_2', figureId: index + 3001 }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected metadata fetch'); });
  const before = getFigureMetadataSnapshot();
  const snapshots: ReturnType<typeof getFigureMetadataSnapshot>[] = [];
  t.after(subscribeFigureMetadata(() => snapshots.push(getFigureMetadataSnapshot())));
  const releases = targets.map((figure) => retainFigureMetadataTargets([figure]));
  t.after(() => releases.forEach((release) => release()));
  t.after(retainFigureMetadataTargets([targets[0], targets[2999]]));

  assert.equal(getFigureMetadataSnapshot(), before);
  assert.equal(snapshots.length, 0);
  assert.ok(getCachedFigureMetadata('card_nft_2', 3001)?.image);
  assert.ok(getCachedFigureMetadata('card_nft_2', 6000)?.image);
  await flushRequests();

  const after = getFigureMetadataSnapshot();
  assert.notEqual(after, before);
  assert.deepEqual(snapshots, [after]);
  for (const { dropId, figureId } of targets) {
    const key = figureMetadataCacheKey(dropId, figureId);
    assert.equal(before[key], undefined);
    assert.ok(after[key]?.image);
    assert.equal(after[key], getCachedFigureMetadata(dropId, figureId));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('resolved metadata is reusable before its snapshot is published', async (t) => {
  const dropId = 'card_nft_2';
  const figureId = 6001;
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected metadata fetch'); });
  const before = getFigureMetadataSnapshot();
  const snapshots: ReturnType<typeof getFigureMetadataSnapshot>[] = [];
  t.after(subscribeFigureMetadata(() => snapshots.push(getFigureMetadataSnapshot())));

  const first = loadFigureMetadata(dropId, figureId);
  const cached = getCachedFigureMetadata(dropId, figureId);
  const second = loadFigureMetadata(dropId, figureId);
  t.after(retainFigureMetadataTargets([{ dropId, figureId }]));
  assert.ok(cached?.image);
  assert.equal(getFigureMetadataSnapshot(), before);
  assert.equal(snapshots.length, 0);

  const [firstRecord, secondRecord] = await Promise.all([first, second]);
  assert.equal(firstRecord, cached);
  assert.equal(secondRecord, cached);
  const after = getFigureMetadataSnapshot();
  const key = figureMetadataCacheKey(dropId, figureId);
  assert.equal(before[key], undefined);
  assert.equal(after[key], cached);
  assert.deepEqual(snapshots, [after]);
  assert.equal(fetch.mock.callCount(), 0);
});

test('retained, imperative, and batch consumers share requests and cache late success after release', async (t) => {
  const figure = target(91003);
  const pending = deferredResponse();
  const fetch = t.mock.method(globalThis, 'fetch', () => pending.promise);
  const release = retainFigureMetadataTargets([figure]);
  t.after(release);
  const individual = loadFigureMetadata(figure.dropId, figure.figureId);
  const batch = loadFigureMetadataBatch([figure, figure]);
  assert.equal(fetch.mock.callCount(), 1);

  release();
  pending.resolve(response());
  const [record, records] = await Promise.all([individual, batch]);
  assert.ok(record);
  assert.deepEqual(records, [record]);
  assert.equal(getCachedFigureMetadata(figure.dropId, figure.figureId), record);
  assert.equal(getFigureMetadataSnapshot()[figureMetadataCacheKey(figure.dropId, figure.figureId)], record);

  const releaseAgain = retainFigureMetadataTargets([figure]);
  t.after(releaseAgain);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 1);
});

test('remote loads share six slots across callers while direct images bypass the queue', async (t) => {
  const figures = Array.from({ length: 9 }, (_, i) => target(93000 + i));
  const pending = figures.map(() => deferredResponse());
  const started: number[] = [];
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL) => {
    const id = Number(String(input).match(/(\d+)\.json$/)?.[1]);
    started.push(id);
    return pending[id - 93000].promise;
  });
  t.mock.method(console, 'warn', () => undefined);
  t.after(retainFigureMetadataTargets(figures.slice(0, 2)));
  const individual = loadFigureMetadata(figures[2].dropId, figures[2].figureId);
  const batch = loadFigureMetadataBatch([...figures, figures[7]]);
  const overlapping = loadFigureMetadataBatch([figures[7], figures[3]]);
  assert.deepEqual(started, figures.slice(0, 6).map(f => f.figureId));
  assert.ok((await loadFigureMetadata('mi_note_cards', 123))?.image);

  pending[4].resolve(new Response(null, { status: 503 }));
  await flushRequests();
  assert.deepEqual(started, figures.slice(0, 7).map(f => f.figureId));
  for (const index of [6, 3, 1, 0, 2, 5, 8, 7]) pending[index].resolve(response());
  const records = await batch;
  assert.deepEqual(started, figures.map(f => f.figureId));
  assert.deepEqual(records.map(r => r.id), figures.filter((_, i) => i !== 4).map(f => f.figureId));
  assert.equal(records[2], await individual);
  assert.deepEqual(await overlapping, [records[6], records[3]]);
});

test('releasing queued targets keeps only jobs needed by another registration, batch or individual', async (t) => {
  const gate = Promise.withResolvers<void>();
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    await gate.promise;
    return response();
  });
  const blockers = loadFigureMetadataBatch(Array.from({ length: 6 }, (_, i) => target(93100 + i)));
  const [released, shared, explicit, exported] = [93106, 93107, 93108, 93109].map(target);
  const release = retainFigureMetadataTargets([released, shared, explicit, exported]);
  t.after(retainFigureMetadataTargets([shared]));
  const individual = loadFigureMetadata(explicit.dropId, explicit.figureId);
  const batch = loadFigureMetadataBatch([exported]);
  release();
  assert.equal(fetch.mock.callCount(), 6);
  gate.resolve();
  await blockers;
  assert.equal((await individual)?.id, explicit.figureId);
  assert.equal((await batch)[0].id, exported.figureId);
  assert.ok(getCachedFigureMetadata(shared.dropId, shared.figureId));
  assert.equal(fetch.mock.callCount(), 9);
  assert.equal(getCachedFigureMetadata(released.dropId, released.figureId), undefined);
  assert.ok(await loadFigureMetadata(released.dropId, released.figureId));
  assert.equal(fetch.mock.callCount(), 10);
});

test('cancelling an export aborts its active metadata fetches and drops the rest of its queue', async t => {
  const figures = Array.from({ length: 12 }, (_, i) => target(93300 + i));
  const pending = deferredResponse();
  const signals: AbortSignal[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init!.signal!);
    return pending.promise;
  });
  const controller = new AbortController();
  const batch = loadFigureMetadataBatch(figures, controller.signal);
  assert.equal(signals.length, 6);
  controller.abort();
  assert.ok(signals.every(signal => signal.aborted));
  fetch.mock.mockImplementation(async () => response('Fresh'));
  const retry = loadFigureMetadataBatch([figures[0], figures[11]]);
  await assert.rejects(batch, { name: 'AbortError' });
  assert.deepEqual((await retry).map(record => record.name), ['Fresh', 'Fresh']);
  pending.resolve(response('Late'));
  await flushRequests();
  assert.equal(getCachedFigureMetadata(figures[0].dropId, figures[0].figureId)?.name, 'Fresh');
  assert.equal(getCachedFigureMetadata(figures[1].dropId, figures[1].figureId), undefined);
  await assert.rejects(loadFigureMetadataBatch(figures, controller.signal), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 8);
});

test('cancelling a batch preserves active and queued loads shared with the display or another caller', async t => {
  const figures = Array.from({ length: 10 }, (_, i) => target(93400 + i));
  const gate = Promise.withResolvers<void>();
  const requests = new Map<number, AbortSignal>();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const id = Number(String(input).match(/(\d+)\.json$/)?.[1]);
    requests.set(id, init!.signal!);
    await gate.promise;
    return response();
  });
  const controller = new AbortController();
  const batch = loadFigureMetadataBatch(figures, controller.signal);
  t.after(retainFigureMetadataTargets([figures[0], figures[6]]));
  const individual = loadFigureMetadata(figures[1].dropId, figures[1].figureId);
  const other = loadFigureMetadataBatch([figures[2], figures[7]], new AbortController().signal);
  const ordinary = loadFigureMetadataBatch([figures[8]]);
  controller.abort();
  await assert.rejects(batch, { name: 'AbortError' });
  await flushRequests();
  assert.deepEqual([...requests].filter(([, signal]) => !signal.aborted).map(([id]) => id),
    [93400, 93401, 93402, 93406, 93407, 93408]);
  gate.resolve();
  assert.equal((await individual)?.id, 93401);
  assert.deepEqual((await other).map(record => record.id), [93402, 93407]);
  assert.equal((await ordinary)[0].id, 93408);
  assert.equal(getCachedFigureMetadata(figures[6].dropId, figures[6].figureId)?.id, 93406);
});

test('one deadline covers headers and JSON, frees slots, ignores late results and retries only retained jobs', async (t) => {
  const timers = trackRetryTimers(t);
  const figures = Array.from({ length: 7 }, (_, i) => target(93200 + i));
  const headers = deferredResponse();
  const delayedHeaders = deferredResponse();
  const body = Promise.withResolvers<unknown>();
  const signals: AbortSignal[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init!.signal!);
    if (signals.length === 1) return headers.promise;
    if (signals.length <= 6) return delayedHeaders.promise;
    return response('Fresh');
  });
  t.mock.method(console, 'warn', () => undefined);
  t.after(retainFigureMetadataTargets([figures[0]]));
  const batch = loadFigureMetadataBatch(figures);
  await flushRequests();
  t.mock.timers.tick(9_999);
  const delayed = new Response();
  const readBody = t.mock.method(delayed, 'json', () => body.promise);
  delayedHeaders.resolve(delayed);
  await flushRequests();
  assert.equal(readBody.mock.callCount(), 5);
  assert.equal(fetch.mock.callCount(), 6);
  assert.ok(signals.every(signal => !signal.aborted));
  t.mock.timers.tick(1);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 7);
  assert.ok(signals.slice(0, 6).every(signal => signal.aborted));
  assert.equal(signals[6].aborted, false);
  assert.deepEqual((await batch).map(r => r.id), [figures[6].figureId]);
  assert.equal(timers.size, 1);

  t.mock.timers.tick(3_000);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 8);
  headers.resolve(response('Stale'));
  body.resolve({ name: 'Late body', image: 'https://images.example/stale.webp' });
  await flushRequests();
  assert.equal(getCachedFigureMetadata(figures[0].dropId, figures[0].figureId)?.name, 'Fresh');
  assert.equal(getCachedFigureMetadata(figures[1].dropId, figures[1].figureId), undefined);
  assert.equal(timers.size, 0);
});

test('overlapping registrations share one retry timer and retry only targets still retained', async (t) => {
  const activeTimers = trackRetryTimers(t);
  const shared = target(91004);
  const separate = target(91005);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  t.mock.method(console, 'warn', () => undefined);
  const releaseFirst = retainFigureMetadataTargets([shared, shared, separate]);
  const releaseSecond = retainFigureMetadataTargets([shared]);
  t.after(releaseFirst);
  t.after(releaseSecond);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(activeTimers.size, 1);

  releaseFirst();
  releaseFirst();
  assert.equal(activeTimers.size, 1);
  t.mock.timers.tick(2_999);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 2);
  t.mock.timers.tick(1);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 3);
  assert.match(String(fetch.mock.calls[2].arguments[0]), /91004\.json$/);
  assert.equal(activeTimers.size, 1);

  releaseSecond();
  assert.equal(activeTimers.size, 0);
  t.mock.timers.tick(30_000);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 3);
});

test('explicit loads bypass background cooldown and success cancels scheduled retries', async (t) => {
  const activeTimers = trackRetryTimers(t);
  const figure = target(91006);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  t.mock.method(console, 'warn', () => undefined);
  const release = retainFigureMetadataTargets([figure]);
  t.after(release);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(activeTimers.size, 1);

  await assert.rejects(loadFigureMetadata(figure.dropId, figure.figureId));
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(activeTimers.size, 1);
  fetch.mock.mockImplementation(async () => response());
  const record = await loadFigureMetadata(figure.dropId, figure.figureId);
  assert.ok(record);
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(activeTimers.size, 0);

  t.mock.timers.tick(30_000);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 3);
});

test('imperative failures do not schedule background retries without retained targets', async (t) => {
  const activeTimers = trackRetryTimers(t);
  const figure = target(91007);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(loadFigureMetadata(figure.dropId, figure.figureId));
  assert.equal(activeTimers.size, 0);
  t.mock.timers.tick(30_000);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 1);
});

test('invalid and unknown targets neither fetch nor schedule retries', async (t) => {
  const activeTimers = trackRetryTimers(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => response());
  const snapshot = getFigureMetadataSnapshot();
  const release = retainFigureMetadataTargets([
    target(0), target(-1), target(Number.NaN), { dropId: 'unknown-metadata-drop', figureId: 1 },
  ]);
  t.after(release);
  assert.equal(await loadFigureMetadata('unknown-metadata-drop', 1), null);
  t.mock.timers.tick(30_000);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(activeTimers.size, 0);
  assert.equal(getFigureMetadataSnapshot(), snapshot);
});

test('late failure after final release stays idle and a new registration starts immediately', async (t) => {
  const activeTimers = trackRetryTimers(t);
  const figure = target(91008);
  const pending = deferredResponse();
  const fetch = t.mock.method(globalThis, 'fetch', () => pending.promise);
  t.mock.method(console, 'warn', () => undefined);
  const release = retainFigureMetadataTargets([figure]);
  t.after(release);
  release();
  pending.resolve(new Response(null, { status: 503 }));
  await flushRequests();
  assert.equal(activeTimers.size, 0);
  t.mock.timers.tick(30_000);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 1);

  fetch.mock.mockImplementation(async () => response());
  const releaseAgain = retainFigureMetadataTargets([figure]);
  t.after(releaseAgain);
  await flushRequests();
  assert.equal(fetch.mock.callCount(), 2);
  assert.ok(getCachedFigureMetadata(figure.dropId, figure.figureId));
  assert.equal(activeTimers.size, 0);
});
