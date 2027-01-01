import { fulfillmentRoutes, type FulfillmentOrdersRequest } from '../../../../shared/api/fulfillment.js';
import { LITTLE_SWAG_BOXES_DROP_ID } from '../../../../shared/fulfillmentDuplicates.js';
import { normalizeFulfillmentOrderVisibilityFilter } from '../../../../shared/fulfillmentOrderVisibility.js';
import { FULFILLMENT_ORDER_TRACKING_HEADER, FULFILLMENT_ORDER_TRACKING_VERSIONED } from '../../../../shared/fulfillmentTracking.js';
import { profileRoutes, type DeliveryOrderOwnersRequest, type DeliveryOrderOwnersResponse } from '../../../../shared/api/profile.js';
import type { ShipmentPageRequest } from '../../../../shared/shipmentHistory.js';
import {
  FULFILLMENT_ADMIN_WALLET_ADDRESSES,
  SHIPPER_FULFILLMENT_ACCESS,
  walletHasAdminAccess,
  walletCanViewSensitiveFulfillmentAddress,
  walletHasFulfillmentDropAccess,
  isSupportedFulfillmentDrop,
} from '../../../../shared/fulfillmentAccess.js';
import type {
  FulfillmentManualReviewCursor,
  FulfillmentManualReviewPage,
  FulfillmentOrder,
  FulfillmentOrdersCursor,
  GetAdminProfileViewResponse,
} from '../../../../shared/contracts.js';
import {
  DEFAULT_MANUAL_REVIEW_LIMIT,
  MAX_MANUAL_REVIEW_LIMIT,
  isFulfillmentManualReviewCursor,
  manualReviewDocumentCursor,
} from '../../../../shared/fulfillmentManualReviewPagination.js';
import {
  FULFILLMENT_ORDER_LIMIT, MAX_FULFILLMENT_ORDER_DROPS, fulfillmentCursorPath, isFulfillmentOrdersCursor,
} from '../../../../shared/fulfillmentOrdersPagination.js';
import { normalizeDropId } from '../../../../shared/deploymentCore.js';
import { fulfillmentProductForDrop } from '../../../../shared/fulfillmentProducts.js';
import {
  ADDRESS_CIPHER_SECRET_KEY_LENGTH,
  decryptAddressCipherText,
  parseAddressCipherPayload,
} from '../../../../shared/addressCipher.js';
import { isBase58Bytes } from '../../../../shared/solanaRpcProxy.js';
import { fulfillmentOrderSummaryFromDocument, fulfillmentStripeSessionId } from './deliveryOrderProfileViews.js';
import { stripeCheckoutManualReviewSessionId, stripeCheckoutManualReviewSummary } from './stripeCheckout/readModel.js';
import { STRIPE_API_BASE_URL, STRIPE_API_VERSION, stripeKeysForMode } from './stripeProviderConfig.js';
import { loadStripeChargebackSessionIds } from './stripeChargebackStore.js';
import { mapWithConcurrency } from './mapWithConcurrency.js';
import {
  type RequestAuthContext,
  isStaffRequestIdentity,
  verifyRequestIdentity,
  type RequestIdentity,
} from './requestIdentity.js';
import {
  cancelResponseBody,
  readBoundedResponseJson,
  type ProfileProviderFetch,
} from './boundedResponse.js';
import { isRequestCancellationError, raceReadWithSignal } from './boundedRequest.js';
import { withAuthenticatedRequest } from './authenticatedRequest.js';
import { isRecord, ProfileReadError } from './dataAccess.js';
import { apiResponse } from './httpResponse.js';
import { D1CommerceRepository, type CommerceDocumentRecord } from './commerceRepository.js';
import {
  PROFILE_READ_TIMEOUT_MS,
  exactKeys,
  loadProfileEmail,
  loadShipments,
  parseShipmentsPage,
  profileReadFailure,
  readMethodNotAllowed,
  readProfileRequestBody,
  type ReadRequestDependencies,
  type ReadRequestResult,
} from './profileReadSupport.js';

export const ADMIN_PROFILE_PATH = profileRoutes.adminProfile.path;
export const ADMIN_DELIVERY_ORDER_OWNERS_PATH = profileRoutes.deliveryOrderOwners.path;
export const FULFILLMENT_ORDERS_PATH = fulfillmentRoutes.orders.path;
const FULFILLMENT_DUPLICATE_FIGURES_PATH = fulfillmentRoutes.duplicateFigures.path;
const FULFILLMENT_MANUAL_REVIEW_COUNT_PATH = fulfillmentRoutes.manualReviewCount.path;
export const FULFILLMENT_MANUAL_REVIEW_PATH = fulfillmentRoutes.manualReview.path;

