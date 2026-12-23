import { z } from 'zod';
import type { ApiRequest, ApiResult } from '../../../../shared/api/contracts.js';
import { preorderRoutes } from '../../../../shared/api/preorders.js';
import { drainReconciliationCandidates } from './reconciliationPass.js';
import {
  reportReconciliationFailure, reconciliationLogger, type ReconciliationOptions, type ReconciliationResult,
} from './reconciliationResult.js';
import {
  getPreorderConfig, isPreorderCardId, PREORDER_RESERVATION_TTL_MS,
  type PreorderConfig, type PreorderRecoveryResponse,
} from '../../../../shared/preorders.js';
import { canonicalWalletAddress } from '../../../../shared/walletLifecycle.js';
import { resolveD1AuthWalletBinding } from './authWalletBindingD1.js';
import { classifyAuthenticatedRequestError, withAuthenticatedRequest } from './authenticatedRequest.js';
import { raceWithSignal, readBoundedRequestJson } from './boundedRequest.js';
import type { DeferredWork } from './deferredWork.js';
import { loadCommerceAuthorityControl } from './commerceRepository.js';
import { ProfileReadError } from './dataAccess.js';
import { apiErrorBody, httpStatusForApiErrorCode, jsonResponse } from './httpResponse.js';
import { MiNoteAuthError, verifyMiNoteSession } from './miNoteAuth.js';
import { assertMiNoteEligibility, loadMiNoteEligibility } from './miNoteEligibility.js';
import type { WorkerDependencies } from './publicRouteSupport.js';
import { PreorderStore, publicPreorder, type PreorderDueCandidate, type StoredPreorder } from './preorderStore.js';
import {
  authorizePreorderTransaction, isPreorderBlockhashValid, preparePreorderTransaction,
  probePreorderTransaction, sendPreorderTransaction,
} from './preorderTransaction.js';
import { RequestIdentityError, requestIdentitySubject, resolveRequestWallet, verifyRequestIdentity, type RequestAuthContext } from './requestIdentity.js';

const idSchema = z.string().min(1).max(80);
const orderSchema = z.object({ preorderId: idSchema, orderId: z.string().uuid() }).strict();
const prepareSchema = z.object({
  preorderId: idSchema, buyer: z.string().min(32).max(44),
  requestId: z.string().uuid(), cardIds: z.array(z.number().refine(isPreorderCardId)).min(1).max(3),
}).strict();
const submitSchema = orderSchema.extend({ transactionBase64: z.string().min(1).max(2000) });
type PreorderPath = (typeof preorderRoutes)[keyof typeof preorderRoutes]['path'];
const requestSchemas = {
  [preorderRoutes.availability.path]: z.object({ preorderId: idSchema }).strict(),
  [preorderRoutes.prepare.path]: prepareSchema,
  [preorderRoutes.submit.path]: submitSchema,
  [preorderRoutes.cancel.path]: orderSchema,
  [preorderRoutes.status.path]: z.union([
    orderSchema.partial({ orderId: true }),
    z.object({
      preorderId: idSchema, includeRecoveries: z.literal(true), recoveryCursor: z.string().min(1).max(256).optional(),
    }).strict(),
  ]),
} satisfies { [P in PreorderPath]: z.ZodType<ApiRequest<P>> };

function isPreorderPath(path: string): path is PreorderPath {
  return Object.hasOwn(requestSchemas, path);
}

type PreorderDependencies = {
  nowMs: () => number;
  providerFetch: typeof fetch;
  timeoutMs: number;
  verifyIdentity: typeof verifyRequestIdentity;
  prepare: typeof preparePreorderTransaction;
  authorize: (args: Parameters<typeof authorizePreorderTransaction>[0]) =>
    ReturnType<typeof authorizePreorderTransaction> | Promise<ReturnType<typeof authorizePreorderTransaction>>;
  probe: typeof probePreorderTransaction;
  send: typeof sendPreorderTransaction;
  blockhashValid: typeof isPreorderBlockhashValid;
  verifyEthereumSession: typeof verifyMiNoteSession;
  eligibility: typeof loadMiNoteEligibility;
  cache: WorkerDependencies['cache'];
  log: WorkerDependencies['log'];
};

