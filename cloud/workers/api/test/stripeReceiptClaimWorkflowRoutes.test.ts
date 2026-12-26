import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import bs58 from 'bs58';
import { STRIPE_CHECKOUT_RETRY_HEADER } from '../../../../shared/contracts.ts';
import { STRIPE_RECEIPT_CLAIM_REQUEST_HEADER } from '../../../../shared/stripeReceiptClaimWorkflow.ts';
import { RequestIdentityError } from '../src/requestIdentity.ts';
import { commerceKeys, D1CommerceRepository, type CommerceDocumentData } from '../src/commerceRepository.ts';
import { runtimeForDrop } from '../src/stripeReceiptClaimOnchain.ts';
import {
  handleStripeReceiptClaimWorkflowStart,
  handleStripeReceiptClaimWorkflowStatus,
} from '../src/stripeReceiptClaimWorkflowRoutes.ts';
import { reserveReceiptClaimWorkflow } from '../src/stripeReceiptClaimWorkflowStore.ts';
import { ReceiptClaimWorkflowRecoveryPending } from '../src/stripeReceiptClaimWorkflowDispatch.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import {
  RECEIPT_OPERATION_ID, RECEIPT_REQUEST_ID, RECEIPT_RECIPIENT, RECEIPT_RESULT, receiptWorkflowSnapshot, receiptWorkflowSubmission,
} from './stripeReceiptClaimWorkflowFixtures.ts';

function request(body: unknown, options: { requestId?: string; signal?: AbortSignal } = {}) {
  return new Request('https://api.mons.shop/receipts/stripe/claim/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(options.requestId ? { [STRIPE_RECEIPT_CLAIM_REQUEST_HEADER]: options.requestId } : {}) },
    body: JSON.stringify(body), signal: options.signal,
  });
}

const body = { code: 'ABCDEF-1234567890', recipient: RECEIPT_RECIPIENT };
const env = { COMMERCE_DB: {}, STRIPE_RECEIPT_CLAIM_ADMISSION_ENABLED: 'false' } as Env;

function harness() {
  const snapshot = receiptWorkflowSnapshot();
  const reservations: Array<Parameters<typeof reserveReceiptClaimWorkflow>[4]> = [];
  let ensured = 0;
  const dependencies = {
    verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: 'anon' }),
    reserve: async (...args: Parameters<typeof reserveReceiptClaimWorkflow>) => {
      reservations.push(args[4]); return { status: 'pending' as const, snapshot: structuredClone(snapshot) };
    },
    load: async () => structuredClone(snapshot),
    ensure: async (_env: Env, value: typeof snapshot, _signal: AbortSignal, requestId?: string) => {
      ensured += 1; assert.equal(requestId, reservations.at(-1)?.requestId); return value;
    },
  };
  return { snapshot, dependencies, reservations, ensured: () => ensured };
}

test('start returns durable operation immediately and passes admission and replay identity to reservation', async (t) => {
  const fixture = harness();
  const result = await handleStripeReceiptClaimWorkflowStart(request(body, { requestId: RECEIPT_REQUEST_ID }),
    { ...env, HELIUS_API_KEY: ' test-key ' }, {}, fixture.dependencies);
  assert.equal(result.response.status, 202);
  assert.deepEqual(await result.response.json(), { accepted: true, operationId: RECEIPT_OPERATION_ID, status: 'pending', retryAfterMs: 2000 });
  const provider = fixture.reservations[0]?.provider;
  assert.deepEqual(fixture.reservations, [{ allowNew: false, requestId: RECEIPT_REQUEST_ID, provider }]);
  assert.equal(provider?.apiKey, 'test-key');
  const fetched = new Response('provider response');
  const providerFetch = t.mock.method(globalThis, 'fetch', async () => fetched);
  assert.equal(await provider?.providerFetch('https://provider.example', { method: 'POST' }), fetched);
  assert.deepEqual(providerFetch.mock.calls[0]?.arguments, ['https://provider.example', { method: 'POST' }]);
  assert.ok(provider?.signal instanceof AbortSignal);
  assert.equal(fixture.ensured(), 1);
});