export type StaffReadPath =
  | typeof ADMIN_PROFILE_PATH
  | typeof ADMIN_DELIVERY_ORDER_OWNERS_PATH
  | typeof FULFILLMENT_ORDERS_PATH
  | typeof FULFILLMENT_DUPLICATE_FIGURES_PATH
  | typeof FULFILLMENT_MANUAL_REVIEW_COUNT_PATH
  | typeof FULFILLMENT_MANUAL_REVIEW_PATH;

export const STAFF_READ_PATHS = new Set<StaffReadPath>([
  ADMIN_PROFILE_PATH,
  ADMIN_DELIVERY_ORDER_OWNERS_PATH,
  FULFILLMENT_ORDERS_PATH,
  FULFILLMENT_DUPLICATE_FIGURES_PATH,
  FULFILLMENT_MANUAL_REVIEW_COUNT_PATH,
  FULFILLMENT_MANUAL_REVIEW_PATH,
]);

const ADMIN_WALLETS = new Set(FULFILLMENT_ADMIN_WALLET_ADDRESSES);
const SHIPPER_DROP_IDS_BY_WALLET = new Map(
  SHIPPER_FULFILLMENT_ACCESS.map(({ wallet, dropIds }) => [wallet, new Set(dropIds)]),
);
const DELIVERY_ORDER_OWNER_PAGE_SIZE = 200;
const MAX_DELIVERY_ORDER_OWNER_PAGE_SIZE = 500;
const DELIVERY_ORDER_OWNER_SCAN_BATCH_LIMIT = 4;
const MIN_DELIVERY_ORDER_OWNER_SCAN_CANDIDATES = 2048;
const DELIVERY_ORDER_OWNER_SCAN_MULTIPLIER = 4;
const MAX_STRIPE_RESPONSE_BYTES = 512 * 1024;

type StaffReadDependencies = ReadRequestDependencies & {
  createCommerceRepository: (
    db: D1Database,
  ) => Pick<D1CommerceRepository,
    'queryShipmentHistoryPage' | 'queryFulfillmentOrders' | 'queryFulfillmentDuplicateFigures' |
    'countManualReviewCheckouts' | 'queryManualReviewCheckouts' | 'queryDeliveryOrderOwners' | 'notificationOutbox'>;
  loadStripeChargebackSessionIds: typeof loadStripeChargebackSessionIds;
};

type StaffReadEnv = Pick<Env, 'COMMERCE_DB'> & Partial<Pick<Env,
  | 'ADDRESS_DECRYPTION_SECRET'
  | 'OPS_DB'
  | 'STRIPE_SECRET_KEY'
  | 'STRIPE_RESTRICTED_KEY'
  | 'STRIPE_SECRET_KEY_LIVE'
  | 'STRIPE_RESTRICTED_KEY_LIVE'
>>;

const defaultDependencies: StaffReadDependencies = {
  createCommerceRepository: (db) => new D1CommerceRepository(db),
  loadProfileEmail,
  loadStripeChargebackSessionIds,
  nowMs: () => Date.now(),
  providerFetch: (input, init) => fetch(input, init),
  timeoutMs: PROFILE_READ_TIMEOUT_MS,
  verifyIdentity: verifyRequestIdentity,
};

type OrdersRead = FulfillmentOrdersRequest & {
  path: typeof FULFILLMENT_ORDERS_PATH;
  limit: number;
  includeUndated: boolean;
  cursor: FulfillmentOrdersCursor | null;
};

type ParsedStaffReadRequest =
  | { path: typeof ADMIN_PROFILE_PATH; ownerWallet: string; shipmentsPage: ShipmentPageRequest }
  | ({ path: typeof ADMIN_DELIVERY_ORDER_OWNERS_PATH } & DeliveryOrderOwnersRequest)
  | OrdersRead
  | { path: typeof FULFILLMENT_DUPLICATE_FIGURES_PATH; dropId: typeof LITTLE_SWAG_BOXES_DROP_ID }
  | { path: typeof FULFILLMENT_MANUAL_REVIEW_COUNT_PATH; dropIds: string[] }
  | { path: typeof FULFILLMENT_MANUAL_REVIEW_PATH; dropIds: string[]; limit: number; cursor?: FulfillmentManualReviewCursor | null };

