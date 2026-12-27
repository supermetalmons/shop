import { encodeDmxRedeem } from '../ethereum/dmx.ts';
import {
  DMX_REDEMPTION_MAX_ORDER_ID, DMX_REDEMPTION_PATHS, isDmxRedemptionRequestId, validDmxRedemptionIds,
  type DmxRedemptionConfirmRequest, type DmxRedemptionPrepareResponse, type DmxRedemptionQuote, type DmxRedemptionStatus,
} from '../ethereum/dmxRedemption.ts';
import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import { isEthereumHash } from '../ethereum/validation.ts';
import { isPositiveSafeInteger } from '../positiveInteger.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { isRecord } from './validation.ts';

type Selection = Pick<DmxRedemptionStatus, 'chainId' | 'requestId'> & { tokenIds: readonly string[] };
type PrepareRequest = Selection & { wallet: string; collectionAddress: string };

function validOrderId(value: unknown): value is number {
  return isPositiveSafeInteger(value) && value <= DMX_REDEMPTION_MAX_ORDER_ID;
}

function prepare(value: unknown, request: PrepareRequest): DmxRedemptionPrepareResponse | null {
  if (!isRecord(value) || !isRecord(value.quote) || !isRecord(value.transaction)) return null;
  const { orderId, requestId, expiresAtMs, signature, transaction } = value;
  const { deadline, fee, configId } = value.quote;
  const wallet = normalizeEthereumAddress(value.quote.wallet);
  const to = normalizeEthereumAddress(transaction.to);
  if (!validOrderId(orderId) || value.quote.orderId !== orderId || !isDmxRedemptionRequestId(requestId) ||
    requestId !== request.requestId || !validDmxRedemptionIds(request.tokenIds) ||
    !wallet || wallet !== normalizeEthereumAddress(request.wallet) || normalizeEthereumAddress(value.quote.recipient) !== wallet ||
    fee !== 0 || configId !== 0 || !isPositiveSafeInteger(deadline) ||
    !isPositiveSafeInteger(expiresAtMs) || expiresAtMs !== deadline * 1000 ||
    typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature) ||
    !to || to !== normalizeEthereumAddress(request.collectionAddress) || transaction.chainId !== request.chainId ||
    typeof transaction.value !== 'string' || !/^0x0+$/i.test(transaction.value) || typeof transaction.data !== 'string') return null;
  const quote: DmxRedemptionQuote = { orderId, wallet, recipient: wallet, fee, deadline, configId };
  const ids = request.tokenIds.map(Number).sort((left, right) => left - right);
  const data = encodeDmxRedeem(ids, [], quote, signature);
  if (transaction.data.toLowerCase() !== data) return null;
  return { orderId, requestId, expiresAtMs, signature, quote, transaction: { to, chainId: request.chainId, data, value: '0x0' } };
}

function status(value: unknown, request: Selection): DmxRedemptionStatus | null {
  if (!isRecord(value)) return null;
  const { chainId, orderId, requestId, tokenIds, state, transactionHash, expiresAtMs, finalized, orderPublished } = value;
  if (chainId !== request.chainId || !validOrderId(orderId) || !isDmxRedemptionRequestId(requestId) ||
    requestId !== request.requestId || !validDmxRedemptionIds(tokenIds) || tokenIds.length !== request.tokenIds.length ||
    tokenIds.some((id, index) => id !== request.tokenIds[index]) || !isPositiveSafeInteger(expiresAtMs) ||
    (state !== 'prepared' && state !== 'pending' && state !== 'confirmed' && state !== 'failed') ||
    (transactionHash !== null && !isEthereumHash(transactionHash)) ||
    (transactionHash !== null) !== (state === 'pending' || state === 'confirmed') ||
    finalized !== (state === 'confirmed' || state === 'failed') ||
    typeof orderPublished !== 'boolean' || (orderPublished && state !== 'confirmed')) return null;
  return { chainId: request.chainId, orderId, requestId, tokenIds, state, transactionHash, expiresAtMs, finalized, orderPublished };
}

export const dmxRedemptionRoutes = {
  prepare: ethereumRoute('POST', DMX_REDEMPTION_PATHS.prepare, prepare),
  confirm: ethereumRoute('POST', DMX_REDEMPTION_PATHS.confirm, (value, request: DmxRedemptionConfirmRequest & Selection) => {
    const result = status(value, request);
    return result?.orderId === request.orderId ? result : null;
  }),
  status: ethereumRoute('GET', DMX_REDEMPTION_PATHS.status, status),
};