test('start requires an invocation id while status requires the complete code and recipient proof', async () => {
  const fixture = harness();
  const invalid = await handleStripeReceiptClaimWorkflowStart(request(body), env, {}, fixture.dependencies);
  assert.equal(invalid.response.status, 400);
  const forbidden = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, code: 'ZZZZZZ-1234567890', operationId: RECEIPT_OPERATION_ID }), env, {}, fixture.dependencies);
  assert.equal(forbidden.response.status, 404);
  const wrongRecipient = await handleStripeReceiptClaimWorkflowStatus(request({
    ...body, recipient: 'So11111111111111111111111111111111111111112', operationId: RECEIPT_OPERATION_ID,
  }), env, {}, fixture.dependencies);
  assert.equal(wrongRecipient.response.status, 404);
  const missing = await handleStripeReceiptClaimWorkflowStatus(request({ operationId: RECEIPT_OPERATION_ID }), env, {}, fixture.dependencies);
  assert.equal(missing.response.status, 400);
  assert.equal(fixture.ensured(), 0);
});

test('status rejects a pending response for another operation and retains same-operation recovery', async () => {
  const fixture = harness();
  fixture.snapshot.operation.operationId = `src-v1-${RECEIPT_REQUEST_ID}`;
  const { response } = await handleStripeReceiptClaimWorkflowStatus(
    request({ ...body, operationId: RECEIPT_OPERATION_ID }), env, {}, fixture.dependencies,
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), 'same-operation');
  assert.equal((await response.text()).includes(fixture.snapshot.operation.operationId), false);
  assert.equal(fixture.ensured(), 0);
});

test('status is read-only and remains available while new admissions are disabled', async () => {
  const fixture = harness();
  const pending = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, operationId: RECEIPT_OPERATION_ID }), env, {}, fixture.dependencies);
  assert.equal(pending.response.status, 202);
  fixture.snapshot.operation.phase = 'complete'; fixture.snapshot.operation.result = RECEIPT_RESULT;
  const complete = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, operationId: RECEIPT_OPERATION_ID }), env, {}, fixture.dependencies);
  assert.equal(complete.response.status, 200);
  assert.deepEqual(await complete.response.json(), RECEIPT_RESULT);
  assert.equal(fixture.ensured(), 0);
  assert.deepEqual(fixture.reservations, []);
});

async function replayCompletedClaim(
  t: TestContext, fields: CommerceDocumentData, result: CommerceDocumentData, submission?: CommerceDocumentData,
  claim: CommerceDocumentData = {},
) {
  const fixture = createCommerceD1Harness();
  t.after(() => fixture.database.close());
  const key = commerceKeys.claimCode(body.code);
  const { operation } = receiptWorkflowSnapshot();
  seedCommerceDocument(fixture, { key, data: {
    namespace: 'stripe_receipt_v1', dropId: operation.claim.dropId, deliveryId: operation.claim.deliveryId,
    boxId: operation.claim.boxId, status: 'claimed', recipient: operation.recipient, ...fields,
    receiptClaimWorkflowV1: {
      ...operation, claim: { ...operation.claim, orderIrlClaims: [], ...claim }, phase: 'complete', result,
      ...(submission ? { submission } : {}),
    },
  } });
  const repository = new D1CommerceRepository(fixture.db);
  const stored = await repository.get(key);
  const bindings = { ...env, COMMERCE_DB: fixture.db };
  const overrides = { verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: 'anon' }) };
  const start = await handleStripeReceiptClaimWorkflowStart(request(body, { requestId: RECEIPT_REQUEST_ID }), bindings, {}, overrides);
  const status = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, operationId: operation.operationId }), bindings, {}, overrides);
  assert.deepEqual(await repository.get(key), stored);
  return [start.response, status.response];
}

async function assertRejectedReplay(responses: Response[]) {
  for (const response of responses) {
    assert.equal(response.status, 409);
    assert.partialDeepStrictEqual(await response.json(), { ok: false, error: { code: 'failed-precondition' } });
  }
}

