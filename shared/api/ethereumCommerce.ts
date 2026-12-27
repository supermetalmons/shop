import {
  ETHEREUM_API_PATHS, type EthereumClaimConfirmRequest, type EthereumClaimPrepareRequest, type EthereumClaimPrepareResponse,
  type EthereumConfirmationResponse, type EthereumDeliveryConfirmRequest, type EthereumDeliveryConfirmResponse,
  type EthereumDeliveryPrepareRequest, type EthereumDeliveryPrepareResponse,
} from '../ethereum/api.ts';
import {
  ETHEREUM_CHECKOUT_ID, ETHEREUM_CHECKOUT_PATHS, ETHEREUM_MAX_CHECKOUT_CALLBACK_LENGTH,
  checkoutCallbackDestination, checkoutReturnUrl, isEthereumCheckoutPartnerOrigin,
  normalizeCheckoutCallback, normalizeCheckoutState, normalizeCheckoutTokenIds, type EthereumCheckoutAttempt,
  type EthereumCheckoutCreateRequest, type EthereumCheckoutPrepareRequest, type EthereumCheckoutPrepareResponse, type EthereumCheckoutStatusResponse,
  type EthereumCheckoutSubmissionRequest, type EthereumCheckoutSubmissionResponse,
} from '../ethereum/checkout.ts';
import {
  ETHEREUM_111K_DROP_ID, ETHEREUM_MAX_DELIVERY_CONFIGS, ethereumHexQuantity, isEthereumDeliveryKind,
  normalizeEthereumAddress,
} from '../ethereum/protocol.ts';
import { isPositiveSafeInteger } from '../positiveInteger.ts';
import { ethereumAmount, ethereumCount } from '../ethereum/validation.ts';
import { parseEthereumConfig, parseEthereumInventoryItem } from './ethereumItems.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { isRecord } from './validation.ts';

type WalletScope = { wallet: string; chainId: number; contractAddress?: string };
type CheckoutRequest = { checkoutId: string; origin: string; checkoutOrigin?: string };
type CreateRequest = EthereumCheckoutCreateRequest & { origin: string };
const MAX_RETURN_URL_LENGTH = 8192;

function hash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function confirmation(value: unknown): EthereumConfirmationResponse | null {
  if (!isRecord(value) || (value.status !== 'pending' && value.status !== 'confirmed') ||
    !ethereumCount(value.confirmations)) return null;
  return { status: value.status, confirmations: value.confirmations };
}

function authorization(value: Record<string, unknown>, scope: WalletScope, deadline: number, fee: string) {
  const { expiresAtMs, signature, transaction } = value;
  if (!isPositiveSafeInteger(expiresAtMs) || expiresAtMs !== deadline * 1000 ||
    typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature) || !isRecord(transaction)) return null;
  const { chainId, data } = transaction;
  const to = normalizeEthereumAddress(transaction.to);
  if (!to || (scope.contractAddress !== undefined && to !== scope.contractAddress) ||
    chainId !== scope.chainId || typeof data !== 'string' || !/^0x(?:[0-9a-fA-F]{2}){4,}$/.test(data) ||
    typeof transaction.value !== 'string' || transaction.value !== ethereumHexQuantity(fee)) return null;
  return { expiresAtMs, signature, transaction: { chainId, to, data, value: transaction.value } };
}

function delivery(value: unknown, scope: WalletScope): EthereumDeliveryPrepareResponse | null {
  if (!isRecord(value) || !isRecord(value.quote)) return null;
  const { orderId, fee, deadline, receiptIdsHash, configId } = value.quote;
  const wallet = normalizeEthereumAddress(value.quote.wallet);
  if (!isPositiveSafeInteger(orderId) || value.orderId !== orderId || !isPositiveSafeInteger(deadline) ||
    !wallet || wallet !== normalizeEthereumAddress(scope.wallet) ||
    !ethereumAmount(fee) || fee.length > 78 || !hash(receiptIdsHash) ||
    !isPositiveSafeInteger(configId) || configId > ETHEREUM_MAX_DELIVERY_CONFIGS) return null;
  const prepared = authorization(value, scope, deadline, fee);
  return prepared && { orderId, quote: { orderId, wallet, fee, deadline, receiptIdsHash, configId }, ...prepared };
}

function claim(value: unknown, request: EthereumClaimPrepareRequest & WalletScope): EthereumClaimPrepareResponse | null {
  if (!isRecord(value) || value.receiptId !== request.receiptId || !hash(value.claimId) ||
    !isPositiveSafeInteger(value.deadline)) return null;
  const prepared = authorization(value, request, value.deadline, '0');
  return prepared && { claimId: value.claimId, receiptId: request.receiptId, deadline: value.deadline, ...prepared };
}

