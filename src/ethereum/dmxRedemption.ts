import { dmxRedemptionRoutes as routes } from '../../shared/api/dmxRedemption';
import { isRecord as record } from '../../shared/api/validation';
import type { EthereumSession } from '../../shared/ethereum/api';
import {
  isDmxRedemptionRequestId, validDmxRedemptionIds, type DmxRedemptionConfirmRequest,
  type DmxRedemptionPrepareRequest, type DmxRedemptionPrepareResponse, type DmxRedemptionStatus,
} from '../../shared/ethereum/dmxRedemption';
import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { dmxStripeNetwork } from '../../shared/ethereum/dmxStripe';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard';
import { ethereumCount, isEthereumHash } from '../../shared/ethereum/validation';
import { decodeEthereumResponse, requestEthereumRoute } from './request';
import { readPersistedEthereumStorage, writeEthereumStorage } from './state';

export { validDmxRedemptionIds };

const messages = {
  invalidResponse: 'The DMX service returned an invalid response.',
  fallbackMessage: 'Could not prepare your shipment. Please try again.',
};

export function checkedDmxRedemption(prepared: DmxRedemptionPrepareResponse, config: DmxSaleConfig, wallet: string,
  tokenIds: readonly string[], requestId: string) {
  const result = decodeEthereumResponse(routes.prepare, prepared, {
    chainId: config.chainId, collectionAddress: config.collectionAddress, wallet, tokenIds, requestId,
  }, messages.invalidResponse);
  if (result.expiresAtMs <= Date.now()) throw new Error(messages.invalidResponse);
  return result.transaction;
}

export const dmxRedemptionApi = {
  prepare(body: DmxRedemptionPrepareRequest, session: EthereumSession, signal?: AbortSignal) {
    return requestEthereumRoute(routes.prepare, {
      ...body, wallet: session.address, collectionAddress: dmxStripeNetwork(body.chainId).collectionAddress,
    }, { ...messages, body, session, signal });
  },
  confirm(body: DmxRedemptionConfirmRequest, expected: Pick<DmxRedemptionStatus, 'requestId' | 'tokenIds'>,
    session: EthereumSession, signal?: AbortSignal) {
    return requestEthereumRoute(routes.confirm, { ...expected, ...body }, { ...messages, body, session, signal });
  },
  status(expected: Pick<DmxRedemptionStatus, 'chainId' | 'requestId' | 'tokenIds'>, session: EthereumSession, signal?: AbortSignal) {
    const query = new URLSearchParams({ chainId: String(expected.chainId), requestId: expected.requestId });
    return requestEthereumRoute(routes.status, expected, { ...messages, query, session, signal });
  },
};

export type DmxRedemptionJournal = {
  requestId: string; tokenIds: string[]; addressId: string; addressFingerprint: string; createdAt: number;
  attempted: boolean; prepared?: DmxRedemptionPrepareResponse; transactionHash?: string; status?: DmxRedemptionStatus;
};
type DmxRedemptionLocalState = { active: DmxRedemptionJournal | null; burnedIds: string[]; failedRequestId?: string };
export const dmxRedemptionScope = (config: Pick<DmxSaleConfig, 'chainId' | 'collectionAddress'>, wallet: string) =>
  `dmx-redemption:${config.chainId}:${config.collectionAddress.toLowerCase()}:${wallet}`;
export const dmxRedemptionStorageKey = (scope: string) => `${scope}:state`;

const unreadableJournal = () => new Error('Your saved shipment could not be read. Check your wallet activity before continuing.');

export function readDmxRedemptionState(scope: string): DmxRedemptionLocalState {
  let value: unknown;
  try {
    const stored = readPersistedEthereumStorage(dmxRedemptionStorageKey(scope));
    if (stored === null) return { active: null, burnedIds: [] };
    value = JSON.parse(stored);
  } catch { throw unreadableJournal(); }
  if (!record(value) || !Array.isArray(value.burnedIds) || value.failedRequestId !== undefined && !isDmxRedemptionRequestId(value.failedRequestId) ||
    value.burnedIds.some(id => typeof id !== 'string' || !isTarotTokenId(Number(id)))) throw unreadableJournal();
  const active = value.active;
  if (active !== null && (!record(active) || !isDmxRedemptionRequestId(active.requestId) || !validDmxRedemptionIds(active.tokenIds) ||
    typeof active.addressId !== 'string' || !active.addressId || typeof active.addressFingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(active.addressFingerprint) || !ethereumCount(active.createdAt) || typeof active.attempted !== 'boolean' ||
    active.transactionHash !== undefined && !isEthereumHash(active.transactionHash) || active.prepared !== undefined && !record(active.prepared))) {
    throw unreadableJournal();
  }
  return value as DmxRedemptionLocalState;
}

export function writeDmxRedemptionState(scope: string, value: DmxRedemptionLocalState) {
  writeEthereumStorage(dmxRedemptionStorageKey(scope), value, true);
}

export async function dmxAddressFingerprint(address: { formatted: string; country: string; countryCode: string; email: string }) {
  const bytes = new TextEncoder().encode(JSON.stringify([address.formatted, address.country, address.countryCode, address.email]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