const legacyResult = { processed: true, dropId: 'card_nft_2', deliveryId: 1, receiptKind: 'box', receiptsTransferred: 1 };

test('malformed completed claim details stop retries on start and status without exposing stored data', async t => {
  const responses = await replayCompletedClaim(t, {}, { ...legacyResult, receiptTxs: ['invalid-saved-signature'] });
  for (const response of responses) {
    assert.equal(response.status, 409);
    assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: { code: 'failed-precondition', message: 'We could not verify the completed receipt claim details. Please contact support.' },
    });
  }
});

test('start and status recover only missing legacy receipt signatures without rewriting the claim', async (t) => {
  const previous = bs58.encode(new Uint8Array(64).fill(1));
  const rejected = bs58.encode(new Uint8Array(64).fill(2));
  const current = bs58.encode(new Uint8Array(64).fill(3));
  for (const { receiptTxs, submissionStatus, saved, expected } of [
    { receiptTxs: [], expected: [] },
    { receiptTxs: [previous, rejected], expected: [previous] },
    { receiptTxs: [previous], submissionStatus: 'confirmed', expected: [previous, current] },
    { receiptTxs: [current], submissionStatus: 'confirmed', expected: [current] },
    { receiptTxs: [previous, current], submissionStatus: 'not_landed', expected: [previous] },
    { receiptTxs: [], submissionStatus: 'prepared', expected: [] },
    { receiptTxs: [previous], submissionStatus: 'confirmed', saved: [], expected: [] },
    { receiptTxs: [], submissionStatus: 'confirmed', saved: [previous], expected: [previous] },
  ]) {
    const result = { ...legacyResult, ...(saved ? { receiptTxs: saved } : {}) };
    const responses = await replayCompletedClaim(t, {
      receiptTxs,
      receiptTxSubmissions: [{ signature: rejected, status: 'not_landed', submittedAtMs: 1, lastValidBlockHeight: 1 }],
    }, result, submissionStatus ? { ...receiptWorkflowSubmission(), signature: current, status: submissionStatus } : undefined);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ...result, receiptTxs: expected });
    }
  }
});

test('start and status reject inconsistent claim identities with or without saved receipt signatures', async (t) => {
  const receiptTxs = [bs58.encode(new Uint8Array(64).fill(1))];
  const submission = receiptWorkflowSubmission();
  for (const [name, fields, result, attempt] of [
    ['claim code', { code: 'ZZZZZZ-1234567890' }, legacyResult],
    ['invalid claim code', { code: 123 }, legacyResult],
    ['saved claim code', { code: 'ZZZZZZ-1234567890' }, { ...legacyResult, receiptTxs }],
    ['claim delivery', { deliveryId: 2 }, legacyResult],
    ['claim drop', { dropId: 'clear_cards_devnet_v2' }, legacyResult],
    ['claim box', { boxId: 2 }, legacyResult],
    ['claim recipient', { recipient: 'So11111111111111111111111111111111111111112' }, legacyResult],
    ['result delivery', {}, { ...legacyResult, deliveryId: 2 }],
    ['result drop', {}, { ...legacyResult, dropId: 'clear_cards_devnet_v2' }],
    ['saved result delivery', {}, { ...legacyResult, deliveryId: 2, receiptTxs }],
    ['saved result drop', {}, { ...legacyResult, dropId: 'clear_cards_devnet_v2', receiptTxs }],
    ['confirmed submission drop', {}, legacyResult, {
      ...submission, status: 'confirmed', target: { ...submission.target, dropId: 'clear_cards_devnet_v2' },
    }],
  ] as const) {
    await t.test(name, async (t) => {
      const responses = await replayCompletedClaim(t, { receiptTxs, ...fields }, result, attempt);
      await assertRejectedReplay(responses);
    });
  }
});