function attempt(value: unknown): EthereumCheckoutAttempt | null {
  if (!isRecord(value)) return null;
  const { attemptId, status, transactionHash } = value;
  if (typeof attemptId !== 'string' || !ETHEREUM_CHECKOUT_ID.test(attemptId) ||
    (status !== 'started' && status !== 'submitted' && status !== 'rejected' && status !== 'failed') ||
    (transactionHash !== null && !hash(transactionHash)) ||
    (status === 'submitted' && transactionHash === null) ||
    ((status === 'started' || status === 'rejected') && transactionHash !== null)) return null;
  return { attemptId, status, transactionHash };
}

function legacyCallbackLength(callback: string): number {
  const escapedCharacter = /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-4](?:%[89ab][\da-f]){3}/gi;
  return callback.replace(escapedCharacter, sequence => {
    try { return decodeURI(sequence); } catch { return sequence; }
  }).length;
}

function checkoutCallback(
  value: unknown, checkout: EthereumCheckoutStatusResponse, request: CheckoutRequest | CreateRequest,
): string | null {
  const { status, checkoutId, chainId, transactionHash } = checkout;
  const result = status === 'success' || status === 'failed' ? status :
    status === 'pending' || status === 'submitting' ? 'pending' : 'canceled';
  if (value === undefined) return checkoutReturnUrl({
    callbackUrl: new URL('/111k_devnet', request.origin).href, checkoutId, result, chainId, transactionHash,
  });
  // Older drafts limited the raw path. Encoding can expand one UTF-16 unit to nine characters.
  if (typeof value !== 'string' || value.length > MAX_RETURN_URL_LENGTH + 8 * ETHEREUM_MAX_CHECKOUT_CALLBACK_LENGTH) return null;
  const url = new URL(value);
  const allowed = new Set(['checkout_id', 'result', 'chain_id', 'tx_hash', 'state']);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) return null;
  }
  if (url.searchParams.get('checkout_id') !== checkoutId || url.searchParams.get('result') !== result ||
    url.searchParams.get('chain_id') !== String(chainId) || url.searchParams.get('tx_hash') !== transactionHash) return null;
  const base = new URL(url);
  base.search = '';
  const registeredOrigin = 'requestId' in request ? request.origin : request.checkoutOrigin;
  const callback = checkoutCallbackDestination(base, registeredOrigin ?? request.origin, {
    allowProductionAlias: registeredOrigin === undefined,
  });
  const length = callback.length > ETHEREUM_MAX_CHECKOUT_CALLBACK_LENGTH ? legacyCallbackLength(callback) : callback.length;
  if (length > ETHEREUM_MAX_CHECKOUT_CALLBACK_LENGTH || length + url.search.length > MAX_RETURN_URL_LENGTH) return null;
  if ('requestId' in request && (callback !== normalizeCheckoutCallback(request.callbackUrl, request.origin) ||
    url.searchParams.get('state') !== (normalizeCheckoutState(request.state) ?? null))) return null;
  return url.href;
}

