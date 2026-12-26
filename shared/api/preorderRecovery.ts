import {
  getPreorderConfig, isPreorderCardId, type PreorderCancelRequest, type PreorderOrder,
  type PreorderRecoveryResponse, type PreorderStatusResponse,
} from '../preorders.ts';
import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import { isBase58Bytes } from '../solanaRpcProxy.ts';
import { isRecord } from './validation.ts';
import { validatedRoute } from './validatedRoute.ts';

type StatusRequest = { preorderId: string } & (
  | { orderId?: string; includeRecoveries?: never; recoveryCursor?: never }
  | { orderId?: never; includeRecoveries: true; recoveryCursor?: string }
);

export function invalidPreorderResponse(): Error {
  return new Error('Preorder API returned an invalid response.');
}

export function parsePreorderOrder(value: unknown, preorderId: string): PreorderOrder {
  const config = getPreorderConfig(preorderId);
  if (!config || !isRecord(value) || value.preorderId !== preorderId) throw invalidPreorderResponse();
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
  ) throw invalidPreorderResponse();

  const remaining = new Set(cardIds);
  const addresses = new Set<string>();
  const assets = value.assets.map((asset: unknown) => {
    if (!isRecord(asset) || !isPreorderCardId(asset.id) || !remaining.delete(asset.id) ||
      !isBase58Bytes(asset.address, 32) || addresses.has(asset.address)) throw invalidPreorderResponse();
    addresses.add(asset.address);
    return { id: asset.id, address: asset.address };
  });
  return {
    orderId, preorderId, buyer, ethereumAddress, cardIds, assets, status, expiresAtMs, signature,
    ...(confirmedSlot === undefined ? {} : { confirmedSlot }),
  };
}

export function parsePreorderResult(payload: unknown, preorderId: string, orderId?: string, allowNull = true): PreorderStatusResponse {
  if (!isRecord(payload) || !Object.hasOwn(payload, 'order')) throw invalidPreorderResponse();
  if (payload.order === null) {
    if (!allowNull) throw invalidPreorderResponse();
    return { order: null };
  }
  const order = parsePreorderOrder(payload.order, preorderId);
  if (orderId && order.orderId !== orderId) throw invalidPreorderResponse();
  return { order };
}

function status(payload: unknown, request: StatusRequest): PreorderStatusResponse | PreorderRecoveryResponse {
  const { preorderId, orderId } = request;
  const result = parsePreorderResult(payload, preorderId, orderId);
  if (!request.includeRecoveries) return result;
  if (!isRecord(payload) || !Array.isArray(payload.recoveries) || payload.recoveries.length > 20 ||
    !(payload.nextRecoveryCursor === null || typeof payload.nextRecoveryCursor === 'string' && payload.nextRecoveryCursor.length > 0 && payload.nextRecoveryCursor.length <= 1024)) throw invalidPreorderResponse();
  const recoveries = payload.recoveries.map(value => parsePreorderOrder(value, preorderId));
  if ((payload.nextRecoveryCursor !== null && payload.nextRecoveryCursor === request.recoveryCursor) ||
    recoveries.some(order => order.status !== 'submitted' || order.confirmedSlot == null) ||
    new Set(recoveries.map(order => order.orderId)).size !== recoveries.length ||
    result.order && (result.order.status !== 'prepared' && result.order.status !== 'submitted' || result.order.confirmedSlot != null)) throw invalidPreorderResponse();
  return { ...result, recoveries, nextRecoveryCursor: payload.nextRecoveryCursor };
}

export const preorderRecoveryRoutes = {
  cancel: validatedRoute('/preorders/cancel', (payload, request: PreorderCancelRequest) =>
    parsePreorderResult(payload, request.preorderId, request.orderId, false), 65_000),
  status: validatedRoute('/preorders/status', status, 65_000),
};