function supportedDropId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ProfileReadError('invalid-argument', 400, 'dropId is required.');
  }
  const dropId = normalizeDropId(value);
  if (!isSupportedFulfillmentDrop(dropId)) {
    throw new ProfileReadError('invalid-argument', 400, `Unsupported dropId: ${dropId}`);
  }
  return dropId;
}

function supportedDropIds(value: unknown, minimum: number): string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > MAX_FULFILLMENT_ORDER_DROPS) {
    throw new ProfileReadError('invalid-argument', 400, 'Invalid fulfillment drops.');
  }
  const ids = value.map(supportedDropId);
  if (new Set(ids).size !== ids.length) throw new ProfileReadError('invalid-argument', 400, 'Repeated fulfillment drop.');
  return ids;
}

function fulfillmentCursor(value: unknown, includeUndated: boolean, dropIds?: readonly string[]): FulfillmentOrdersCursor | null {
  if (value === undefined || value === null) return null;
  if (!isFulfillmentOrdersCursor(value, null, includeUndated, dropIds)) throw new ProfileReadError('invalid-argument', 400, 'Invalid cursor.');
  return value;
}

async function parseStaffReadRequest(
  request: Request,
  path: StaffReadPath,
  signal: AbortSignal,
): Promise<ParsedStaffReadRequest> {
  const parsed = await readProfileRequestBody(request, signal);
  const shipmentsPage = parseShipmentsPage(parsed);
  if (path === ADMIN_DELIVERY_ORDER_OWNERS_PATH) {
    if (!exactKeys(parsed, ['cursor', 'pageSize'])) throw new ProfileReadError('invalid-argument', 400, 'Invalid request.');
    const cursor = parsed.cursor;
    const pageSize = parsed.pageSize;
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 2000)) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid cursor.');
    }
    if (pageSize !== undefined && (!Number.isInteger(pageSize) || Number(pageSize) < 1 || Number(pageSize) > MAX_DELIVERY_ORDER_OWNER_PAGE_SIZE)) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid page size.');
    }
    return { path, ...(typeof cursor === 'string' ? { cursor } : {}), ...(pageSize === undefined ? {} : { pageSize: Number(pageSize) }) };
  }
  if (path === FULFILLMENT_DUPLICATE_FIGURES_PATH) {
    const dropId = supportedDropId(parsed.dropId);
    if (!exactKeys(parsed, ['dropId']) || dropId !== LITTLE_SWAG_BOXES_DROP_ID) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid duplicate figures request.');
    }
    return { path, dropId };
  }
  if (path === FULFILLMENT_ORDERS_PATH) {
    const visibility = normalizeFulfillmentOrderVisibilityFilter(parsed.visibility);
    if (!exactKeys(parsed, ['dropId', 'dropIds', 'limit', 'cursor', 'includeUndated', 'visibility']) ||
      (parsed.visibility !== undefined && visibility === undefined) ||
      (parsed.includeUndated !== undefined && typeof parsed.includeUndated !== 'boolean')) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid request.');
    }
    const includeUndated = parsed.includeUndated === true;
    const limit = parsed.limit === undefined ? FULFILLMENT_ORDER_LIMIT : parsed.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > FULFILLMENT_ORDER_LIMIT) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid limit.');
    }
    if (parsed.dropIds !== undefined) {
      if (parsed.dropId !== undefined || !visibility || !includeUndated) {
        throw new ProfileReadError('invalid-argument', 400, 'Invalid fulfillment drops.');
      }
      const dropIds = supportedDropIds(parsed.dropIds, 2);
      return { path, dropIds, limit, cursor: fulfillmentCursor(parsed.cursor, true, dropIds), includeUndated, visibility };
    }
    return {
      path, dropId: supportedDropId(parsed.dropId), limit,
      cursor: fulfillmentCursor(parsed.cursor, includeUndated), includeUndated, visibility,
    };
  }
  if (path === FULFILLMENT_MANUAL_REVIEW_COUNT_PATH) {
    if (!exactKeys(parsed, ['dropIds'])) throw new ProfileReadError('invalid-argument', 400, 'Invalid request.');
    return { path, dropIds: supportedDropIds(parsed.dropIds, 1) };
  }
  if (path === FULFILLMENT_MANUAL_REVIEW_PATH) {
    if (!exactKeys(parsed, ['dropId', 'dropIds', 'limit', 'cursor']) || (parsed.dropId === undefined) === (parsed.dropIds === undefined)) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid request.');
    }
    const dropIds = parsed.dropIds === undefined ? [supportedDropId(parsed.dropId)] : supportedDropIds(parsed.dropIds, 1);
    const limit = parsed.limit ?? DEFAULT_MANUAL_REVIEW_LIMIT;
    if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > MAX_MANUAL_REVIEW_LIMIT || parsed.limit === null) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid limit.');
    }
    const cursor = parsed.cursor;
    if (cursor !== undefined && cursor !== null && !isFulfillmentManualReviewCursor(cursor, dropIds)) {
      throw new ProfileReadError('invalid-argument', 400, 'Invalid cursor.');
    }
    return { path, dropIds, limit: Number(limit), cursor };
  }
  if (!exactKeys(parsed, ['ownerWallet', 'shipmentsPage']) || typeof parsed.ownerWallet !== 'string' || !isBase58Bytes(parsed.ownerWallet, 32)) {
    throw new ProfileReadError('invalid-argument', 400, 'Invalid wallet address.');
  }
  return { path, ownerWallet: parsed.ownerWallet, shipmentsPage };
}

