import { isPreorderCardId, type PreorderCancelRequest, type PreorderPrepareResponse } from '../preorders.ts';
import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import { invalidPreorderResponse, parsePreorderResult, parsePreorderOrder, preorderRecoveryRoutes } from './preorderRecovery.ts';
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

function availability(value: unknown, request: CollectionRequest): AvailabilityResponse {
  if (!isRecord(value) || value.preorderId !== request.preorderId ||
    typeof value.ethereumAddress !== 'string' || normalizeEthereumAddress(value.ethereumAddress) !== value.ethereumAddress ||
    (value.ownershipStatus !== 'success' && value.ownershipStatus !== 'partial') ||
    typeof value.requiresAdminSignIn !== 'boolean' || !Array.isArray(value.items)) throw invalidPreorderResponse();
  const ids = new Set<number>();
  const items = value.items.map((item: unknown): AvailabilityResponse['items'][number] => {
    if (!isRecord(item) || !isPreorderCardId(item.id) || ids.has(item.id) ||
      (item.status !== 'available' && item.status !== 'reserved' && item.status !== 'preordered')) throw invalidPreorderResponse();
    ids.add(item.id);
    return { id: item.id, status: item.status };
  });
  return {
    preorderId: request.preorderId, ethereumAddress: value.ethereumAddress, ownershipStatus: value.ownershipStatus,
    requiresAdminSignIn: value.requiresAdminSignIn, items,
  };
}

function prepare(value: unknown, request: PrepareRequest): PreorderPrepareResponse {
  if (!isRecord(value)) throw invalidPreorderResponse();
  const order = parsePreorderOrder(value.order, request.preorderId);
  const ids = [...request.cardIds].sort((a, b) => a - b);
  if (order.buyer !== request.buyer || order.cardIds.length !== ids.length ||
    order.cardIds.some((id, i) => id !== ids[i])) throw invalidPreorderResponse();
  const transactionBase64 = value.transactionBase64;
  if (order.status === 'prepared') {
    if (typeof transactionBase64 !== 'string' || !transactionBase64) throw invalidPreorderResponse();
  } else if (transactionBase64 !== null) throw invalidPreorderResponse();
  return { order, transactionBase64 };
}

export const preorderRoutes = {
  availability: validatedRoute('/preorders/availability', availability, 65_000),
  prepare: validatedRoute('/preorders/prepare', prepare, 65_000),
  submit: validatedRoute('/preorders/submit', (payload, request: SubmitRequest) =>
    parsePreorderResult(payload, request.preorderId, request.orderId, false), 65_000),
  ...preorderRecoveryRoutes,
};