test('start and status only recover signatures for the saved receipt target', async (t) => {
  const signature = bs58.encode(new Uint8Array(64).fill(1));
  const submission = { ...receiptWorkflowSubmission(), signature, status: 'confirmed' };
  const receiptAssetId = bs58.encode(new Uint8Array(32).fill(2));
  const otherAsset = bs58.encode(new Uint8Array(32).fill(3));
  const direct = { receiptAssetId, figureId: 1 };
  const directClaim = { directFigureReceipt: direct };
  const directTarget = { ...submission.target, flow: 'direct_figure', receiptAssetId, figureIds: [1] };
  const directResult = { ...legacyResult, receiptKind: 'figure' };
  const legacyClaim = { orderIrlClaims: [{ boxId: 1, boxAssetId: receiptAssetId }] };
  const legacyTarget = { ...submission.target, receiptAssetId };
  const legacyAssetResult = { ...legacyResult, receiptAssetIds: [receiptAssetId] };
  const packClaim = { orderIrlClaims: [
    { boxId: 2, boxAssetId: otherAsset, dudeIds: [4, 5, 6] },
    { boxId: 1, boxAssetId: receiptAssetId, dudeIds: [1, 2, 3] },
  ] };
  const packTarget = { ...submission.target, flow: 'openable_pack', receiptAssetId, figureIds: [1, 2, 3] };
  const packResult = { ...directResult, receiptsTransferred: 3 };
  const assignedResult = { ...packResult, figureIds: packTarget.figureIds };
  const fields = { code: ` ${body.code.toLowerCase()} ` };
  const previous = { receiptTxs: [signature] };
  for (const [claim, result, target, record] of [
    [directClaim, directResult, directTarget, {}],
    [directClaim, directResult, directTarget, { receiptKind: 'figure', receiptAssetId }],
    [directClaim, directResult, directTarget, { ...direct, receiptKind: 'figure' }],
    [legacyClaim, legacyResult, legacyTarget, {}],
    [legacyClaim, legacyAssetResult, legacyTarget, {}],
    [legacyClaim, legacyAssetResult, undefined, previous],
    [packClaim, packResult, packTarget, { boxAssetId: receiptAssetId, dudeIds: packTarget.figureIds, figureIds: packTarget.figureIds }],
    [packClaim, assignedResult, undefined, { ...previous, boxAssetId: receiptAssetId, dudeIds: packTarget.figureIds }],
  ] as const) {
    const responses = await replayCompletedClaim(t, { ...fields, ...record }, result, target && { ...submission, target }, claim);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ...result, receiptTxs: [signature] });
    }
  }
  const invalid: Array<[string, CommerceDocumentData, CommerceDocumentData, CommerceDocumentData | undefined, CommerceDocumentData?]> = [
    ['direct asset', directClaim, directResult, { ...directTarget, receiptAssetId: otherAsset }],
    ['direct figure', directClaim, directResult, { ...directTarget, figureIds: [2] }],
    ['direct flow', directClaim, directResult, { ...directTarget, flow: 'openable_pack' }],
    ['direct result', directClaim, { ...directResult, receiptAssetIds: [otherAsset] }, directTarget],
    ['claim asset', directClaim, directResult, directTarget, { receiptKind: 'figure', figureId: 1, receiptAssetId: otherAsset }],
    ['claim kind', directClaim, directResult, directTarget, { receiptKind: 'box' }],
    ['claim asset without kind', directClaim, directResult, directTarget, { receiptAssetId: otherAsset }],
    ['claim figure', directClaim, directResult, directTarget, { receiptKind: 'figure', figureId: 2, receiptAssetId }],
    ['legacy pack asset', legacyClaim, legacyResult, { ...legacyTarget, receiptAssetId: otherAsset }],
    ['legacy pack result', legacyClaim, { ...legacyResult, receiptAssetIds: [otherAsset] }, legacyTarget],
    ['legacy pack result without submission', legacyClaim, { ...legacyResult, receiptAssetIds: [otherAsset] }, undefined],
    ['missing pack assignment', { orderIrlClaims: [] }, packResult, packTarget],
    ['redirected order path', { orderPath: 'drops/card_nft_2/deliveryOrders/2' }, legacyResult, legacyTarget],
    ['pack asset', packClaim, packResult, { ...packTarget, receiptAssetId: otherAsset }],
    ['claim pack asset', packClaim, packResult, packTarget, { boxAssetId: otherAsset }],
    ['claim pack assignment', packClaim, packResult, packTarget, { dudeIds: [4, 5, 6] }],
    ['claim pack figures', packClaim, packResult, packTarget, { figureIds: [4, 5, 6] }],
    ['pack figures', packClaim, packResult, { ...packTarget, figureIds: [4, 5, 6] }],
    ['pack result', packClaim, { ...packResult, figureIds: [4, 5, 6] }, packTarget],
    ['pack result assets', packClaim, { ...assignedResult, receiptAssetIds: [otherAsset] }, packTarget],
    ['pack result assets with saved signatures', packClaim, { ...assignedResult, ...previous, receiptAssetIds: [otherAsset] }, packTarget],
    ['pack result assets without submission', packClaim, { ...assignedResult, receiptAssetIds: [otherAsset] }, undefined],
    ['pack result figures without submission', packClaim, { ...packResult, figureIds: [4, 5, 6] }, undefined],
    ['pack result count without submission', packClaim, { ...packResult, receiptsTransferred: 2 }, undefined],
    ['assigned pack returned as a box without submission', packClaim, legacyAssetResult, undefined],
    ['claim pack asset without submission', packClaim, packResult, undefined, { boxAssetId: otherAsset }],
    ['claim pack assignment without submission', packClaim, packResult, undefined, { dudeIds: [4, 5, 6] }],
    ['claim pack figures without submission', packClaim, packResult, undefined, { figureIds: [4, 5, 6] }],
    ['pack flow', packClaim, packResult, { ...packTarget, flow: 'direct_figure' }],
  ];
  for (const [name, claim, result, target, record] of invalid) {
    await t.test(name, async (t) => {
      const responses = await replayCompletedClaim(t, { ...fields, ...record }, result, target && { ...submission, target }, claim);
      await assertRejectedReplay(responses);
    });
  }
});

