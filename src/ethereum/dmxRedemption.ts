import type { EthereumSession } from '../../shared/ethereum/api';
import { encodeDmxRedeem } from '../../shared/ethereum/dmx';
import { DMX_REDEMPTION_MAX_ITEMS, DMX_REDEMPTION_PATHS, type DmxRedemptionConfirmRequest,
  type DmxRedemptionPrepareRequest, type DmxRedemptionPrepareResponse, type DmxRedemptionStatus } from '../../shared/ethereum/dmxRedemption';
import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard';
import { EthereumApiError } from './api';
import { ethereumTransactionMatchesIntent } from './recovery';
import { requestEthereumJson, type EthereumRequestOptions } from './request';
import { readPersistedEthereumStorage, writeEthereumStorage } from './state';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const uint = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const invalid = () => new Error('The DMX service returned an invalid response.');

export function validDmxRedemptionIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= DMX_REDEMPTION_MAX_ITEMS &&
    new Set(value).size === value.length && value.every(id => typeof id === 'string' && /^[1-9]\d{0,2}$/.test(id) && isTarotTokenId(Number(id)));
}

async function request(path: string, options: EthereumRequestOptions): Promise<unknown> {
  const { response, value } = await requestEthereumJson(path, options);
  if (!response.ok) {
    const detail = record(value) && record(value.error) ? value.error : value;
    throw new EthereumApiError(response.status, record(detail) && typeof detail.message === 'string'
      ? detail.message : 'Could not prepare your shipment. Please try again.',
    record(detail) && typeof detail.code === 'string' ? detail.code : null, response.status === 401 ? options.session?.token ?? null : null);
  }
  return value;
}

export function checkedDmxRedemption(prepared: DmxRedemptionPrepareResponse, config: DmxSaleConfig, wallet: string,
  tokenIds: readonly string[], requestId: string) {
  const value: unknown = prepared;
  if (!record(value) || value.requestId !== requestId || !uint(value.orderId) || value.orderId === 0 ||
    !uint(value.expiresAtMs) || !record(value.quote) || !record(value.transaction) ||
    typeof value.signature !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(value.signature) || !validDmxRedemptionIds(tokenIds)) throw invalid();
  const { quote, transaction } = prepared;
  if (quote.orderId !== prepared.orderId || normalizeEthereumAddress(quote.wallet) !== wallet ||
    normalizeEthereumAddress(quote.recipient) !== wallet || quote.fee !== 0 || quote.configId !== 0 ||
    !uint(quote.deadline) || prepared.expiresAtMs !== quote.deadline * 1000 || prepared.expiresAtMs <= Date.now() ||
    transaction.chainId !== config.chainId || typeof transaction.data !== 'string' ||
    typeof transaction.value !== 'string' || !/^0x[0-9a-f]+$/i.test(transaction.value)) throw invalid();
  const expected = { to: config.collectionAddress, chainId: config.chainId,
    data: encodeDmxRedeem(tokenIds.map(BigInt), [], quote, prepared.signature), value: '0x0' };
  if (!ethereumTransactionMatchesIntent(transaction, expected)) throw invalid();
  return expected;
}

function parseDmxRedemptionStatus(value: unknown, expected: Pick<DmxRedemptionStatus, 'chainId' | 'requestId' | 'tokenIds'>): DmxRedemptionStatus {
  if (!record(value) || value.chainId !== expected.chainId || value.requestId !== expected.requestId ||
    !uint(value.orderId) || value.orderId === 0 || !validDmxRedemptionIds(value.tokenIds) ||
    JSON.stringify(value.tokenIds) !== JSON.stringify(expected.tokenIds) || !uint(value.expiresAtMs) ||
    !['prepared', 'pending', 'confirmed', 'failed'].includes(String(value.state)) ||
    value.transactionHash !== null && !hash(value.transactionHash) || typeof value.finalized !== 'boolean' ||
    typeof value.orderPublished !== 'boolean' || value.orderPublished && (value.state !== 'confirmed' || !value.finalized) ||
    value.state === 'confirmed' && !hash(value.transactionHash)) throw invalid();
  return value as DmxRedemptionStatus;
}

export const dmxRedemptionApi = {
  async prepare(body: DmxRedemptionPrepareRequest, session: EthereumSession, signal?: AbortSignal) {
    return await request(DMX_REDEMPTION_PATHS.prepare, { body, session, signal }) as DmxRedemptionPrepareResponse;
  },
  async confirm(body: DmxRedemptionConfirmRequest, expected: Pick<DmxRedemptionStatus, 'requestId' | 'tokenIds'>,
    session: EthereumSession, signal?: AbortSignal) {
    return parseDmxRedemptionStatus(await request(DMX_REDEMPTION_PATHS.confirm, { body, session, signal }), { ...expected, chainId: body.chainId });
  },
  async status(expected: Pick<DmxRedemptionStatus, 'chainId' | 'requestId' | 'tokenIds'>, session: EthereumSession, signal?: AbortSignal) {
    const query = new URLSearchParams({ chainId: String(expected.chainId), requestId: expected.requestId });
    return parseDmxRedemptionStatus(await request(`${DMX_REDEMPTION_PATHS.status}?${query}`, { session, signal }), expected);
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
  if (!record(value) || !Array.isArray(value.burnedIds) || value.failedRequestId !== undefined && !uuid(value.failedRequestId) ||
    value.burnedIds.some(id => typeof id !== 'string' || !isTarotTokenId(Number(id)))) throw unreadableJournal();
  const active = value.active;
  if (active !== null && (!record(active) || !uuid(active.requestId) || !validDmxRedemptionIds(active.tokenIds) ||
    typeof active.addressId !== 'string' || !active.addressId || typeof active.addressFingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(active.addressFingerprint) || !uint(active.createdAt) || typeof active.attempted !== 'boolean' ||
    active.transactionHash !== undefined && !hash(active.transactionHash) || active.prepared !== undefined && !record(active.prepared))) {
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