const defaults: PreorderDependencies = {
  nowMs: Date.now, providerFetch: (input, init) => fetch(input, init), timeoutMs: 45_000,
  verifyIdentity: verifyRequestIdentity, prepare: preparePreorderTransaction, authorize: authorizePreorderTransaction,
  probe: probePreorderTransaction, send: sendPreorderTransaction, blockhashValid: isPreorderBlockhashValid,
  verifyEthereumSession: verifyMiNoteSession, eligibility: loadMiNoteEligibility, cache: null, log: (entry) => console.log(entry),
};

function collectionConfig(preorderId: string): PreorderConfig {
  const config = getPreorderConfig(preorderId);
  if (!config) {
    throw new ProfileReadError('failed-precondition', 409, 'Preorders are not available for this collection.');
  }
  return config;
}

function enabledConfig(preorderId: string): PreorderConfig {
  const config = collectionConfig(preorderId);
  if (!config.enabled) {
    throw new ProfileReadError('failed-precondition', 409, 'Preorders are not available for this collection.');
  }
  return config;
}

function assertCheckoutEnabled(config: PreorderConfig): void {
  if (!config.checkoutEnabled) {
    throw new ProfileReadError('failed-precondition', 409, 'Preorders are closed for this collection.');
  }
}

function rpcArgs(env: Env, config: PreorderConfig, dependencies: PreorderDependencies, signal: AbortSignal) {
  if (!env.HELIUS_API_KEY) throw new ProfileReadError('unavailable', 503, 'Preorders are temporarily unavailable.');
  return { config, apiKey: env.HELIUS_API_KEY, fetch: dependencies.providerFetch, signal };
}

async function broadcastOrder(
  order: StoredPreorder, args: ReturnType<typeof rpcArgs>, dependencies: PreorderDependencies,
): Promise<void> {
  try { await dependencies.send({ ...args, transactionBase64: order.signedTransaction! }); }
  catch (error) {
    args.signal.throwIfAborted();
    reconciliationLogger((entry) => console.warn(entry))({ event: 'preorder_broadcast_uncertain', orderId: order.orderId,
      error: error instanceof Error ? error.name : 'UnknownError' });
  }
}

async function reconcileOrder(
  order: StoredPreorder, store: PreorderStore, env: Env, dependencies: PreorderDependencies, signal: AbortSignal,
  options: { checkPreparedBlockhash?: boolean; rebroadcast?: boolean } = {},
): Promise<StoredPreorder> {
  if (order.status === 'prepared' && order.expiresAtMs <= dependencies.nowMs()) {
    return store.finish(order, 'expired', dependencies.nowMs());
  }
  const config = enabledConfig(order.preorderId);
  if (order.status === 'prepared') {
    if (options.checkPreparedBlockhash && !(await dependencies.blockhashValid({
      ...rpcArgs(env, config, dependencies, signal), blockhash: order.blockhash, minContextSlot: order.blockhashContextSlot,
    }))) return store.finish(order, 'expired', dependencies.nowMs());
    return order;
  }
  if (order.status !== 'submitted') return order;
  const args = rpcArgs(env, config, dependencies, signal);
  const outcome = await dependencies.probe({
    ...args, signature: order.signature!, transactionBase64: order.signedTransaction!,
    assets: order.assets, lastValidBlockHeight: order.lastValidBlockHeight, blockhashContextSlot: order.blockhashContextSlot,
  });
  if (outcome.status === 'confirmed') {
    const confirmed = await store.confirm(order, outcome.slot, dependencies.nowMs());
    if (order.confirmedSlot == null && confirmed.status === 'submitted' && confirmed.confirmedSlot != null) {
      reconciliationLogger((entry) => console.log(entry))({ event: 'preorder_confirmed', orderId: order.orderId, preorderId: order.preorderId, slot: confirmed.confirmedSlot });
    }
    return confirmed;
  }
  if (outcome.status !== 'pending') {
    const finished = await store.finish(order, outcome.status === 'finalized' ? 'succeeded' : outcome.status,
      dependencies.nowMs(), outcome.status === 'finalized' ? outcome.slot : undefined);
    if (finished.status !== 'submitted') {
      reconciliationLogger((entry) => console.log(entry))({ event: finished.status === 'succeeded' ? 'preorder_finalized'
        : finished.confirmedSlot != null ? 'preorder_optimistic_rollback' : 'preorder_resolved',
        orderId: order.orderId, preorderId: order.preorderId, status: finished.status, confirmedSlot: finished.confirmedSlot ?? null });
    }
    return finished;
  }
  if (options.rebroadcast) {
    await broadcastOrder(order, args, dependencies);
  }
  await store.defer(order, dependencies.nowMs());
  return (await store.get(order.orderId))!;
}

