import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { resolveTarotConfig, tarotReceiptTokenId, type TarotConfirmResponse, type TarotStatus } from '../../../shared/ethereum/tarot.ts';
import { TarotApiError } from '../../../src/ethereum/tarotApi.ts';
import type { TarotClaimIntent } from '../../../src/ethereum/tarotBackendRecovery.ts';
import { createTarotClaimController } from '../../../src/ethereum/tarotClaimController.ts';
import type { PendingClaim, TarotClaimRuntime } from '../../../src/ethereum/tarotClaimRuntime.ts';

const request = { tokenId: 1, testnet: true, code: '00000000-0000-4000-8000-000000000001' };
const config = resolveTarotConfig({ testnet: true, enabled: true, contractAddress: '0x' + '1'.repeat(40) });
const recipient = '0x' + '2'.repeat(40);
const transactionHash = '0x' + '3'.repeat(64);
const requestId = '00000000-0000-4000-8000-000000000002';
const card = { tokenId: 1, receiptTokenId: tarotReceiptTokenId(1) };
const blockHash = (height: number) => '0x' + height.toString(16).padStart(64, '0');
const status = (observedBlock: number, claimed = false): TarotStatus => ({
  ...card, config, claimed, observedBlock, blockHash: blockHash(observedBlock), observedTimestamp: 2_000,
});

