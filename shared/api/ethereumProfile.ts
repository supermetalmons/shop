import type { ProfileAddress } from '../contracts.ts';
import { parseDeliveryOrderSummary } from '../deliveryOrderSummary.ts';
import {
  ETHEREUM_API_PATHS as paths, isEthereumAuthScope, type EthereumAuthChallenge, type EthereumAuthScope,
  type EthereumProfileResponse, type EthereumSaveAddressRequest, type EthereumSaveAddressResponse,
  type EthereumSession, type EthereumShipmentsResponse,
} from '../ethereum/api.ts';
import { normalizeEthereumAddress } from '../ethereum/protocol.ts';
import { isPositiveSafeInteger } from '../positiveInteger.ts';
import { parseProfileAddress } from '../profileD1.ts';
import { isShipmentHistoryCursor, MAX_SHIPMENT_PAGE_LIMIT } from '../shipmentHistory.ts';
import { ethereumRoute } from './ethereumRoute.ts';
import { hasExactKeys, hasExactRequiredAndOptionalKeys, isRecord } from './validation.ts';

type ChallengeRequest = EthereumAuthScope & { address: string };
type VerifyRequest = { challengeId: string; signature: string };
type ProfileRequest = { address: string };
type ShipmentsRequest = ProfileRequest & { dropId: string; limit?: number };

export const ethereumProfileRoutes = {
  authChallenge: ethereumRoute('POST', paths.authChallenge, parseChallenge),
  authVerify: ethereumRoute('POST', paths.authVerify, parseSession),
  authLogout: ethereumRoute('POST', paths.authLogout, (value, _request: Record<string, never>) =>
    isRecord(value) && hasExactKeys(value, ['ok']) && value.ok === true ? { ok: true as const } : null),
  profile: ethereumRoute('GET', paths.profile, parseProfile),
  addresses: ethereumRoute('GET', paths.addresses, parseProfile),
  saveAddress: ethereumRoute('POST', paths.addresses, parseSavedAddress),
  shipments: ethereumRoute('GET', paths.shipments, parseShipments),
};

function parseChallenge(value: unknown, _request: ChallengeRequest): EthereumAuthChallenge | null {
  if (!isRecord(value) || !hasExactKeys(value, ['challengeId', 'message', 'expiresAtMs']) ||
    typeof value.challengeId !== 'string' || !value.challengeId.trim() || typeof value.message !== 'string' ||
    !value.message.trim() || !isPositiveSafeInteger(value.expiresAtMs)) return null;
  return { challengeId: value.challengeId, message: value.message, expiresAtMs: value.expiresAtMs };
}

function parseSession(value: unknown, _request: VerifyRequest): EthereumSession | null {
  if (!isRecord(value) || !hasExactKeys(value, ['token', 'address', 'chainId', 'dropId', 'expiresAtMs']) ||
    typeof value.token !== 'string' || !value.token.trim() || !isPositiveSafeInteger(value.expiresAtMs)) return null;
  const scope = { chainId: value.chainId, dropId: value.dropId };
  const address = normalizeEthereumAddress(value.address);
  if (!address || !isEthereumAuthScope(scope)) return null;
  return { token: value.token, address, ...scope, expiresAtMs: value.expiresAtMs };
}

function parseAddress(value: unknown): ProfileAddress | null {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value, ['id', 'country', 'hint', 'encrypted'], ['countryCode', 'email']) ||
    !value.country || !value.encrypted) return null;
  try {
    return parseProfileAddress(value);
  } catch {
    return null;
  }
}

function parseProfile(value: unknown, { address }: ProfileRequest): EthereumProfileResponse | null {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value, ['wallet', 'addresses'], ['email']) ||
    normalizeEthereumAddress(value.wallet) !== address || !Array.isArray(value.addresses) ||
    (value.email !== undefined && (typeof value.email !== 'string' || !value.email.trim() || value.email.length > 254))) return null;
  const addresses = value.addresses.map(parseAddress);
  if (!addresses.every((entry): entry is ProfileAddress => entry !== null)) return null;
  return { wallet: address, ...(value.email && { email: value.email }), addresses };
}

function parseSavedAddress(value: unknown, request: EthereumSaveAddressRequest): EthereumSaveAddressResponse | null {
  if (!isRecord(value) || !hasExactKeys(value, ['address'])) return null;
  const address = parseAddress(value.address);
  if (!address || (request.id !== undefined && address.id !== request.id) || address.encrypted !== request.encrypted ||
    address.country !== request.country || address.hint !== request.hint || address.email !== request.email) return null;
  return { address };
}

function parseShipments(value: unknown, { address, dropId, limit = MAX_SHIPMENT_PAGE_LIMIT }: ShipmentsRequest): EthereumShipmentsResponse | null {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value, ['orders'], ['nextCursor']) ||
    !Array.isArray(value.orders) || value.orders.length > limit) return null;
  const nextCursor = value.nextCursor ?? null;
  if (nextCursor !== null && (!isShipmentHistoryCursor(nextCursor, address) || nextCursor.documentPath.split('/')[1] !== dropId)) return null;
  const orders = [];
  for (const row of value.orders) {
    if (!isRecord(row) || row.dropId !== dropId || !Array.isArray(row.items) ||
      !row.items.every(item => isRecord(item) && hasExactKeys(item, ['kind', 'refId']))) return null;
    const order = parseDeliveryOrderSummary(row);
    if (!order || order.items.length !== row.items.length || !hasExactKeys(row, Object.keys(order))) return null;
    orders.push(order);
  }
  return { orders, nextCursor };
}