function assertRequestMatches(order: StoredPreorder, ids: number[], ethereumAddress: string): void {
  if (order.ethereumAddress !== ethereumAddress) {
    throw new ProfileReadError('permission-denied', 403, 'This preorder belongs to another verified Ethereum wallet.');
  }
  if (order.cardIds.length !== ids.length || order.cardIds.some((id, index) => id !== ids[index])) {
    throw new ProfileReadError('failed-precondition', 409, 'This request ID belongs to a different selection.');
  }
}

function preparedResponse(order: StoredPreorder): ApiResult<typeof preorderRoutes.prepare.path> {
  return { order: publicPreorder(order), transactionBase64: order.status === 'prepared' ? order.preparedTransaction : null };
}

async function enforcePrepareLimit(env: Env, request: Request, buyer: string, subject: string): Promise<void> {
  const ip = request.headers.get('CF-Connecting-IP');
  const checks = [
    env.PREORDER_PREPARE_RATE_LIMITER.limit({ key: `wallet:${buyer}` }),
    env.PREORDER_PREPARE_RATE_LIMITER.limit({ key: `subject:${subject}` }),
  ];
  if (ip) checks.push(env.PREORDER_PREPARE_IP_RATE_LIMITER.limit({ key: ip }));
  const outcomes = await Promise.all(checks);
  if (outcomes.some((outcome) => !outcome.success)) {
    throw new ProfileReadError('resource-exhausted', 429, 'Too many preorder attempts. Please wait a minute.');
  }
}

async function observeResult<T>(start: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  try { return { status: 'fulfilled', value: await start() }; }
  catch (reason) { return { status: 'rejected', reason }; }
}