async function loadAdminProfile(args: {
  db: D1Database | undefined;
  nowMs: number;
  ownerWallet: string;
  providerFetch: ProfileProviderFetch;
  signal: AbortSignal;
}, profileEmailLoader: typeof loadProfileEmail, ordersLoader: () => ReturnType<typeof loadShipments>): Promise<GetAdminProfileViewResponse> {
  const [email, shipments] = await Promise.all([
    profileEmailLoader(args),
    ordersLoader(),
  ]);
  return {
    profile: {
      wallet: args.ownerWallet,
      ...(email ? { email } : {}),
      orders: shipments.orders,
    },
    nextCursor: shipments.nextCursor,
  };
}

function encodeOwnersCursor(afterOwner: string): string {
  return btoa(JSON.stringify({ v: 1, afterOwner })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeOwnersCursor(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value || value.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new ProfileReadError('invalid-argument', 400, 'Invalid cursor.');
  }
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
    const parsed = JSON.parse(atob(padded)) as unknown;
    if (
      !isRecord(parsed) ||
      !exactKeys(parsed, ['v', 'afterOwner']) ||
      parsed.v !== 1 ||
      typeof parsed.afterOwner !== 'string' ||
      !isBase58Bytes(parsed.afterOwner, 32)
    ) throw new Error('cursor');
    return parsed.afterOwner;
  } catch {
    throw new ProfileReadError('invalid-argument', 400, 'Invalid cursor.');
  }
}

async function loadDeliveryOrderOwners(args: DeliveryOrderOwnersRequest & {
  repository: Pick<D1CommerceRepository, 'queryDeliveryOrderOwners'>;
  signal: AbortSignal;
}): Promise<DeliveryOrderOwnersResponse> {
  const pageSize = args.pageSize ?? DELIVERY_ORDER_OWNER_PAGE_SIZE;
  const targetCount = pageSize + 1;
  const candidateLimit = Math.max(
    MIN_DELIVERY_ORDER_OWNER_SCAN_CANDIDATES,
    targetCount * DELIVERY_ORDER_OWNER_SCAN_MULTIPLIER,
  );
  const owners: string[] = [];
  let startAfterOwner = decodeOwnersCursor(args.cursor);
  let batchCount = 0;
  let candidateCount = 0;
  let queryLimit = targetCount;
  while (owners.length < targetCount) {
    if (args.signal.aborted) throw args.signal.reason;
    if (
      batchCount >= DELIVERY_ORDER_OWNER_SCAN_BATCH_LIMIT ||
      candidateCount >= candidateLimit
    ) {
      throw new ProfileReadError('unavailable', 503, 'Delivery-order owners are temporarily unavailable.');
    }
    queryLimit = Math.min(queryLimit, candidateLimit - candidateCount);
    batchCount += 1;
    const candidates = await args.repository.queryDeliveryOrderOwners({
      limit: queryLimit,
      ...(startAfterOwner ? { startAfterOwner } : {}),
    });
    if (args.signal.aborted) throw args.signal.reason;
    candidateCount += candidates.length;
    if (!candidates.length) break;
    for (const owner of candidates) {
      if (isBase58Bytes(owner, 32)) owners.push(owner);
      if (owners.length >= targetCount) break;
    }
    if (candidates.length < queryLimit || owners.length >= targetCount) break;
    startAfterOwner = candidates[candidates.length - 1];
    const remainingBatchCount = DELIVERY_ORDER_OWNER_SCAN_BATCH_LIMIT - batchCount;
    if (remainingBatchCount > 0) {
      queryLimit = Math.ceil((candidateLimit - candidateCount) / remainingBatchCount);
    }
  }
  const hasMore = owners.length > pageSize;
  const page = hasMore ? owners.slice(0, pageSize) : owners;
  const nextCursor = hasMore ? encodeOwnersCursor(page[page.length - 1]) : null;
  return { owners: page, nextCursor, hasMore };
}