test('terminal retryable failures stop polling, infrastructure failures retry the same operation', async () => {
  const fixture = harness();
  fixture.snapshot.operation.phase = 'manual_review';
  fixture.snapshot.operation.error = { code: 'unavailable', message: 'Retry with the same receiver.', retryable: true };
  const terminal = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, operationId: RECEIPT_OPERATION_ID }), env, {}, fixture.dependencies);
  assert.equal(terminal.response.status, 503);
  assert.equal(terminal.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
  const transient = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, operationId: RECEIPT_OPERATION_ID }), env, {}, {
    ...fixture.dependencies, load: async () => { throw new Error('D1 temporarily offline'); },
  });
  assert.equal(transient.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), 'same-operation');
});

test('status requires authentication before it reads an operation', async () => {
  const fixture = harness();
  let loads = 0;
  const response = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, operationId: RECEIPT_OPERATION_ID }), env, {}, {
    ...fixture.dependencies,
    verifyIdentity: async () => { throw new RequestIdentityError('invalid-token'); },
    load: async () => { loads += 1; return fixture.snapshot; },
  });
  assert.equal(response.response.status, 401);
  assert.equal(loads, 0);
});

test('disconnect after reservation leaves accepted work owned by the Workflow', async () => {
  const fixture = harness();
  const controller = new AbortController();
  await assert.rejects(handleStripeReceiptClaimWorkflowStart(request(body, {
    requestId: RECEIPT_REQUEST_ID, signal: controller.signal,
  }), env, {}, {
    ...fixture.dependencies, ensure: async () => { controller.abort(new Error('disconnected')); throw controller.signal.reason; },
  }), /disconnected/);
  assert.equal(fixture.reservations.length, 1);
  assert.equal(fixture.snapshot.operation.phase, 'pending');
});

test('short status deadlines return even when D1 ignores the AbortSignal', async () => {
  const fixture = harness();
  const response = await handleStripeReceiptClaimWorkflowStatus(request({ ...body, operationId: RECEIPT_OPERATION_ID }), env, {}, {
    ...fixture.dependencies, httpTimeoutMs: 5, load: () => new Promise(() => undefined),
  });
  assert.equal(response.response.status, 504);
  assert.equal(response.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), 'same-operation');
});

