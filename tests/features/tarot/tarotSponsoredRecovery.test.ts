import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { after, afterEach, beforeEach, mock } from 'node:test';
import { resolveTarotConfig, tarotReceiptTokenId, type TarotBackendClaim, type TarotClaimRequest,
  type TarotRequest, type TarotStatus, type TarotStatusRequest } from '../../../shared/ethereum/tarot.ts';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

let { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useTarotClaim } = await import('../../../src/ethereum/useTarotClaim.ts');
const { useTarotBackendClaim } = await import('../../../src/ethereum/useTarotBackendClaim.ts');
const { tarotApi, TarotApiError } = await import('../../../src/ethereum/tarotApi.ts');
const owner = '0x1111111111111111111111111111111111111111';
const contract = '0x2222222222222222222222222222222222222222';
const transactionHash = `0x${'a'.repeat(64)}`;
const requestId = '00000000-0000-4000-8000-000000000002';
const request: TarotRequest = { code: '00000000-0000-4000-8000-000000000001', tokenId: 1, testnet: true };
const config = resolveTarotConfig({ contractAddress: contract, enabled: true, deploymentBlock: 1, testnet: true });
const key = `mons.shop.tarot.backend:${config.chainId}:${contract}:1`;
const operation = (overrides: Partial<TarotBackendClaim> = {}): TarotBackendClaim => ({
  requestId, recipient: owner, transactionHash, state: 'pending', revision: 1, finalized: false, ...overrides,
});
const status = (claimed = false, backendClaim: TarotBackendClaim | null = null, observedBlock = 5): TarotStatus => ({
  config, tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), claimed, backendClaim, observedBlock,
  observedTimestamp: Math.floor(Date.now() / 1000), blockHash: `0x${observedBlock.toString(16).padStart(64, '0')}`,
});
const wallet = (): EthereumWallet => ({
  address: null, status: 'disconnected', ready: true, providerAvailability: 'unavailable', wallets: [], error: null, provider: null,
  connect: mock.fn(), chooseWallet: mock.fn(), changeAccount: mock.fn(), checkAccount: mock.fn(), selectWallet: mock.fn(),
  cancel: mock.fn(), disconnect: mock.fn(),
});

beforeEach(async () => {
  dom.window.close();
  ({ dom } = setupFrontendDom());
  await once(window, 'pageshow');
});
afterEach(() => { cleanup(); mock.restoreAll(); });
after(() => dom.window.close());

