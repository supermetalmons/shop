import type { z } from 'zod';
import type { ApiRoute } from '../../../../shared/api/validatedRoute.js';
import { fulfillmentRoutes } from '../../../../shared/api/fulfillment.js';
import {
  FULFILLMENT_ORDER_TRACKING_HEADER, FULFILLMENT_ORDER_TRACKING_VERSIONED, FULFILLMENT_TRACKING_HEADER,
} from '../../../../shared/fulfillmentTracking.js';
import { bindRequestSchema } from './authenticatedRequest.js';
import type { ProfileAddress } from '../../../../shared/contracts.js';
import type { verifyRequestIdentity } from './requestIdentity.js';
import type { ProfileProviderFetch } from './boundedResponse.js';
import { readBoundedRequestJson } from './boundedRequest.js';
import { isRecord, ProfileReadError } from './dataAccess.js';
import { type DeferredWork } from './deferredWork.js';
import {
  type CommerceWriteCommon,
  type ProfileWriteCommerceRepository,
} from './profileWriteCommerce.js';
import type { saveD1ProfileAddress } from './profileD1.js';
import type { resolveD1AuthWalletBinding } from './authWalletBindingD1.js';

export type ProfileWriteDependencies = {
  autoId: () => string;
  createCommerceRepository: (db: D1Database) => ProfileWriteCommerceRepository;
  createNotificationJobId: () => string;
  defer: DeferredWork;
  error: (entry: Record<string, unknown>) => void;
  log: (entry: Record<string, unknown>) => void;
  nowMs: () => number;
  pauseForRatePoll: (signal: AbortSignal, delayMs: number) => Promise<void>;
  providerFetch: ProfileProviderFetch;
  resolveD1AuthWalletBinding: (
    db: D1Database | undefined,
    uid: string,
    signal: AbortSignal,
  ) => ReturnType<typeof resolveD1AuthWalletBinding>;
  saveProfileAddress: (
    db: D1Database | undefined,
    address: Parameters<typeof saveD1ProfileAddress>[1],
    signal: AbortSignal,
  ) => Promise<ProfileAddress>;
  timeoutMs: number;
  verifyIdentity: typeof verifyRequestIdentity;
  warn: (entry: Record<string, unknown>) => void;
};

export type ProfileWriteEnv = Pick<Env, 'COMMERCE_DB'> & Partial<Pick<Env,
  'ADDRESS_DECRYPTION_SECRET' | 'NOTIFICATION_EMAIL_QUEUE' | 'OPS_DB' | 'SHIPSTATION_API_KEY' | 'SHIPSTATION_SHIP_FROM' |
  'ETHEREUM_111K_CHAIN_ID' | 'ETHEREUM_111K_CONTRACT_ADDRESS'
>>;

export type ProfileWriteOperationContext = CommerceWriteCommon & {
  requestSignal: AbortSignal;
};

type ProfileWriteHandlerContext = {
  common: ProfileWriteOperationContext;
  dependencies: ProfileWriteDependencies;
  env: ProfileWriteEnv;
  headers: Headers;
  wallet: string;
};

export function orderTrackingForRequest(path: string, headers: Headers): CommerceWriteCommon['orderTracking'] {
  const protocol = headers.get(FULFILLMENT_ORDER_TRACKING_HEADER);
  const versioned = protocol === FULFILLMENT_ORDER_TRACKING_VERSIONED;
  const labelTracking = headers.get(FULFILLMENT_TRACKING_HEADER) === 'label';
  const labelOperation = path === fulfillmentRoutes.label.path || path === fulfillmentRoutes.rates.path ||
    path === fulfillmentRoutes.labelPurchase.path;
  const includeTracking = versioned
    ? labelOperation || path === fulfillmentRoutes.labelVoid.path || path === fulfillmentRoutes.shipment.path ||
      path === fulfillmentRoutes.orderStatus.path
    : (protocol === '1' && labelOperation) || (labelTracking && path === fulfillmentRoutes.shipment.path);
  return includeTracking ? {} : undefined;
}

function applyTrackingProtocol(path: string, payload: object, { common, headers }: ProfileWriteHandlerContext) {
  if (!isRecord(payload)) return;
  const versioned = headers.get(FULFILLMENT_ORDER_TRACKING_HEADER) === FULFILLMENT_ORDER_TRACKING_VERSIONED;
  if (!versioned && path === fulfillmentRoutes.label.path) delete payload.canConfirmLabel;
  if (headers.get(FULFILLMENT_TRACKING_HEADER) !== 'label' && isRecord(payload.label)) delete payload.label.trackable;
  const snapshot = common.orderTracking?.snapshot;
  if (snapshot) {
    payload.fulfillmentTrackingCode = snapshot.fulfillmentTrackingCode;
    if (versioned) payload.fulfillmentTrackingVersion = snapshot.fulfillmentTrackingVersion;
  }
}

export function defineProfileWriteOperation<Path extends string, Body, Result extends object>(definition: {
  route: ApiRoute<Path, Body, Result>;
  schema: z.ZodType<NoInfer<Body>>;
  maxBytes: number;
  timeoutMs: number;
  handler: (body: NoInfer<Body>, context: ProfileWriteHandlerContext) => Promise<NoInfer<Result>>;
}) {
  const operation = bindRequestSchema(definition.route, definition.schema);
  return {
    path: operation.path,
    timeoutMs: definition.timeoutMs,
    async prepare(request: Request, signal: AbortSignal) {
      const raw = await readBoundedRequestJson(request, {
        maxBytes: definition.maxBytes,
        signal,
        createError: () => new ProfileReadError('invalid-argument', 400, 'Invalid request.'),
      });
      const { body, respond } = operation.parse(raw);
      return async (context: ProfileWriteHandlerContext) => {
        const payload = await definition.handler(body, context);
        applyTrackingProtocol(operation.path, payload, context);
        return respond(payload);
      };
    },
  };
}