test('short start deadlines return when reservation acknowledgement stalls', async () => {
  const fixture = harness();
  const response = await handleStripeReceiptClaimWorkflowStart(request(body, { requestId: RECEIPT_REQUEST_ID }), env, {}, {
    ...fixture.dependencies, httpTimeoutMs: 5, reserve: () => new Promise(() => undefined),
  });
  assert.equal(response.response.status, 504);
  assert.equal(response.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), 'same-operation');
});

for (const [mode, handle] of [
  ['start', handleStripeReceiptClaimWorkflowStart],
] as const) {
  for (const stalled of ['proof', 'assignment'] as const) {
    test(`${mode} returns completed legacy claims when optional ${stalled} enrichment stalls`, async (t) => {
      const fixture = createCommerceD1Harness();
      t.after(() => fixture.database.close());
      const claimKey = commerceKeys.claimCode(body.code);
      seedCommerceDocument(fixture, { key: claimKey, data: {
        namespace: 'stripe_receipt_v1', code: body.code, dropId: 'card_nft_2', deliveryId: 1,
        boxId: 16, status: 'claimed', recipient: RECEIPT_RECIPIENT, receiptTxs: RECEIPT_RESULT.receiptTxs,
      } });
      seedCommerceDocument(fixture, { key: commerceKeys.deliveryOrder('card_nft_2', '1'), data: {
        dropId: 'card_nft_2', deliveryId: 1,
        irlClaims: [{ boxId: 16, boxAssetId: 'pack-asset', dudeIds: [46, 47, 48] }],
      } });
      const repository = new D1CommerceRepository(fixture.db);
      const stored = await repository.get(claimKey);
      const runtime = runtimeForDrop('card_nft_2');
      let stalledCalls = 0;
      let ensured = 0;
      let requestSignal: AbortSignal | undefined;
      const response = await handle(request(body, { requestId: RECEIPT_REQUEST_ID }), {
        ...env, COMMERCE_DB: fixture.db, HELIUS_API_KEY: 'test-key',
      }, {}, {
        httpTimeoutMs: 1050,
        verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: 'anon' }),
        ensure: async (_env, snapshot) => { ensured += 1; return snapshot; },
        reserve: async (context, code, recipient, nowMs, options) => {
          requestSignal = context.signal;
          if (stalled === 'assignment') {
            t.mock.method(context.repository, 'get', () => {
              stalledCalls += 1;
              return new Promise(() => undefined);
            });
          }
          return reserveReceiptClaimWorkflow(context, code, recipient, nowMs, {
            ...options,
            provider: { ...options!.provider!, providerFetch: async (_input, init) => {
              const rpc = JSON.parse(String(init?.body)) as { id: string; method: string };
              if (rpc.method === 'getAssetProof') {
                stalledCalls += 1;
                return new Promise(() => undefined);
              }
              assert.equal(rpc.method, 'searchAssets');
              return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
                cursor: 'next', items: [46, 47, 48].map((id) => ({
                  id: `figure-${id}`, ownership: { owner: RECEIPT_RECIPIENT },
                  grouping: [{ group_key: 'collection', group_value: runtime.collectionMint.toBase58() }],
                  content: { json_uri: `${runtime.config.metadataBase}/rf${id}.json` },
                })),
              } });
            } },
          });
        },
      });
      assert.equal(response.response.status, 200);
      assert.deepEqual(await response.response.json(), RECEIPT_RESULT);
      assert.equal(response.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
      assert.ok(stalledCalls > 0);
      assert.equal(requestSignal?.aborted, false);
      assert.equal(ensured, 0);
      assert.deepEqual(await repository.get(claimKey), stored);
    });
  }
}

test('retired instance recovery asks the client to retry the same invocation', async () => {
  const fixture = harness();
  const response = await handleStripeReceiptClaimWorkflowStart(request(body, { requestId: RECEIPT_REQUEST_ID }), env, {}, {
    ...fixture.dependencies, ensure: async () => { throw new ReceiptClaimWorkflowRecoveryPending(); },
  });
  assert.equal(response.response.status, 503);
  assert.equal(response.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), 'same-operation');
});