function checkoutStatus(
  value: unknown, request: CheckoutRequest | CreateRequest,
): EthereumCheckoutStatusResponse | null {
  if (!isRecord(value)) return null;
  const { checkoutId, dropId, status, confirmations, requiredConfirmations, orderId, quoteExpiresAtMs, transactionHash, wallet } = value;
  if (typeof checkoutId !== 'string' || !ETHEREUM_CHECKOUT_ID.test(checkoutId) ||
    ('checkoutId' in request && checkoutId !== request.checkoutId) || dropId !== ETHEREUM_111K_DROP_ID ||
    (status !== 'ready' && status !== 'prepared' && status !== 'submitting' &&
      status !== 'pending' && status !== 'success' && status !== 'failed') ||
    !Array.isArray(value.items) || !Array.isArray(value.unavailableTokenIds) ||
    !ethereumCount(confirmations) || !isPositiveSafeInteger(requiredConfirmations) ||
    (orderId !== null && !isPositiveSafeInteger(orderId)) || (quoteExpiresAtMs !== null && !isPositiveSafeInteger(quoteExpiresAtMs)) ||
    (transactionHash !== null && !hash(transactionHash)) ||
    (wallet !== null && (typeof wallet !== 'string' || !normalizeEthereumAddress(wallet)))) return null;
  const config = parseEthereumConfig(value.config);
  const { chainId, contractAddress } = config;
  if (!contractAddress || config.dropId !== dropId || chainId !== value.chainId || contractAddress !== value.contractAddress ||
    config.confirmationBlocks !== requiredConfirmations) return null;
  const tokenIds = normalizeCheckoutTokenIds(value.tokenIds);
  if ('tokenIds' in request && tokenIds.join() !== normalizeCheckoutTokenIds(request.tokenIds).join()) return null;
  const ids = new Set(tokenIds);
  const items = [];
  for (const item of value.items) {
    const owner = isRecord(item) && normalizeEthereumAddress(item.owner);
    if (!owner) return null;
    const parsed = parseEthereumInventoryItem(item, config, owner);
    if (!ids.delete(parsed.tokenId) || !isEthereumDeliveryKind(parsed.kind)) return null;
    items.push(parsed);
  }
  const unavailableTokenIds = [];
  for (const id of value.unavailableTokenIds) {
    if (typeof id !== 'string' || !ids.delete(id)) return null;
    unavailableTokenIds.push(id);
  }
  const currentAttempt = attempt(value.attempt);
  if (ids.size || (value.attempt !== null && !currentAttempt) ||
    (status === 'success' && (!transactionHash || confirmations < requiredConfirmations || !orderId || !wallet)) ||
    (status === 'submitting' && currentAttempt?.status !== 'started')) return null;
  const checkout = {
    checkoutId, dropId, chainId, contractAddress, config, tokenIds, items, unavailableTokenIds, wallet,
    status, orderId, transactionHash, confirmations, requiredConfirmations, quoteExpiresAtMs, attempt: currentAttempt,
  } satisfies EthereumCheckoutStatusResponse;
  if (isEthereumCheckoutPartnerOrigin(request.origin)) return value.returnUrl === undefined ? checkout : null;
  const returnUrl = checkoutCallback(value.returnUrl, checkout, request);
  return returnUrl === null ? null : { ...checkout, returnUrl };
}

function submission(
  value: unknown, request: EthereumCheckoutSubmissionRequest & WalletScope & CheckoutRequest,
): EthereumCheckoutSubmissionResponse | null {
  if (!isRecord(value) || typeof value.canSend !== 'boolean') return null;
  const checkout = checkoutStatus(value.checkout, request);
  if (!checkout || !checkout.wallet || !checkout.orderId || checkout.chainId !== request.chainId ||
    normalizeEthereumAddress(checkout.wallet) !== normalizeEthereumAddress(request.wallet) ||
    (request.contractAddress !== undefined && checkout.contractAddress !== request.contractAddress)) return null;
  if (value.canSend && (request.action !== 'start' || checkout.status !== 'submitting' ||
    checkout.attempt?.attemptId !== request.attemptId || checkout.attempt.status !== 'started' ||
    checkout.transactionHash !== null || checkout.attempt.transactionHash !== null ||
    checkout.quoteExpiresAtMs !== request.quoteDeadline * 1000)) return null;
  return { checkout, canSend: value.canSend };
}

export const ethereumCommerceRoutes = {
  deliveryPrepare: ethereumRoute('POST', ETHEREUM_API_PATHS.deliveryPrepare,
    (value, request: EthereumDeliveryPrepareRequest & WalletScope) => delivery(value, request)),
  deliveryConfirm: ethereumRoute('POST', ETHEREUM_API_PATHS.deliveryConfirm,
    (value, request: EthereumDeliveryConfirmRequest): EthereumDeliveryConfirmResponse | null => {
      const result = confirmation(value);
      return result && isRecord(value) && value.orderId === request.orderId ? { ...result, orderId: request.orderId } : null;
    }),
  claimPrepare: ethereumRoute('POST', ETHEREUM_API_PATHS.claimPrepare, claim),
  claimConfirm: ethereumRoute('POST', ETHEREUM_API_PATHS.claimConfirm,
    (value, _request: EthereumClaimConfirmRequest) => confirmation(value)),
  create: ethereumRoute('POST', ETHEREUM_CHECKOUT_PATHS.create,
    (value, request: CreateRequest) => checkoutStatus(value, request)),
  status: ethereumRoute('GET', ETHEREUM_CHECKOUT_PATHS.status,
    (value, request: CheckoutRequest) => checkoutStatus(value, request)),
  refresh: ethereumRoute('POST', ETHEREUM_CHECKOUT_PATHS.refresh,
    (value, request: CheckoutRequest) => checkoutStatus(value, request)),
  prepare: ethereumRoute('POST', ETHEREUM_CHECKOUT_PATHS.prepare,
    (value, request: EthereumCheckoutPrepareRequest & WalletScope): EthereumCheckoutPrepareResponse | null => delivery(value, request)),
  submission: ethereumRoute('POST', ETHEREUM_CHECKOUT_PATHS.submission, submission),
};