export async function handlePreorderRequest(
  request: Request, env: Env, authContext: RequestAuthContext = {}, overrides: Partial<PreorderDependencies> = {},
  defer?: DeferredWork,
) {
  const dependencies = { ...defaults, ...overrides };
  const path = new URL(request.url).pathname;
  const availabilityRequest = path === preorderRoutes.availability.path;
  const expectedMethods = availabilityRequest ? ['GET', 'POST'] : ['POST'];
  if (!expectedMethods.includes(request.method)) {
    await request.body?.cancel().catch(() => undefined);
    return { response: jsonResponse({ error: { code: 'invalid-argument', message: 'Method not allowed.' } }, 405,
      { headers: { Allow: `${expectedMethods.join(', ')}, OPTIONS` } }), metrics: { upstreamCalls: 0, providerDurationMs: 0 }, authOutcome: 'rejected' as const };
  }
  const deferred: Promise<unknown>[] = [];
  const result = await withAuthenticatedRequest(request, { authContext, opsDb: env.OPS_DB, dependencies,
    timeoutMessage: 'Preorder request timed out.' }, async ({ deadline, metrics, trackedFetch, authenticate }) => {
    const deps = { ...dependencies, providerFetch: trackedFetch };
    let authenticated = false;
    try {
      const raw = request.method === 'GET' ? Object.fromEntries(new URL(request.url).searchParams)
        : await readBoundedRequestJson(request, { maxBytes: 4096, signal: deadline.signal,
          createError: () => new ProfileReadError('invalid-argument', 400, 'Invalid preorder request.') });
      const parsed = isPreorderPath(path) && requestSchemas[path].safeParse(raw);
      if (!parsed || !parsed.success) throw new ProfileReadError('invalid-argument', 400, 'Invalid preorder request.');
      const body = parsed.data;
      const includeRecoveries = path === preorderRoutes.status.path && 'includeRecoveries' in body && body.includeRecoveries === true;
      const config = availabilityRequest ? collectionConfig(body.preorderId) : enabledConfig(body.preorderId);
      if (path === preorderRoutes.prepare.path) assertCheckoutEnabled(config);
      const store = new PreorderStore(env.COMMERCE_DB);
      const checkCommerce = async () => {
        if ((await loadCommerceAuthorityControl(env.COMMERCE_DB)).state !== 'd1') {
          throw new ProfileReadError('unavailable', 503, 'Preorders are temporarily unavailable for maintenance.');
        }
        if (config.enabled && !availabilityRequest && !includeRecoveries) {
          await store.expirePrepared(config.cluster, config.collection, deps.nowMs());
        }
      };
      const eligibility = (address: string, buyer: string | null, fresh: boolean) => deps.eligibility({
        request, env, config, address, buyer, fresh, deadline, metrics,
        dependencies: { providerFetch: dependencies.providerFetch, cache: deps.cache, log: deps.log, now: deps.nowMs },
        defer: defer ?? ((work) => deferred.push(work)),
      });
      if (availabilityRequest) {
        deadline.signal.throwIfAborted();
        const reads = new AbortController();
        const readSignal = AbortSignal.any([deadline.signal, reads.signal]);
        try {
          const commerceCheck = observeResult(checkCommerce);
          const sessionRead = observeResult(() => raceWithSignal(
            deps.verifyEthereumSession(request, env.OPS_DB, config.preorderId, deps.nowMs()), readSignal,
          ));
          const buyerRead = observeResult(() => raceWithSignal((async () => {
            if (!authContext.verifiedStaffIdentity && !request.headers.has('Authorization') && !request.headers.get('Cookie')?.trim()) return null;
            const identity = await deps.verifyIdentity(request, env.OPS_DB, readSignal, deps.nowMs(), authContext);
            return resolveRequestWallet(identity, async (subject) => {
              const resolution = await resolveD1AuthWalletBinding(env.OPS_DB, subject, readSignal);
              return 'reason' in resolution ? null : resolution.wallet;
            });
          })(), readSignal));
          const commerceResult = await commerceCheck;
          if (commerceResult.status === 'rejected') throw commerceResult.reason;
          const sessionResult = await sessionRead;
          if (sessionResult.status === 'rejected') throw sessionResult.reason;
          const buyerResult = await buyerRead;
          if (buyerResult.status === 'rejected') throw deadline.timedOut() && buyerResult.reason === deadline.signal.reason
            ? new RequestIdentityError('provider-timeout') : buyerResult.reason;
          deadline.signal.throwIfAborted();
          const session = sessionResult.value;
          const optionalBuyer = buyerResult.value;
          authenticated = true;
          const availabilityNowMs = deps.nowMs();
          const ownershipRead = observeResult(() => eligibility(session.address, optionalBuyer, false));
          const claimsRead = observeResult(() => raceWithSignal(config.enabled
            ? store.availabilityClaims(config.cluster, config.collection, availabilityNowMs)
            : store.claims(config.cluster, config.collection), readSignal));
          const ownershipResult = await ownershipRead;
          if (ownershipResult.status === 'rejected') throw ownershipResult.reason;
          const claimsResult = await claimsRead;
          if (claimsResult.status === 'rejected') throw claimsResult.reason;
          const owned = ownershipResult.value;
          const claims = new Map(claimsResult.value.map((claim) => [claim.id, claim]));
          return { response: jsonResponse({ preorderId: config.preorderId, ethereumAddress: session.address,
            ownershipStatus: owned.ownershipStatus, requiresAdminSignIn: owned.requiresAdminSignIn,
            items: owned.cardIds.flatMap((id) => {
              const claim = claims.get(id);
              if (claim && claim.buyer !== optionalBuyer) return [];
              return [{ id, status: claim?.status ?? 'available' }];
            }) } satisfies ApiResult<typeof preorderRoutes.availability.path>, 200),
            metrics, authOutcome: 'accepted' as const };
        } finally {
          reads.abort();
        }
      }
      await checkCommerce();
      const identity = await authenticate();
      const buyer = await resolveRequestWallet(identity, async (subject) => {
        const resolution = await resolveD1AuthWalletBinding(env.OPS_DB, subject, deadline.signal);
        if ('reason' in resolution) throw new ProfileReadError('unauthenticated', 401, 'Sign in with your wallet first.');
        return resolution.wallet;
      });
      authenticated = true;
      if (path === preorderRoutes.prepare.path) {
        const input = prepareSchema.parse(body);
        if (canonicalWalletAddress(input.buyer) !== buyer) throw new ProfileReadError('permission-denied', 403, 'Wallet session does not match the buyer.');
        const ids = [...input.cardIds].sort((left, right) => left - right);
        if (new Set(ids).size !== ids.length) throw new ProfileReadError('invalid-argument', 400, 'Select each card only once.');
        const session = await deps.verifyEthereumSession(request, env.OPS_DB, config.preorderId, deps.nowMs());
        let existing = await store.request(config.preorderId, buyer, input.requestId);
        if (existing) {
          assertRequestMatches(existing, ids, session.address);
          existing = await reconcileOrder(existing, store, env, deps, deadline.signal, { checkPreparedBlockhash: true });
          return { response: jsonResponse(preparedResponse(existing), 200), metrics, authOutcome: 'accepted' as const };
        }
        await enforcePrepareLimit(env, request, buyer, requestIdentitySubject(identity));
        const active = await store.active(config.preorderId, buyer);
        if (active) {
          const current = await reconcileOrder(active, store, env, deps, deadline.signal, { checkPreparedBlockhash: true });
          if (current.status === 'prepared' || current.status === 'submitted' && current.confirmedSlot == null) {
            throw new ProfileReadError('failed-precondition', 409, 'Finish or cancel your current preorder first.', { order: publicPreorder(current) });
          }
        }
        const claims = await store.claims(config.cluster, config.collection, ids);
        for (const orderId of new Set(claims.filter((claim) => claim.status === 'reserved').map((claim) => claim.orderId))) {
          const reserved = await store.get(orderId);
          if (reserved) await reconcileOrder(reserved, store, env, deps, deadline.signal, { checkPreparedBlockhash: true });
        }
        assertMiNoteEligibility(await eligibility(session.address, buyer, true), ids);
        const prepared = await deps.prepare({ ...rpcArgs(env, config, deps, deadline.signal), buyer, ids, cosignerSecret: env.COSIGNER_SECRET });
        const nowMs = deps.nowMs();
        const order = await store.reserve({ orderId: crypto.randomUUID(), preorderId: config.preorderId, buyer, ethereumAddress: session.address,
          cardIds: ids, assets: prepared.assets, status: 'prepared', expiresAtMs: nowMs + PREORDER_RESERVATION_TTL_MS,
          signature: null, cluster: config.cluster, collection: config.collection, requestId: input.requestId,
          preparedTransaction: prepared.transactionBase64, signedTransaction: null, blockhash: prepared.blockhash,
          blockhashContextSlot: prepared.blockhashContextSlot, lastValidBlockHeight: prepared.lastValidBlockHeight,
          createdAtMs: nowMs, revision: 1 });
        assertRequestMatches(order, ids, session.address);
        return { response: jsonResponse(preparedResponse(order), 200), metrics, authOutcome: 'accepted' as const };
      }
      if (includeRecoveries) {
        const cursor = 'recoveryCursor' in body && typeof body.recoveryCursor === 'string' ? body.recoveryCursor : undefined;
        const page = await store.recoveries(config.preorderId, buyer, cursor);
        return { response: jsonResponse({ order: page.foreground,
          recoveries: page.orders, nextRecoveryCursor: page.nextCursor } satisfies PreorderRecoveryResponse, 200),
          metrics, authOutcome: 'accepted' as const };
      }
      const orderId = 'orderId' in body && typeof body.orderId === 'string' ? body.orderId : undefined;
      let order = orderId ? await store.get(orderId) : await store.legacyActive(config.preorderId, buyer);
      let broadcastAttempted = false;
      if (order && (order.buyer !== buyer || order.preorderId !== config.preorderId)) {
        throw new ProfileReadError('permission-denied', 403, 'This preorder belongs to another wallet or collection.');
      }
      if (!order && path !== preorderRoutes.status.path) throw new ProfileReadError('not-found', 404, 'Preorder not found.');
      if (order && path === preorderRoutes.cancel.path && order.status === 'prepared') {
        order = await store.finish(order, 'cancelled', deps.nowMs());
      } else if (order && path === preorderRoutes.submit.path && order.status === 'prepared') {
        assertCheckoutEnabled(config);
        order = await reconcileOrder(order, store, env, deps, deadline.signal, { checkPreparedBlockhash: true });
        if (order.status === 'prepared') {
          if (!order.ethereumAddress) throw new ProfileReadError('failed-precondition', 409, 'Cancel this older preorder and select your verified cards again.');
          const session = await deps.verifyEthereumSession(request, env.OPS_DB, config.preorderId, deps.nowMs());
          assertRequestMatches(order, order.cardIds, session.address);
          assertMiNoteEligibility(await eligibility(session.address, buyer, true), order.cardIds);
          if (session.expiresAtMs <= deps.nowMs()) {
            throw new ProfileReadError('unauthenticated', 401, 'Verify your Ethereum wallet again before preordering.');
          }
          const input = submitSchema.parse(body);
          const authorized = await deps.authorize({ preparedTransactionBase64: order.preparedTransaction,
            signedTransactionBase64: input.transactionBase64, buyer, authority: config.authority, cosignerSecret: env.COSIGNER_SECRET });
          deadline.signal.throwIfAborted();
          order = await store.submit(order, authorized, deps.nowMs());
          if (order.status === 'submitted') {
            await broadcastOrder(order, rpcArgs(env, config, deps, deadline.signal), deps);
            broadcastAttempted = true;
          }
        }
      }
      if (order && order.status === 'submitted') {
        try { order = await reconcileOrder(order, store, env, deps, deadline.signal, {
          rebroadcast: !broadcastAttempted && (path === preorderRoutes.submit.path || path === preorderRoutes.status.path),
        }); }
        catch (error) {
          reconciliationLogger((entry) => console.warn(entry))({ event: 'preorder_submission_uncertain', orderId: order.orderId,
            error: error instanceof Error ? error.name : 'UnknownError' });
          order = (await store.get(order.orderId))!;
        }
      } else if (order && path === preorderRoutes.status.path) {
        order = await reconcileOrder(order, store, env, deps, deadline.signal, { checkPreparedBlockhash: true });
      }
      const result = { order: order ? publicPreorder(order) : null } satisfies ApiResult<typeof preorderRoutes.submit.path>;
      return { response: jsonResponse(result, 200), metrics, authOutcome: 'accepted' as const };
    } catch (error) {
      const failure = classifyAuthenticatedRequestError(error, { authenticated, timedOut: deadline.timedOut(),
        timeoutPrecedence: 'after-known-errors', timeoutMessage: 'Preorder request timed out.',
        internalMessage: 'Preorder request failed.', mapDomainError: (error) => error instanceof MiNoteAuthError ? { error } : undefined });
      if (failure.unexpected) console.error({ event: 'preorder_request_failed', error: error instanceof Error ? error.name : 'UnknownError' });
      return { response: jsonResponse(apiErrorBody(failure.error), httpStatusForApiErrorCode(failure.error.code, 503)),
        metrics, authOutcome: failure.authOutcome };
    }
  });
  await Promise.all(deferred);
  return result;
}

