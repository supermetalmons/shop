import {
  getPreorderConfig, isPreorderCardId, type PreorderCancelRequest, type PreorderOrder,
  type PreorderPrepareResponse, type PreorderRecoveryResponse, type PreorderStatusResponse,
} from '../preorders.ts';
import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import { isBase58Bytes } from '../solanaRpcProxy.ts';
import { isRecord } from './validation.ts';
import { validatedRoute } from './validatedRoute.ts';

type CollectionRequest = { preorderId: string };
type AvailabilityResponse = {
  preorderId: string;
  ethereumAddress: string;
  ownershipStatus: 'success' | 'partial';
  requiresAdminSignIn: boolean;
  items: { id: number; status: 'available' | 'reserved' | 'preordered' }[];
};
type PrepareRequest = CollectionRequest & { buyer: string; requestId: string; cardIds: number[] };
type SubmitRequest = PreorderCancelRequest & { transactionBase64: string };
type StatusRequest = CollectionRequest & (
  | { orderId?: string; includeRecoveries?: never; recoveryCursor?: never }
  | { orderId?: never; includeRecoveries: true; recoveryCursor?: string }
);

function invalidResponse(): Error {
  return new Error('Preorder API returned an invalid response.');
}

export function parsePreorderOrder(value: unknown, preorderId: string): PreorderOrder {
  const config = getPreorderConfig(preorderId);
  if (!config || !isRecord(value) || value.preorderId !== preorderId) throw invalidResponse();
  const { orderId, buyer, ethereumAddress, cardIds, status, expiresAtMs, signature, confirmedSlot } = value;
  if (typeof orderId !== 'string' || !orderId || orderId.length > 128 ||
    (ethereumAddress !== null && (typeof ethereumAddress !== 'string' || normalizeEthereumAddress(ethereumAddress) !== ethereumAddress)) ||
    !isBase58Bytes(buyer, 32) ||
    !Array.isArray(cardIds) || cardIds.length < 1 || cardIds.length > config.maxItems ||
    !cardIds.every(isPreorderCardId) || new Set(cardIds).size !== cardIds.length ||
    !Array.isArray(value.assets) || value.assets.length !== cardIds.length ||
    (status !== 'prepared' && status !== 'submitted' && status !== 'succeeded' &&
      status !== 'failed' && status !== 'expired' && status !== 'cancelled') ||
    (confirmedSlot != null && (typeof confirmedSlot !== 'number' || !Number.isSafeInteger(confirmedSlot) || confirmedSlot < 0 ||
      status === 'prepared' || status === 'cancelled' || signature === null)) ||
    typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0 ||
    (signature !== null && !isBase58Bytes(signature, 64))
  ) throw invalidResponse();

  const remaining = new Set(cardIds);
  const addresses = new Set<string>();
  const assets = value.assets.map((asset: unknown) => {
    if (!isRecord(asset) || !isPreorderCardId(asset.id) || !remaining.delete(asset.id) ||
      !isBase58Bytes(asset.address, 32) || addresses.has(asset.address)) throw invalidResponse();
    addresses.add(asset.address);
    return { id: asset.id, address: asset.address };
  });
  return {
    orderId, preorderId, buyer, ethereumAddress, cardIds, assets, status, expiresAtMs, signature,
    ...(confirmedSlot === undefined ? {} : { confirmedSlot }),
  };
}

function orderResult(payload: unknown, preorderId: string, orderId?: string, allowNull = true): PreorderStatusResponse {
  if (!isRecord(payload) || !Object.hasOwn(payload, 'order')) throw invalidResponse();
  if (payload.order === null) {
    if (!allowNull) throw invalidResponse();
    return { order: null };
  }
  const order = parsePreorderOrder(payload.order, preorderId);
  if (orderId && order.orderId !== orderId) throw invalidResponse();
  return { order };
}

function availability(value: unknown, request: CollectionRequest): AvailabilityResponse {
  if (!isRecord(value) || value.preorderId !== request.preorderId ||
    typeof value.ethereumAddress !== 'string' || normalizeEthereumAddress(value.ethereumAddress) !== value.ethereumAddress ||
    (value.ownershipStatus !== 'success' && value.ownershipStatus !== 'partial') ||
    typeof value.requiresAdminSignIn !== 'boolean' || !Array.isArray(value.items)) throw invalidResponse();
  const ids = new Set<number>();
  const items = value.items.map((item: unknown): AvailabilityResponse['items'][number] => {
    if (!isRecord(item) || !isPreorderCardId(item.id) || ids.has(item.id) ||
      (item.status !== 'available' && item.status !== 'reserved' && item.status !== 'preordered')) throw invalidResponse();
    ids.add(item.id);
    return { id: item.id, status: item.status };
  });
  return {
    preorderId: request.preorderId, ethereumAddress: value.ethereumAddress, ownershipStatus: value.ownershipStatus,
    requiresAdminSignIn: value.requiresAdminSignIn, items,
  };
}

function prepare(value: unknown, request: PrepareRequest): PreorderPrepareResponse {
  if (!isRecord(value)) throw invalidResponse();
  const order = parsePreorderOrder(value.order, request.preorderId);
  const ids = [...request.cardIds].sort((a, b) => a - b);
  if (order.buyer !== request.buyer || order.cardIds.length !== ids.length ||
    order.cardIds.some((id, i) => id !== ids[i])) throw invalidResponse();
  const transactionBase64 = value.transactionBase64;
  if (order.status === 'prepared') {
    if (typeof transactionBase64 !== 'string' || !transactionBase64) throw invalidResponse();
  } else if (transactionBase64 !== null) throw invalidResponse();
  return { order, transactionBase64 };
}

function status(payload: unknown, request: StatusRequest): PreorderStatusResponse | PreorderRecoveryResponse {
  const { preorderId, orderId } = request;
  const result = orderResult(payload, preorderId, orderId);
  if (!request.includeRecoveries) return result;
  if (!isRecord(payload) || !Array.isArray(payload.recoveries) || payload.recoveries.length > 20 ||
    !(payload.nextRecoveryCursor === null || typeof payload.nextRecoveryCursor === 'string' && payload.nextRecoveryCursor.length > 0 && payload.nextRecoveryCursor.length <= 1024)) throw invalidResponse();
  const recoveries = payload.recoveries.map(value => parsePreorderOrder(value, preorderId));
  if ((payload.nextRecoveryCursor !== null && payload.nextRecoveryCursor === request.recoveryCursor) ||
    recoveries.some(order => order.status !== 'submitted' || order.confirmedSlot == null) ||
    new Set(recoveries.map(order => order.orderId)).size !== recoveries.length ||
    result.order && (result.order.status !== 'prepared' && result.order.status !== 'submitted' || result.order.confirmedSlot != null)) throw invalidResponse();
  return { ...result, recoveries, nextRecoveryCursor: payload.nextRecoveryCursor };
}

export const preorderRoutes = {
  availability: validatedRoute('/preorders/availability', availability, 65_000),
  prepare: validatedRoute('/preorders/prepare', prepare, 65_000),
  submit: validatedRoute('/preorders/submit', (payload, request: SubmitRequest) =>
    orderResult(payload, request.preorderId, request.orderId, false), 65_000),
  cancel: validatedRoute('/preorders/cancel', (payload, request: PreorderCancelRequest) =>
    orderResult(payload, request.preorderId, request.orderId, false), 65_000),
  status: validatedRoute('/preorders/status', status, 65_000),
};