function fixture() {
  const saved: { pending: PendingClaim | null; intent: TarotClaimIntent | null } = { pending: null, intent: null };
  const scans: boolean[] = [];
  const focus = new Set<() => void>();
  const timers = new Set<{ at: number; callback: () => void }>();
  let now = 2_000_000;
  let unexpected = 0;
  const unavailable = async (): Promise<never> => { unexpected++; throw new Error('Unexpected API call'); };
  const runtime: TarotClaimRuntime = {
    api: { status: unavailable, claim: unavailable, prepare: unavailable, confirm: unavailable,
      passkeyClaim: unavailable, passkeyClaimStatus: unavailable },
    now: () => now,
    schedule(callback, delay) {
      const timer = { at: now + delay, callback };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    hidden: () => false,
    onFocus(listener) { focus.add(listener); return () => focus.delete(listener); },
    readPending: () => saved.pending,
    writePending: (_, value) => { saved.pending = value; },
    readIntent: () => saved.intent,
    writeIntent: (_, value) => { saved.intent = value; },
    readCode: () => request.code,
    settleScan: valid => { scans.push(valid); },
    provider: () => 'unavailable',
    discover: async () => {},
    wallet: () => ({ address: null, provider: null }),
    randomId: () => requestId,
  };
  const controller = createTarotClaimController(request, runtime);
  return {
    controller, saved, scans, runtime, api: runtime.api, timers,
    focus: () => focus.forEach(listener => listener()),
    async submitRecipient() {
      await flush();
      controller.claim(assert.fail);
      controller.setRecipient(recipient);
      controller.submitRecipient();
      await flush();
    },
    async advance(ms: number) {
      now += ms;
      for (const timer of [...timers]) if (timer.at <= now && timers.delete(timer)) timer.callback();
      await flush();
    },
    attach() {
      const detach = controller.attach();
      return () => {
        detach();
        assert.equal(focus.size, 0);
        assert.equal(timers.size, 0);
        assert.equal(unexpected, 0);
      };
    },
  };
}

test('a detached validation cannot reject the scan after the same controller reattaches', async t => {
  const f = fixture();
  const late = Promise.withResolvers<TarotStatus>();
  const signals: Array<AbortSignal | undefined> = [];
  f.api.status = async (_, signal) => {
    signals.push(signal);
    return signals.length === 1 ? late.promise : status(10);
  };
  const detach = f.attach();
  await flush();
  detach();
  assert.equal(signals[0]?.aborted, true);
  t.after(f.attach());
  await flush();
  const restored = f.controller.getSnapshot();
  assert.equal(restored.status?.observedBlock, 10);
  late.reject(new TarotApiError('Expired scan', 401, null, true));
  await flush();
  assert.equal(f.controller.getSnapshot(), restored);
  assert.deepEqual(f.scans, [true]);
});

test('focus and suspension respect backoff and the longer retry deadline', async t => {
  const f = fixture();
  let calls = 0;
  f.api.status = async () => {
    if (++calls === 1) throw new TypeError('Network unavailable');
    if (calls === 2) throw new TarotApiError('Busy', 429, 2_012_000);
    return status(10);
  };
  t.after(f.attach());
  await flush();
  await f.advance(1_999);
  f.focus();
  assert.equal(calls, 1);
  await f.advance(1);
  assert.equal(calls, 2);
  assert.equal(f.controller.getSnapshot().coolingDown, true);
  f.controller.setSuspended(true);
  await f.advance(9_999);
  f.controller.setSuspended(false);
  f.focus();
  assert.equal(calls, 2);
  await f.advance(1);
  assert.equal(calls, 3);
  assert.equal(f.controller.getSnapshot().error, null);
  assert.equal(f.timers.size, 0);
});

test('a wallet hash arriving during a shared status read starts confirmation without waiting for another poll', async t => {
  const f = fixture();
  const live = Promise.withResolvers<TarotStatus>();
  const reply = Promise.withResolvers<string>();
  let sends = 0;
  const provider = { async request({ method }: { method: string }) {
    if (method === 'eth_accounts') return [recipient];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_sendTransaction') { sends++; return reply.promise; }
    assert.fail(method);
  } };
  f.runtime.wallet = () => ({ address: recipient, provider });
  let reads = 0;
  f.api.status = async () => ++reads <= 2 ? status(10) : live.promise;
  f.api.prepare = async () => ({
    ...card, wallet: recipient, deadline: 2_600, expiresAtMs: 2_600_000, signature: '0x00',
    transaction: { to: config.contractAddress!, chainId: config.chainId, data: '0xabcd', value: '0x0' },
  });
  const confirmations: string[] = [];
  f.api.confirm = async input => {
    confirmations.push(input.transactionHash);
    return { ...card, transactionHash, confirmations: 1, status: 'confirmed', blockNumber: 11,
      blockHash: blockHash(11), finalized: true };
  };
  t.after(f.attach());
  await flush();
  const submitted = f.controller.submit();
  await flush();
  assert.equal(sends, 1);
  assert.equal(reads, 3);
  assert.equal(f.saved.pending?.transactionHash, null);
  f.focus();
  reply.resolve(transactionHash);
  assert.equal(await submitted, true);
  assert.equal(f.saved.pending?.transactionHash, transactionHash);
  assert.deepEqual(confirmations, []);
  live.resolve(status(10));
  await flush();
  assert.equal(reads, 3);
  assert.deepEqual(confirmations, [transactionHash]);
  assert.equal(f.controller.getSnapshot().status?.claimed, true);
  assert.equal(f.timers.size, 0);
});

test('live reorgs supersede delayed wallet finality without losing the transaction', async t => {
  const f = fixture();
  f.saved.pending = { id: requestId, wallet: recipient, transactionHash, deadline: 2_600 };
  f.runtime.readPending = () => structuredClone(f.saved.pending);
  const proof = Promise.withResolvers<TarotConfirmResponse>();
  let live = status(10, true);
  f.api.status = async () => live;
  const confirmed = (height: number): TarotConfirmResponse => ({ ...card, transactionHash,
    confirmations: 1, status: 'confirmed', blockNumber: height, blockHash: blockHash(height), finalized: true });
  let confirmations = 0;
  f.api.confirm = async () => ++confirmations === 1 ? proof.promise : confirmed(12);
  t.after(f.attach());
  await flush();
  assert.equal(confirmations, 1);
  live = status(11);
  await f.advance(4_000);
  assert.equal(confirmations, 1);
  proof.resolve(confirmed(10));
  await flush();
  assert.equal(f.controller.getSnapshot().status?.claimed, false);
  assert.equal(f.saved.pending?.transactionHash, transactionHash);
  live = status(12, true);
  await f.advance(4_000);
  assert.equal(confirmations, 2);
  assert.equal(f.saved.pending, null);
  assert.equal(f.controller.getSnapshot().status?.claimed, true);
  assert.equal(f.timers.size, 0);
});

for (const outcome of ['confirmed', 'failed'] as const) {
  for (const replacement of ['contract', 'request'] as const) {
    test(`a ${outcome} wallet receipt cannot affect a replacement ${replacement} before the refresh publishes`, async t => {
      const f = fixture();
      const original = { id: requestId, wallet: recipient, transactionHash, deadline: 1_900 };
      f.saved.pending = original;
      f.runtime.readPending = scoped => scoped.contractAddress === config.contractAddress ? f.saved.pending : null;
      const receipt = Promise.withResolvers<TarotConfirmResponse>();
      const refresh = Promise.withResolvers<TarotStatus>();
      f.api.status = async () => status(10);
      let checkingFinality = false;
      f.api.confirm = input => {
        checkingFinality = input.includeFinalized === true;
        return receipt.promise;
      };
      t.after(f.attach());
      await flush();
      assert.equal(checkingFinality, true);
      f.api.status = () => refresh.promise;
      f.focus();
      const next = status(11);
      if (replacement === 'contract') next.config = { ...config, contractAddress: '0x' + '4'.repeat(40) };
      else f.saved.pending = { ...original, id: 'new-request', transactionHash: null, deadline: 2_600 };
      const expected = f.saved.pending;
      receipt.resolve({ ...card, transactionHash, confirmations: 1, status: outcome, blockNumber: 11,
        blockHash: blockHash(11), finalized: true });
      refresh.resolve(next);
      await flush();
      const snapshot = f.controller.getSnapshot();
      assert.deepEqual(snapshot.status, next);
      assert.equal(snapshot.error, null);
      assert.equal(snapshot.feedback, null);
      assert.deepEqual(snapshot.pending, replacement === 'contract' ? null : expected);
      assert.deepEqual(f.saved.pending, expected);
    });
  }
}

for (const code of [401, 403]) {
  test(`an ambiguous sponsored ${code} checks the original claim once and follows its transaction`, async t => {
    const f = fixture();
    let reads = 0;
    const submissions: string[] = [];
    const pending: TarotStatus = { ...status(11), backendClaim: { requestId, recipient, transactionHash, state: 'pending' } };
    f.api.status = async () => ++reads === 1 ? status(10) : pending;
    f.api.claim = async input => {
      submissions.push(input.requestId);
      throw new TarotApiError('Denied', code, null, code === 401);
    };
    t.after(f.attach());
    await f.submitRecipient();
    assert.equal(reads, 2);
    assert.deepEqual(f.scans, code === 401 ? [true, false, true] : [true, true]);
    assert.equal(f.controller.getSnapshot().backend.transactionHash, transactionHash);
    assert.equal(f.controller.getSnapshot().error, null);
    assert.equal(f.saved.intent?.requestId, requestId);
    await f.advance(4_000);
    assert.equal(reads, 3);
    assert.deepEqual(submissions, [requestId]);
  });
}

test('a sponsored denial waits out Retry-After and stops if status still denies access', async t => {
  const f = fixture();
  let reads = 0;
  f.api.status = async () => {
    if (++reads === 1) return status(10);
    throw new TarotApiError('Access denied', 403);
  };
  f.api.claim = async () => { throw new TarotApiError('Denied', 403, f.runtime.now() + 6_000); };
  t.after(f.attach());
  await f.submitRecipient();
  await f.advance(5_999);
  assert.equal(reads, 1);
  assert.equal(f.controller.getSnapshot().coolingDown, true);
  await f.advance(1);
  assert.equal(reads, 2);
  assert.equal(f.controller.getSnapshot().status, null);
  assert.equal(f.controller.getSnapshot().error, 'Access denied');
  assert.equal(f.saved.intent?.requestId, requestId);
  assert.equal(f.timers.size, 0);
});

test('a late sponsored denial revalidates after a signed claim and ignores the older status read', async t => {
  const f = fixture();
  const submission = Promise.withResolvers<never>();
  const old = Promise.withResolvers<TarotStatus>();
  let calls = 0;
  const pending: TarotStatus = { ...status(11), backendClaim: { requestId, recipient, transactionHash, state: 'pending' } };
  f.api.status = async () => {
    if (++calls === 1) return status(10);
    if (calls === 3) return old.promise;
    return pending;
  };
  f.api.claim = () => submission.promise;
  t.after(f.attach());
  await f.submitRecipient();
  await f.advance(4_000);
  assert.equal(f.saved.intent?.operation?.transactionHash, transactionHash);
  f.focus();
  submission.reject(new TarotApiError('Denied', 403, null, false, null, false));
  await flush();
  old.resolve(status(12, true));
  await flush();
  assert.equal(calls, 4);
  assert.equal(f.controller.getSnapshot().status, pending);
  assert.equal(f.controller.getSnapshot().backend.transactionHash, transactionHash);
  assert.equal(f.saved.intent?.rejected, undefined);
});

for (const order of ['before', 'after'] as const) {
  test(`a superseded 401 arriving ${order} the sponsored recheck cannot revoke it`, async t => {
    const f = fixture();
    const submission = Promise.withResolvers<never>();
    const old = Promise.withResolvers<TarotStatus>();
    const recheck = Promise.withResolvers<TarotStatus>();
    let reads = 0;
    f.api.status = async () => ++reads === 1 ? status(10) : reads === 2 ? old.promise : recheck.promise;
    f.api.claim = () => submission.promise;
    t.after(f.attach());
    await f.submitRecipient();
    f.focus();
    submission.reject(new TarotApiError('Denied', 403));
    await flush();
    assert.equal(reads, 3);
    const deny = () => old.reject(new TarotApiError('Expired scan', 401, null, true));
    if (order === 'before') { deny(); await flush(); }
    recheck.resolve({ ...status(11), backendClaim: { requestId, recipient, transactionHash, state: 'pending' } });
    await flush();
    if (order === 'after') { deny(); await flush(); }
    assert.deepEqual(f.scans, [true, true]);
    assert.equal(f.controller.getSnapshot().backend.transactionHash, transactionHash);
    await f.advance(4_000);
    assert.equal(reads, 4);
  });
}

test('a late sponsored denial cannot revoke a replacement collection', async t => {
  const f = fixture();
  const submission = Promise.withResolvers<never>();
  const replacement = { ...status(11), config: { ...config, contractAddress: '0x' + '4'.repeat(40) } };
  let reads = 0;
  f.api.status = async () => ++reads === 1 ? status(10) : replacement;
  f.api.claim = () => submission.promise;
  f.runtime.readIntent = () => null;
  t.after(f.attach());
  await f.submitRecipient();
  await f.controller.refresh();
  submission.reject(new TarotApiError('Denied', 401, null, true));
  await flush();
  assert.equal(reads, 2);
  assert.deepEqual(f.scans, [true, true]);
  assert.equal(f.controller.getSnapshot().status, replacement);
  assert.equal(f.controller.getSnapshot().backend.pending, false);
});

test('a sponsored observer follows a rollback and stops at reinclusion finality without resubmitting', async t => {
  const f = fixture();
  const observed = (revision: number, claimed: boolean, finalized: boolean): TarotStatus => ({
    ...status(10 + revision, claimed),
    backendClaim: { requestId, recipient, transactionHash, revision, state: claimed ? 'confirmed' : 'pending', finalized },
  });
  let live = observed(1, true, false);
  const reads: boolean[] = [];
  f.api.status = async input => { reads.push(!!input.background); return live; };
  t.after(f.attach());
  await flush();
  assert.equal(f.controller.getSnapshot().backend.pending, false);
  live = observed(2, false, false);
  await f.advance(4_000);
  assert.equal(f.controller.getSnapshot().backend.pending, true);
  assert.equal(f.saved.intent?.operation?.revision, 2);
  live = observed(3, true, true);
  await f.advance(4_000);
  assert.equal(f.controller.getSnapshot().backend.pending, false);
  assert.deepEqual(reads, [false, true, false]);
  assert.equal(f.timers.size, 0);
});

for (const passkey of ['uncertain', 'observing'] as const) {
  test(`a restored ${passkey} passkey claim checks its operation before considering a retry`, async t => {
    const f = fixture();
    f.saved.intent = { requestId, recipient, operation: null, passkey };
    const calls: string[] = [];
    f.api.status = async () => ({ ...status(10), passkeyEnabled: true });
    f.api.passkeyClaimStatus = async input => {
      calls.push('status ' + input.operationId);
      return null;
    };
    f.api.passkeyClaim = async input => {
      calls.push('submit ' + input.requestId);
      return { ...card, operationId: input.requestId, state: 'queued', wallet: recipient, collection: input.expectedCollection };
    };
    t.after(f.attach());
    await flush();
    await f.advance(4_000);
    const first = ['status ' + requestId];
    if (passkey === 'uncertain') first.push('submit ' + requestId);
    assert.deepEqual(calls, first);
    assert.equal(f.saved.intent?.passkey, 'observing');
    await f.advance(15_000);
    assert.deepEqual(calls, [...first, 'status ' + requestId]);
  });
}