export async function reconcilePendingPreorders(
  env: Env,
  signal: AbortSignal,
  overrides: Partial<PreorderDependencies> & ReconciliationOptions = {},
): Promise<ReconciliationResult> {
  const dependencies = { ...defaults, ...overrides };
  const store = new PreorderStore(env.COMMERCE_DB);
  const dueAtMs = dependencies.nowMs();
  return drainReconciliationCandidates<PreorderDueCandidate>({
    signal,
    checkAbortedBeforeLoad: false,
    cancellationMode: 'throw',
    onResult: overrides.onResult,
    paging: {
      inspectionLimit: 20,
      budgetMs: null,
      loadPage: (startAfter, limit) => store.due(dueAtMs, limit, startAfter
        ? { nextCheckAtMs: startAfter.nextCheckAtMs, orderId: startAfter.order.orderId } : undefined),
      candidateKey: ({ order }) => order.orderId,
      probeBacklog: async () => {
        const { candidates: [oldest] } = await store.due(dueAtMs, 1);
        return { hasMore: Boolean(oldest), oldestDueAgeMs: oldest ? Math.max(0, dependencies.nowMs() - oldest.nextCheckAtMs) : null };
      },
    },
    failureMessage: 'Preorder reconciliation failed.',
    processCandidate: async ({ order }) => {
      try {
        const current = await reconcileOrder(order, store, env, dependencies, signal, { rebroadcast: true });
        const outcome = current.status === 'prepared' || current.status === 'submitted' ? 'deferred'
          : current.status === 'failed' ? 'failed' : 'completed';
        if (outcome === 'failed') {
          reportReconciliationFailure('preorders', { preorderId: order.preorderId, orderId: order.orderId },
            undefined, 'preorder-failed');
        }
        return outcome;
      } catch (error) {
        if (order.status === 'submitted') await store.defer(order, dependencies.nowMs()).catch(() => undefined);
        throw error;
      }
    },
    onFailure: ({ order }, error) => reportReconciliationFailure('preorders', { preorderId: order.preorderId, orderId: order.orderId }, error),
  });
}