for (const outcome of ['stale response', 'late rejection'] as const) {
  test(`sponsored success precedes its outstanding claim request and survives a ${outcome}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    let snapshot = status();
    const reads = mock.method(tarotApi, 'status', async () => snapshot);
    const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
    const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
    const view = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    await act(async () => view.result.current.claim());
    await act(async () => view.result.current.setRecipient(owner));
    await act(async () => view.result.current.submitRecipient());
    assert.equal(claim.mock.callCount(), 1);
    const submittedId = claim.mock.calls[0].arguments[0].requestId;
    snapshot = status(true, operation({ requestId: submittedId, revision: 3 }), 6);
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(view.result.current.status?.claimed, true);
    assert.equal(view.result.current.backendPending, false);
    assert.equal(view.result.current.pending, false);
    assert.equal(view.result.current.recipientForm, false);
    assert.ok(window.sessionStorage.getItem(key));
    const before = reads.mock.callCount();
    await act(async () => t.mock.timers.tick(4_000));
    assert.ok(reads.mock.callCount() > before);
    if (outcome === 'stale response') {
      await act(async () => response.resolve({ tokenId: 1, receiptTokenId: tarotReceiptTokenId(1),
        backendClaim: operation({ requestId: submittedId, state: 'submitting', transactionHash: null }) }));
    } else {
      await act(async () => response.reject(new TarotApiError('Rejected old request.', 503, null, false, null, false)));
    }
    assert.equal(view.result.current.status?.claimed, true);
    assert.equal(view.result.current.recipientError, null);
    assert.equal(JSON.parse(window.sessionStorage.getItem(key)!).requestId, submittedId);
    const afterResponse = reads.mock.callCount();
    await act(async () => t.mock.timers.tick(4_000));
    assert.ok(reads.mock.callCount() > afterResponse);
    assert.equal(claim.mock.callCount(), 1);
  });
}

test('finalized sponsored claims keep polling until onchain success is visible', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const finalized = operation({ state: 'confirmed', revision: 6, finalized: true });
  let snapshot = status(false, finalized, 5);
  const reads = mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  assert.equal(view.result.current.pending, true);
  assert.equal(reads.mock.callCount(), 1);
  snapshot = status(true, finalized, 100);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(claim.mock.callCount(), 0);
});

test('sponsored observation follows reorg and reinclusion, then stops at finality', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = status(true, operation({ state: 'confirmed', revision: 3 }), 6);
  const reads = mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  assert.equal(view.result.current.pending, false);
  snapshot = status(false, operation({ state: 'recovery-required', revision: 4 }), 7);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.backendPending, true);
  assert.equal(view.result.current.transactionUrl, `${config.explorerUrl}/tx/${transactionHash}`);
  snapshot = status(true, operation({ state: 'confirmed', revision: 5 }), 8);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  snapshot = status(true, operation({ state: 'confirmed', revision: 6, finalized: true }), 9);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(key), null);
  const finalizedReads = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), finalizedReads);
  assert.equal(claim.mock.callCount(), 0);
});

test('reloading an already claimed sponsored operation resumes observation without submission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = status(true, operation(), 6);
  const reads = mock.method(tarotApi, 'status', async () => snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const first = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  const saved = window.sessionStorage.getItem(key);
  assert.ok(saved);
  first.unmount();
  dom.window.close();
  ({ dom } = setupFrontendDom());
  window.sessionStorage.setItem(key, saved);
  const resumed = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  assert.equal(resumed.result.current.status?.claimed, true);
  assert.equal(resumed.result.current.pending, false);
  const before = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(reads.mock.callCount() > before);
  snapshot = status(true, operation({ state: 'confirmed', revision: 2, finalized: true }), 7);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(key), null);
  const finalizedReads = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), finalizedReads);
  assert.equal(claim.mock.callCount(), 0);
});

test('a claimed card recovers saved request history when scope status omits its operation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  window.sessionStorage.setItem(key, JSON.stringify({ requestId, recipient: owner }));
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => status(true,
    input.requestId ? operation({ state: 'confirmed', finalized: true }) : null, 6));
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(reads.mock.calls.filter(call => call.arguments[0].requestId === requestId).length, 1);
  const finalizedReads = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), finalizedReads);
  assert.equal(claim.mock.callCount(), 0);
});

for (const confirmationBlocks of [1, 3]) {
  test(`sponsored observation flags follow visible success with ${confirmationBlocks}-confirmation config`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    let snapshot = { ...status(false, operation()), config: { ...config, confirmationBlocks } };
    const reads = mock.method(tarotApi, 'status', async (_input: TarotStatusRequest) => snapshot);
    const view = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    snapshot = { ...snapshot, claimed: true, observedBlock: 6 };
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(view.result.current.status?.claimed, true);
    assert.ok(reads.mock.calls.every(call => call.arguments[0].background === undefined));
    const successfulReads = reads.mock.callCount();
    await act(async () => t.mock.timers.tick(4_000));
    if (confirmationBlocks === 3) {
      assert.equal(reads.mock.callCount(), successfulReads);
      return;
    }
    assert.equal(reads.mock.calls.at(-1)!.arguments[0].background, confirmationBlocks === 1 ? true : undefined);
    snapshot = { ...snapshot, backendClaim: null };
    await act(async () => t.mock.timers.tick(4_000));
    const history = reads.mock.calls.findLast(call => call.arguments[0].requestId === requestId);
    assert.ok(history);
    assert.equal(history.arguments[0].background, confirmationBlocks === 1 ? true : undefined);
    assert.equal(history.arguments[0].includeFinalized, undefined);
  });
}

test('an unadmitted request stops recovery once another device has finalized the claim', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = status();
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => input.requestId
    ? { ...snapshot, backendClaim: null } : snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new TarotApiError('Request was not admitted.', 503); });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  await act(async () => view.result.current.setRecipient(owner));
  await act(async () => view.result.current.submitRecipient());
  assert.ok(window.sessionStorage.getItem(key));
  snapshot = status(true, operation({ state: 'confirmed', finalized: true }), 6);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.pending, false);
  assert.equal(window.sessionStorage.getItem(key), null);
  const settledReads = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), settledReads);
  assert.equal(claim.mock.callCount(), 1);
});

test('missing unsigned history waits for finalized wallet-claim evidence before stopping', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  window.sessionStorage.setItem(key, JSON.stringify({ requestId, recipient: owner }));
  let finalizedClaimed = false;
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => ({ ...status(true, null, 6),
    ...(input.includeFinalized ? { finalizedState: { blockNumber: 6, blockHash: status(true, null, 6).blockHash,
      timestamp: 2_000_000_000, claimed: finalizedClaimed } } : {}) }));
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not submit'); });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  assert.equal(view.result.current.status?.claimed, true);
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(window.sessionStorage.getItem(key));
  const history = reads.mock.calls.findLast(call => call.arguments[0].requestId === requestId);
  assert.equal(history?.arguments[0].background, true);
  assert.equal(history?.arguments[0].includeFinalized, true);
  finalizedClaimed = true;
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(key), null);
  const settledReads = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), settledReads);
  assert.equal(claim.mock.callCount(), 0);
});

test('late missing-history finality cannot discard a newly recovered signed operation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  window.sessionStorage.setItem(key, JSON.stringify({ requestId, recipient: owner }));
  let snapshot = status(true, null, 6);
  const history = Promise.withResolvers<TarotStatus>();
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => input.requestId ? history.promise : snapshot);
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => t.mock.timers.tick(4_000));
  snapshot = status(true, operation({ revision: 2 }), 7);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  await act(async () => history.resolve({ ...status(true, null, 7), finalizedState: {
    blockNumber: 7, blockHash: snapshot.blockHash, timestamp: 2_000_000_000, claimed: true,
  } }));
  assert.equal(view.result.current.status?.claimed, true);
  assert.ok(window.sessionStorage.getItem(key));
  const before = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(reads.mock.callCount() > before);
});

test('late sponsored rate-limit feedback stays quiet after visible success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = status();
  mock.method(tarotApi, 'status', async () => snapshot);
  const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
  const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  await act(async () => view.result.current.setRecipient(owner));
  await act(async () => view.result.current.submitRecipient());
  snapshot = status(true, operation({ requestId: claim.mock.calls[0].arguments[0].requestId }), 6);
  await act(async () => t.mock.timers.tick(4_000));
  await act(async () => response.reject(new TarotApiError('Too many requests.', 429, Date.now() + 60_000)));
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(view.result.current.recipientError, null);
  assert.ok(window.sessionStorage.getItem(key));
});

test('a slow finalized-history read does not block live reorg detection or overlap another history read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  window.sessionStorage.setItem(key, JSON.stringify({ requestId, recipient: owner, rejected: 'retry' }));
  let snapshot = status(true, null, 6);
  const history = Promise.withResolvers<TarotStatus>();
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => input.requestId ? history.promise : snapshot);
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not replay a rejected request'); });
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => t.mock.timers.tick(4_000));
  const historyCall = reads.mock.calls.find(call => call.arguments[0].requestId);
  assert.equal(historyCall?.arguments[0].includeFinalized, true);
  const before = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(reads.mock.callCount() > before);
  assert.equal(reads.mock.calls.filter(call => call.arguments[0].requestId).length, 1);
  snapshot = status(false, null, 7);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.recipientForm, true);
  await act(async () => history.resolve({ ...status(true, null, 6), finalizedState: {
    blockNumber: 6, blockHash: status(true, null, 6).blockHash, timestamp: 2_000_000_000, claimed: true,
  } }));
  assert.equal(view.result.current.status?.claimed, false);
  assert.ok(window.sessionStorage.getItem(key));
  assert.equal(claim.mock.callCount(), 0);
});

for (const kind of ['recipient', 'sponsorship'] as const) {
  test(`a late unsigned ${kind} rejection retains observation and restores the correct retry after reload and reorg`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    let snapshot = status();
    mock.method(tarotApi, 'status', async () => snapshot);
    const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
    let calls = 0;
    const claim = mock.method(tarotApi, 'claim', async (input: TarotClaimRequest) => ++calls === 1 ? response.promise : {
      tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: operation({ requestId: input.requestId }),
    });
    const first = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    await act(async () => first.result.current.claim());
    await act(async () => first.result.current.setRecipient(owner));
    await act(async () => first.result.current.submitRecipient());
    const originalId = claim.mock.calls[0].arguments[0].requestId;
    snapshot = status(true, null, 6);
    await act(async () => t.mock.timers.tick(4_000));
    const failure = kind === 'recipient' ? new TarotApiError('Recipient rejected.', 400, null, false, 'recipient', false)
      : new TarotApiError('Sponsorship exhausted.', 409, null, false, null, false, true);
    await act(async () => response.reject(failure));
    assert.equal(first.result.current.status?.claimed, true);
    assert.equal(first.result.current.pending, false);
    const saved = window.sessionStorage.getItem(key)!;
    assert.equal(JSON.parse(saved).rejected, kind === 'recipient' ? 'retry' : 'wallet');
    first.unmount();
    dom.window.close();
    ({ dom } = setupFrontendDom());
    window.sessionStorage.setItem(key, saved);
    const view = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(claim.mock.callCount(), 1);
    snapshot = status(false, null, 7);
    await act(async () => t.mock.timers.tick(4_000));
    assert.equal(view.result.current.status?.claimed, false);
    assert.equal(view.result.current.pending, false);
    assert.equal(view.result.current.recipientForm, kind === 'recipient');
    assert.equal(claim.mock.callCount(), 1);
    if (kind === 'recipient') {
      const edited = '0x3333333333333333333333333333333333333333';
      await act(async () => view.result.current.setRecipient(edited));
      await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
      assert.equal(view.result.current.recipient, edited);
      await act(async () => view.result.current.submitRecipient());
      assert.equal(claim.mock.callCount(), 2);
      assert.notEqual(claim.mock.calls[1].arguments[0].requestId, originalId);
      assert.equal(claim.mock.calls[1].arguments[0].recipient, edited);
    } else {
      await act(async () => view.result.current.claim());
      assert.match(view.result.current.recipientError ?? '', /Connect an Ethereum wallet/);
      assert.equal(view.result.current.recipientForm, false);
      assert.equal(claim.mock.callCount(), 1);
    }
  });
}

test('a late unsigned rejection continues observation until finalized card success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = status();
  let finalized = false;
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => ({ ...snapshot,
    ...(input.includeFinalized && finalized ? { finalizedState: {
      blockNumber: 6, blockHash: snapshot.blockHash, timestamp: 2_000_000_000, claimed: true,
    } } : {}) }));
  const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
  const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  await act(async () => view.result.current.setRecipient(owner));
  await act(async () => view.result.current.submitRecipient());
  snapshot = status(true, null, 6);
  await act(async () => t.mock.timers.tick(4_000));
  await act(async () => response.reject(new TarotApiError('Not admitted.', 503, null, false, null, false)));
  const before = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(reads.mock.callCount() > before);
  assert.ok(window.sessionStorage.getItem(key));
  finalized = true;
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(key), null);
  const settled = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), settled);
  assert.equal(claim.mock.callCount(), 1);
});

for (const code of [401, 403, 429]) {
  test(`late unsigned ${code} rejection preserves observation without hiding access policy`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    let snapshot = status();
    const refresh = mock.fn(async () => snapshot);
    const reportError = mock.fn();
    const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
    const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
    const view = renderHook(({ current }) => useTarotBackendClaim({ request, status: current, wallet: wallet(), suspended: false,
      blocked: false, refreshing: false, refresh, reportError }), { initialProps: { current: snapshot } });
    await act(async () => undefined);
    await act(async () => view.result.current.claim(() => {}));
    await act(async () => view.result.current.setRecipient(owner));
    await act(async () => view.result.current.submitRecipient());
    snapshot = status(true, null, 6);
    await act(async () => view.rerender({ current: snapshot }));
    await act(async () => response.reject(new TarotApiError('Access policy applies.', code,
      code === 429 ? Date.now() + 60_000 : null, code === 401, null, false)));
    assert.equal(view.result.current.pending, false);
    assert.equal(view.result.current.error, null);
    assert.equal(reportError.mock.callCount(), 1);
    assert.equal((reportError.mock.calls[0].arguments[0] as InstanceType<typeof TarotApiError>).status, code);
    assert.equal(JSON.parse(window.sessionStorage.getItem(key)!).rejected, 'retry');
    if (code === 429) {
      const before = refresh.mock.callCount();
      await act(async () => t.mock.timers.tick(4_000));
      assert.equal(refresh.mock.callCount(), before + 1);
    }
    assert.equal(claim.mock.callCount(), 1);
  });
}

test('legacy three-confirmation success clears an unsigned intent and sends no observation flags', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  window.sessionStorage.setItem(key, JSON.stringify({ requestId, recipient: owner }));
  const reads = mock.method(tarotApi, 'status', async (_input: TarotStatusRequest) => ({
    ...status(true, null, 6), config: { ...config, confirmationBlocks: 3 },
  }));
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(window.sessionStorage.getItem(key), null);
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(reads.mock.calls[0].arguments[0], request);
});

test('same-batch onchain success and unsigned POST rejection retain the sole observer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  const live = Promise.withResolvers<TarotStatus>();
  const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
  let reads = 0;
  let snapshot = status();
  const service = mock.method(tarotApi, 'status', async () => ++reads === 2 ? live.promise : snapshot);
  mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  await act(async () => view.result.current.setRecipient(owner));
  await act(async () => view.result.current.submitRecipient());
  await act(async () => t.mock.timers.tick(4_000));
  snapshot = status(true, null, 6);
  await act(async () => {
    live.resolve(snapshot);
    response.reject(new TarotApiError('Recipient rejected.', 400, null, false, 'recipient', false));
  });
  assert.equal(view.result.current.status?.claimed, true);
  assert.equal(JSON.parse(window.sessionStorage.getItem(key)!).rejected, 'retry');
  const before = service.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(service.mock.callCount() > before);
});

test('an unsigned relayer failure cannot finalize another wallet’s one-confirmation success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = status();
  let finalized = false;
  const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => ({ ...snapshot,
    ...(input.includeFinalized && finalized ? { finalizedState: {
      blockNumber: snapshot.observedBlock, blockHash: snapshot.blockHash, timestamp: 2_000_000_000, claimed: true,
    } } : {}) }));
  const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => response.promise);
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  await act(async () => view.result.current.claim());
  await act(async () => view.result.current.setRecipient(owner));
  await act(async () => view.result.current.submitRecipient());
  const submittedId = claim.mock.calls[0].arguments[0].requestId;
  snapshot = status(true, operation({ requestId: submittedId, transactionHash: null, state: 'submitting' }), 6);
  await act(async () => t.mock.timers.tick(4_000));
  const failed = operation({ requestId: submittedId, transactionHash: null, state: 'failed', revision: 2, finalized: true,
    error: 'Already claimed.' });
  snapshot = status(true, failed, 6);
  await act(async () => response.resolve({ tokenId: 1, receiptTokenId: tarotReceiptTokenId(1), backendClaim: failed }));
  assert.equal(view.result.current.status?.claimed, true);
  assert.ok(window.sessionStorage.getItem(key));
  const before = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(reads.mock.callCount() > before);
  assert.ok(reads.mock.calls.some(call => call.arguments[0].requestId === submittedId && call.arguments[0].includeFinalized));
  snapshot = status(false, failed, 7);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.recipientForm, true);
  snapshot = status(true, failed, 8);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  finalized = true;
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(window.sessionStorage.getItem(key), null);
  const settled = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), settled);
  assert.equal(claim.mock.callCount(), 1);
});

test('a finalized signed failure preserves another wallet’s provisional claim through reload and reorg', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
  let snapshot = status(true, operation({ revision: 4 }), 200);
  let finalized = false;
  let heldHistory: ReturnType<typeof Promise.withResolvers<TarotStatus>> | null = null;
  let heldLive: ReturnType<typeof Promise.withResolvers<TarotStatus>> | null = null;
  const reads = mock.method(tarotApi, 'status', async (input: TarotStatusRequest) => {
    if (input.requestId && heldHistory) return heldHistory.promise;
    if (!input.requestId && heldLive) return heldLive.promise;
    const blockNumber = finalized ? snapshot.observedBlock : 199;
    return { ...snapshot, ...(input.includeFinalized ? { finalizedState: {
      blockNumber, blockHash: status(false, null, blockNumber).blockHash,
      timestamp: 2_000_000_000, claimed: finalized,
    } } : {}) };
  });
  const claim = mock.method(tarotApi, 'claim', async () => { throw new Error('Must not sponsor again'); });
  const first = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  const failed = operation({ state: 'failed', revision: 5, finalized: true });
  snapshot = status(true, failed, 201);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(first.result.current.status?.claimed, true);
  assert.equal(first.result.current.pending, false);
  const saved = window.sessionStorage.getItem(key);
  assert.ok(saved);
  first.unmount();
  dom.window.close();
  ({ dom } = setupFrontendDom());
  window.sessionStorage.setItem(key, saved);
  const view = renderHook(() => useTarotClaim(request, wallet()));
  await act(async () => undefined);
  const before = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(4_000));
  assert.ok(reads.mock.callCount() > before);
  assert.ok(reads.mock.calls.some(call => call.arguments[0].requestId === requestId && call.arguments[0].includeFinalized));
  assert.ok(window.sessionStorage.getItem(key));
  snapshot = status(false, failed, 202);
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, false);
  assert.equal(view.result.current.pending, false);
  assert.equal(view.result.current.recipientForm, false);
  await act(async () => view.result.current.claim());
  assert.match(view.result.current.recipientError ?? '', /Connect an Ethereum wallet/);
  await act(async () => view.result.current.submitRecipient());
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(claim.mock.callCount(), 0);
  snapshot = status(true, failed, 203);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(view.result.current.status?.claimed, true);
  assert.ok(window.sessionStorage.getItem(key));
  finalized = true;
  heldHistory = Promise.withResolvers<TarotStatus>();
  await act(async () => t.mock.timers.tick(4_000));
  assert.equal(reads.mock.calls.at(-1)!.arguments[0].requestId, requestId);
  heldLive = Promise.withResolvers<TarotStatus>();
  const beforeLateRead = reads.mock.callCount();
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(reads.mock.callCount(), beforeLateRead + 1);
  await act(async () => heldHistory!.resolve({ ...snapshot, finalizedState: {
    blockNumber: snapshot.observedBlock, blockHash: snapshot.blockHash, timestamp: 2_000_000_000, claimed: true,
  } }));
  assert.equal(window.sessionStorage.getItem(key), null);
  await act(async () => heldLive!.resolve(snapshot));
  heldHistory = null;
  heldLive = null;
  assert.equal(window.sessionStorage.getItem(key), null);
  const settled = reads.mock.callCount();
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads.mock.callCount(), settled);
  assert.equal(claim.mock.callCount(), 0);
});

for (const overlapping of [false, true]) {
  test(`recipient rejection survives ${overlapping ? 'an overlapping status response' : 'a focus refresh'} until edited or retried`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000_000_000 });
    const live = Promise.withResolvers<TarotStatus>();
    const response = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
    let reads = 0;
    mock.method(tarotApi, 'status', async () => overlapping && ++reads === 2 ? live.promise : status());
    const retry = Promise.withResolvers<Awaited<ReturnType<typeof tarotApi.claim>>>();
    let submissions = 0;
    const claim = mock.method(tarotApi, 'claim', (_input: TarotClaimRequest) => ++submissions === 1 ? response.promise : retry.promise);
    const view = renderHook(() => useTarotClaim(request, wallet()));
    await act(async () => undefined);
    await act(async () => view.result.current.claim());
    await act(async () => view.result.current.setRecipient('missing.eth'));
    await act(async () => view.result.current.submitRecipient());
    if (overlapping) await act(async () => t.mock.timers.tick(4_000));
    const message = 'ENS recipient has no Ethereum address.';
    await act(async () => {
      response.reject(new TarotApiError(message, 400, null, false, 'recipient', false));
      if (overlapping) live.resolve(status());
    });
    assert.equal(view.result.current.recipientForm, true);
    assert.equal(view.result.current.recipientError, message);
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(view.result.current.recipientError, message);
    if (!overlapping) {
      await act(async () => view.result.current.setRecipient(owner));
      assert.equal(view.result.current.recipientError, null);
      await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
      assert.equal(view.result.current.recipientError, null);
      assert.equal(view.result.current.recipient, owner);
    }
    await act(async () => view.result.current.submitRecipient());
    assert.equal(claim.mock.callCount(), 2);
    assert.notEqual(claim.mock.calls[0].arguments[0].requestId, claim.mock.calls[1].arguments[0].requestId);
    assert.equal(view.result.current.recipientError, null);
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    assert.equal(view.result.current.recipientError, null);
  });
}