function fulfillmentAccess(wallet: string, dropId: string): { canViewSensitiveAddress: boolean } {
  if (!walletHasFulfillmentDropAccess(wallet, dropId, ADMIN_WALLETS, SHIPPER_DROP_IDS_BY_WALLET)) {
    throw new ProfileReadError('permission-denied', 403, 'Fulfillment access denied.');
  }
  return {
    canViewSensitiveAddress: walletCanViewSensitiveFulfillmentAddress(
      wallet,
      dropId,
      ADMIN_WALLETS,
      SHIPPER_DROP_IDS_BY_WALLET,
    ),
  };
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function addressDecryptor(secretValue: string): (payload: string) => string | null {
  const secret = decodeBase64(secretValue.trim());
  if (!secret || secret.length !== ADDRESS_CIPHER_SECRET_KEY_LENGTH) return () => null;
  return (payload) => {
    const parts = parseAddressCipherPayload(payload, decodeBase64);
    return parts ? decryptAddressCipherText(parts, secret) : null;
  };
}

async function loadFulfillmentOrders(args: {
  request: OrdersRead;
  wallet: string;
  addressSecret: string;
  versionedTracking: boolean;
  repository: Pick<D1CommerceRepository, 'queryFulfillmentOrders' | 'notificationOutbox'>;
  db: D1Database;
  loadStripeChargebackSessionIds: typeof loadStripeChargebackSessionIds;
  signal: AbortSignal;
}): Promise<{ orders: FulfillmentOrder[]; nextCursor: FulfillmentOrdersCursor | null }> {
  const { request, repository, signal } = args;
  const { dropIds, dropId, visibility, cursor, limit, includeUndated } = request;
  const scopes = new Map((dropIds ?? [dropId]).map(id => [id, {
    ...fulfillmentAccess(args.wallet, id),
    sessions: new Set<string>(),
    chargebacks: new Set<string>(),
  }]));
  const documents = await repository.queryFulfillmentOrders({
    ...(dropIds
      ? { dropIds, visibility, includeUndated: true as const }
      : { dropId, ...(visibility && { visibility }), includeUndated }),
    limit: limit + 1,
    ...(cursor ? {
      startAfter: { processedAt: cursor.processedAt, documentPath: fulfillmentCursorPath(cursor, dropId) },
    } : {}),
  });
  signal.throwIfAborted();
  const page = documents.slice(0, limit).map(document => {
    const id = document.key.dropId;
    const scope = id && scopes.get(id);
    if (!scope) throw new ProfileReadError('internal', 500, 'Invalid fulfillment order scope.');
    const session = fulfillmentStripeSessionId(document, id);
    if (session) scope.sessions.add(session);
    return { document, id, scope };
  });
  await Promise.all([...scopes].map(async ([id, scope]) => {
    if (scope.sessions.size) scope.chargebacks = await args.loadStripeChargebackSessionIds(args.db, id, [...scope.sessions]);
  }));
  signal.throwIfAborted();
  const outboxes = await repository.notificationOutbox.getMany(page.map(({ document }) => document.key.path), 'shipped');
  const shipped = new Map(outboxes.map(record => [record.parentPath, record]));
  const decryptAddress = addressDecryptor(args.addressSecret);
  const orders = page.flatMap(({ document, id, scope }) => {
    const order = fulfillmentOrderSummaryFromDocument(document, {
      canViewSensitiveAddress: scope.canViewSensitiveAddress,
      decryptAddress,
      dropId: id,
      chargebackSessionIds: scope.chargebacks,
      shippedOutbox: shipped.get(document.key.path),
    });
    if (order && args.versionedTracking) order.fulfillmentTrackingVersion = document.version;
    return order ? [order] : [];
  });
  const last = documents.length > limit ? page.at(-1) : undefined;
  const nextCursor = last && (last.document.processedAt || includeUndated)
    ? { processedAt: last.document.processedAt, id: last.document.key.documentId, ...(dropIds && { dropId: last.id }) } : null;
  return { orders, nextCursor };
}

async function fetchStripeSession(
  sessionId: string,
  keys: string[],
  providerFetch: ProfileProviderFetch,
  signal: AbortSignal,
): Promise<unknown> {
  if (!/^[A-Za-z0-9_:-]{4,256}$/.test(sessionId)) throw new Error('invalid-session');
  let lastCredentialFailure = false;
  for (const key of keys) {
    const response = await providerFetch(`${STRIPE_API_BASE_URL}/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'Stripe-Version': STRIPE_API_VERSION,
      },
      redirect: 'manual',
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      lastCredentialFailure = true;
      await cancelResponseBody(response);
      continue;
    }
    if (!response.ok) {
      await cancelResponseBody(response);
      throw new Error('stripe-unavailable');
    }
    return readBoundedResponseJson(response, {
      maxBytes: MAX_STRIPE_RESPONSE_BYTES,
      signal,
      contentType: 'require-json',
      createError: () => new ProfileReadError('unavailable', 502, 'Profile data is temporarily unavailable.'),
    });
  }
  throw new Error(lastCredentialFailure ? 'stripe-credentials' : 'stripe-not-configured');
}

async function manualReviewFromDocuments(args: {
  scopes: ReadonlyMap<string, { canViewSensitiveAddress: boolean; keys: string[] }>;
  documents: readonly CommerceDocumentRecord[];
  providerFetch: ProfileProviderFetch;
  request: Request;
  signal: AbortSignal;
  nextCursor: FulfillmentManualReviewCursor | null;
}): Promise<FulfillmentManualReviewPage> {
  const sessions = new Map<string, Promise<unknown>>();
  const summaries = await mapWithConcurrency(args.documents, 4, async document => {
    const { dropId } = document.key;
    const scope = dropId && args.scopes.get(dropId);
    if (!dropId || !scope) throw new ProfileReadError('internal', 500, 'Invalid manual-review scope.');
    const sessionId = stripeCheckoutManualReviewSessionId(document);
    if (sessionId === null) return null;
    const key = `${dropId}:${sessionId}`;
    let lookup = sessions.get(key);
    if (!lookup && !args.signal.aborted) {
      lookup = fetchStripeSession(sessionId, scope.keys, args.providerFetch, args.signal).catch(error => {
        if (isRequestCancellationError(args.request, error)) throw error;
        return null;
      });
      sessions.set(key, lookup);
    }
    return stripeCheckoutManualReviewSummary({
      canViewSensitiveAddress: scope.canViewSensitiveAddress,
      document, dropId, sessionId, session: lookup ? await lookup : null,
    });
  }, { signal: args.request.signal, failureMode: 'fail-fast' });
  return { checkouts: summaries.filter(value => value !== null), nextCursor: args.nextCursor };
}

export async function handleStaffReadRequest(
  request: Request,
  env: StaffReadEnv,
  path: StaffReadPath,
  authContext: RequestAuthContext = {},
  overrides: Partial<StaffReadDependencies> = {},
): Promise<ReadRequestResult> {
  const dependencies = { ...defaultDependencies, ...overrides };
  if (request.method !== 'POST') return readMethodNotAllowed(request);
  return withAuthenticatedRequest<ReadRequestResult>(request, {
    authContext,
    opsDb: env.OPS_DB,
    timeoutMessage: 'Profile request timed out',
    dependencies,
  }, async ({ deadline, metrics, trackedFetch, authenticate }) => {
    const boundedRead = <T>(operation: Promise<T>) => raceReadWithSignal(operation, deadline.signal);
    let identity: RequestIdentity | undefined;
    try {
      const requestBody = await parseStaffReadRequest(request, path, deadline.signal);
      identity = await authenticate();
      if (!isStaffRequestIdentity(identity)) {
        throw new ProfileReadError('unauthenticated', 401, 'Staff wallet authentication is required.');
      }
      const common = {
        repository: dependencies.createCommerceRepository(env.COMMERCE_DB),
        nowMs: dependencies.nowMs(),
        providerFetch: trackedFetch,
        signal: deadline.signal,
      };
      const wallet = await boundedRead(Promise.resolve(identity.wallet));
      if (requestBody.path === ADMIN_DELIVERY_ORDER_OWNERS_PATH) {
        if (!walletHasAdminAccess(wallet, ADMIN_WALLETS)) {
          throw new ProfileReadError('permission-denied', 403, 'Admin access denied.');
        }
        return {
          response: apiResponse(profileRoutes.deliveryOrderOwners, requestBody, await boundedRead(loadDeliveryOrderOwners({
            ...common,
            cursor: requestBody.cursor,
            pageSize: requestBody.pageSize,
          }))),
          metrics,
          authOutcome: 'accepted',
        };
      }
      if (requestBody.path === FULFILLMENT_DUPLICATE_FIGURES_PATH) {
        fulfillmentAccess(wallet, requestBody.dropId);
        const figures = await boundedRead(common.repository.queryFulfillmentDuplicateFigures());
        return {
          response: apiResponse(fulfillmentRoutes.duplicateFigures, requestBody, { dropId: requestBody.dropId, figures }),
          metrics,
          authOutcome: 'accepted',
        };
      }
      if (requestBody.path === FULFILLMENT_ORDERS_PATH) {
        const page = await boundedRead(loadFulfillmentOrders({
          ...common,
          request: requestBody,
          wallet,
          versionedTracking: request.headers.get(FULFILLMENT_ORDER_TRACKING_HEADER) === FULFILLMENT_ORDER_TRACKING_VERSIONED,
          db: env.COMMERCE_DB,
          loadStripeChargebackSessionIds: dependencies.loadStripeChargebackSessionIds,
          addressSecret: typeof env.ADDRESS_DECRYPTION_SECRET === 'string' ? env.ADDRESS_DECRYPTION_SECRET : '',
        }));
        return { response: apiResponse(fulfillmentRoutes.orders, requestBody, page), metrics, authOutcome: 'accepted' };
      }
      if (requestBody.path === FULFILLMENT_MANUAL_REVIEW_COUNT_PATH) {
        const { dropIds } = requestBody;
        for (const dropId of dropIds) fulfillmentAccess(wallet, dropId);
        const count = await boundedRead(common.repository.countManualReviewCheckouts(dropIds));
        return { response: apiResponse(fulfillmentRoutes.manualReviewCount, requestBody, { dropIds, count }), metrics, authOutcome: 'accepted' };
      }
      if (requestBody.path === FULFILLMENT_MANUAL_REVIEW_PATH) {
        const { dropIds, limit, cursor } = requestBody;
        const scopes = new Map(dropIds.map(id => [id, {
          ...fulfillmentAccess(wallet, id),
          keys: stripeKeysForMode(env, fulfillmentProductForDrop(id)?.testnet === false ? 'live' : 'test'),
        }]));
        const documents = await boundedRead(common.repository.queryManualReviewCheckouts({
          dropIds, limit: limit + 1, ...(cursor && { startAfter: cursor }),
        }));
        const page = documents.slice(0, limit);
        const last = documents.length > limit ? page.at(-1) : undefined;
        const review = await manualReviewFromDocuments({
          scopes,
          documents: page,
          nextCursor: last?.key.dropId ? manualReviewDocumentCursor(last.key.dropId, last) : null,
          providerFetch: trackedFetch,
          request,
          signal: deadline.signal,
        });
        return { response: apiResponse(fulfillmentRoutes.manualReview, requestBody, review), metrics, authOutcome: 'accepted' };
      }
      if (!walletHasAdminAccess(wallet, ADMIN_WALLETS)) {
        throw new ProfileReadError('permission-denied', 403, 'Admin access denied.');
      }
      const { ownerWallet, shipmentsPage } = requestBody;
      return {
        response: apiResponse(profileRoutes.adminProfile, requestBody, await boundedRead(loadAdminProfile(
          { ...common, db: env.OPS_DB, ownerWallet },
          dependencies.loadProfileEmail,
          () => loadShipments({ ...common, owner: ownerWallet, shipmentsPage }),
        ))),
        metrics,
        authOutcome: 'accepted',
      };
    } catch (error) {
      return profileReadFailure(error, request, identity, deadline, metrics);
    }
  });
}

export const staffReadTestHooks = {
  loadDeliveryOrderOwners,
};