for (const [mode, handle] of [
  ['start', handleStripeReceiptClaimWorkflowStart],
  ['status', handleStripeReceiptClaimWorkflowStatus],
] as const) {
  const validBody = { ...body, ...(mode === 'status' ? { operationId: RECEIPT_OPERATION_ID } : {}) };

  test(`receipt ${mode} rejects methods before authentication or database work`, async () => {
    const response = await handle(new Request(`https://api.mons.shop/receipts/stripe/claim/${mode}`), env, {}, {
      nowMs: () => assert.fail('Rejected methods must not read the authentication clock'),
      verifyIdentity: async () => assert.fail('Rejected methods must not authenticate'),
      reserve: async () => assert.fail('Rejected methods must not reserve claims'),
      load: async () => assert.fail('Rejected methods must not read claims'),
    });
    assert.equal(response.response.status, 405);
    assert.equal(response.response.headers.get('Allow'), 'POST, OPTIONS');
    assert.equal(response.authOutcome, 'rejected');
    assert.deepEqual(response.metrics, { upstreamCalls: 0, providerDurationMs: 0 });
  });

  test(`receipt ${mode} rejects malformed and nonexact input before authentication`, async () => {
    for (const [raw, contentType] of [
      ['{', 'application/json'],
      [JSON.stringify({ ...validBody, extra: true }), 'application/json'],
      [JSON.stringify({ code: body.code }), 'application/json'],
      [' '.repeat(1025), 'application/json'],
      [JSON.stringify(validBody), 'text/plain'],
    ]) {
      let authentications = 0;
      const response = await handle(new Request(`https://api.mons.shop/receipts/stripe/claim/${mode}`, {
        method: 'POST', headers: { 'Content-Type': contentType }, body: raw,
      }), env, {}, {
        verifyIdentity: async () => { authentications += 1; throw new RequestIdentityError('invalid-token'); },
        reserve: async () => assert.fail('Invalid requests must not reserve claims'),
        load: async () => assert.fail('Invalid requests must not read claims'),
      });
      assert.equal(response.response.status, 400);
      assert.equal(response.outcome, 'invalid-argument');
      assert.equal(response.response.headers.get('Timing-Allow-Origin'), '*');
      assert.equal(response.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
      assert.equal(authentications, 0);
    }
  });

  test(`receipt ${mode} validates claim identity before database work`, async () => {
    for (const invalid of [{ ...validBody, code: 'not-a-code' }, { ...validBody, recipient: '0'.repeat(44) }]) {
      const response = await handle(request(invalid, { requestId: RECEIPT_REQUEST_ID }), env, {}, {
        verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: 'anon' }),
        reserve: async () => assert.fail('Invalid claim identity must not reserve claims'),
        load: async () => assert.fail('Invalid claim identity must not read claims'),
      });
      assert.equal(response.response.status, 400);
      assert.equal(response.outcome, 'invalid-argument');
      assert.equal(response.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
    }
  });

  test(`receipt ${mode} distinguishes invalid credentials from retryable authentication outages`, async () => {
    for (const kind of ['invalid-token', 'provider-timeout', 'provider-unavailable'] as const) {
      const response = await handle(request(validBody, { requestId: RECEIPT_REQUEST_ID }), env, {}, {
        verifyIdentity: async () => { throw new RequestIdentityError(kind); },
        reserve: async () => assert.fail('Unauthenticated requests must not reserve claims'),
        load: async () => assert.fail('Unauthenticated requests must not read claims'),
      });
      const rejected = kind === 'invalid-token';
      assert.equal(response.response.status, rejected ? 401 : 503);
      assert.equal(response.authOutcome, rejected ? 'rejected' : 'provider-failure');
      assert.equal(response.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), rejected ? null : 'same-operation');
      assert.deepEqual(await response.response.json(), { ok: false, error: {
        code: rejected ? 'unauthenticated' : 'unavailable',
        message: rejected ? 'Authentication is required.' : 'Authentication is temporarily unavailable.',
      } });
    }
  });
}
