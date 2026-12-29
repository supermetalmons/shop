import type {
  DeliveryOrderSummary, GetAdminProfileViewRequest, GetAdminProfileViewResponse, GetProfileShipmentsResponse,
  GetProfileStateResponse, ProfileAddress, ProfileStateProfile, ProfileStateSection, ReconcileProfileStateRequest,
  ReconcileProfileStateResponse, SaveProfileAddressRequest,
} from '../contracts.ts';
import { parseDeliveryOrderSummary } from '../deliveryOrderSummary.ts';
import { DMX_STRIPE_HISTORY_PATH } from '../ethereum/dmxGuest.ts';
import { isDmxStripeSessionId, parseOrderRevision, validDmxShipment, type DmxShipmentPage } from '../ethereum/dmxShipment.ts';
import { DMX_PRODUCTS, dmxProduct } from '../ethereum/dmxProducts.ts';
import type { DmxSaleChainId } from '../ethereum/dmxSale.ts';
import { parseProfileAddress } from '../profileD1.ts';
import {
  isShipmentHistoryCursor, DEFAULT_SHIPMENT_PAGE_LIMIT,
  type ShipmentHistoryPage, type ShipmentPageRequest,
  type ShipmentPresenceRequest, type ShipmentPresenceResponse,
} from '../shipmentHistory.ts';
import { isBase58Bytes } from '../solanaRpcProxy.ts';
import { validatedRoute } from './validatedRoute.ts';
import { hasExactKeys, hasExactRequiredAndOptionalKeys, isRecord } from './validation.ts';

type HistoryRequest = { shipmentsPage?: ShipmentPageRequest };
type SolanaAuthRequest = { wallet: string; message: string; signature: number[] };
export type DeliveryOrderOwnersRequest = { cursor?: string; pageSize?: number };
export type DeliveryOrderOwnersResponse = { owners: string[]; nextCursor: string | null; hasMore: boolean };

export const profileRoutes = {
  solanaAuth: validatedRoute('/auth/solana', parseWalletSession, 80_000),
  reconcile: validatedRoute('/profile/reconcile', parseReconciliation, 65_000),
  state: validatedRoute('/profile/state', parseProfileState),
  addresses: validatedRoute('/profile/addresses', parseSavedAddress, 80_000),
  shipments: validatedRoute('/profile/shipments', parseShipments),
  shipmentPresence: validatedRoute('/profile/shipment-presence', parseShipmentPresence),
  anonymousHistory: validatedRoute('/profile/anonymous-stripe-delivery-history', parseGuestHistory),
  dmxHistory: validatedRoute(DMX_STRIPE_HISTORY_PATH, parseDmxHistory),
  adminProfile: validatedRoute('/admin/profile', parseAdminProfile),
  deliveryOrderOwners: validatedRoute('/admin/delivery-order-owners', parseDeliveryOrderOwners),
};

function parseWalletSession(value: unknown, request: SolanaAuthRequest): { wallet: string } | null {
  if (!isRecord(value) || !hasExactKeys(value, ['wallet']) ||
    !isBase58Bytes(value.wallet, 32) || value.wallet !== request.wallet) return null;
  return { wallet: value.wallet };
}

function parseReconciliation(value: unknown, _request: ReconcileProfileStateRequest): ReconcileProfileStateResponse | null {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value, ['mergedStripeDeliveryOrders'], ['deliveryRecovery']) ||
    !Number.isSafeInteger(value.mergedStripeDeliveryOrders) || Number(value.mergedStripeDeliveryOrders) < 0) return null;
  const recovery = value.deliveryRecovery;
  const mergedStripeDeliveryOrders = Number(value.mergedStripeDeliveryOrders);
  if (recovery === undefined) return { mergedStripeDeliveryOrders };
  if (!isRecord(recovery) || !hasExactKeys(recovery, ['nextCheckAt']) ||
    typeof recovery.nextCheckAt !== 'number' || !Number.isFinite(recovery.nextCheckAt)) return null;
  return { mergedStripeDeliveryOrders, deliveryRecovery: { nextCheckAt: recovery.nextCheckAt } };
}

function parseSavedAddress(value: unknown, request: SaveProfileAddressRequest): ProfileAddress | null {
  if (!isRecord(value) ||
    !hasExactRequiredAndOptionalKeys(value, ['id', 'country', 'hint', 'encrypted'], ['countryCode', 'email']) ||
    value.encrypted !== request.encrypted || (request.id !== undefined && value.id !== request.id)) return null;
  try {
    return parseProfileAddress(value);
  } catch {
    return null;
  }
}

function profileOrders(value: unknown): DeliveryOrderSummary[] | null {
  if (!Array.isArray(value)) return null;
  const orders = value.map(parseDeliveryOrderSummary);
  return orders.every((order): order is DeliveryOrderSummary => order !== null) ? orders : null;
}

function exactProfileOrders(value: unknown): DeliveryOrderSummary[] | null {
  if (!Array.isArray(value)) return null;
  const required = ['dropId', 'deliveryId', 'status', 'items'] as const;
  const optional = [
    'stripeCheckoutSessionId',
    'createdAt',
    'processingAt',
    'processedAt',
    'fulfillmentStatus',
    'fulfillmentTrackingCode',
    'fulfillmentUpdatedAt',
  ] as const;
  const allowed = new Set<string>([...required, ...optional]);
  const orders: DeliveryOrderSummary[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (!required.every((key) => Object.hasOwn(entry, key))) return null;
    if (!Object.keys(entry).every((key) => allowed.has(key))) return null;
    if (!Array.isArray(entry.items) || !entry.items.every((item) =>
      isRecord(item) && hasExactKeys(item, ['kind', 'refId'])
    )) return null;
    const order = parseDeliveryOrderSummary(entry);
    if (!order) return null;
    orders.push(order);
  }
  return orders;
}

function profileStateErrorSection(value: unknown): ProfileStateSection<never> | null {
  if (!isRecord(value) || !hasExactKeys(value, ['status', 'error']) || value.status !== 'error') return null;
  const error = value.error;
  if (!isRecord(error) || !hasExactKeys(error, ['code', 'message'])) return null;
  if (
    (error.code !== 'deadline-exceeded' && error.code !== 'unavailable') ||
    typeof error.message !== 'string' ||
    !error.message
  ) return null;
  return { status: 'error', error: { code: error.code, message: error.message } };
}

function profileStateProfileSection(
  value: unknown,
  sessionWallet: string,
): ProfileStateSection<ProfileStateProfile> | null {
  const error = profileStateErrorSection(value);
  if (error) return error;
  if (!isRecord(value) || !hasExactKeys(value, ['status', 'value']) || value.status !== 'ready') return null;
  const profile = value.value;
  if (!isRecord(profile) || !hasExactRequiredAndOptionalKeys(profile, ['wallet'], ['email'])) return null;
  if (profile.wallet !== sessionWallet) return null;
  if (
    profile.email !== undefined &&
    (
      typeof profile.email !== 'string' ||
      !profile.email ||
      profile.email.length > 254 ||
      profile.email.trim() !== profile.email
    )
  ) return null;
  return {
    status: 'ready',
    value: {
      wallet: sessionWallet,
      ...(typeof profile.email === 'string' ? { email: profile.email } : {}),
    },
  };
}

function profileStateShipmentsSection(
  value: unknown,
): ProfileStateSection<DeliveryOrderSummary[]> | null {
  const error = profileStateErrorSection(value);
  if (error) return error;
  if (!isRecord(value) || !hasExactKeys(value, ['status', 'value']) || value.status !== 'ready') return null;
  const orders = exactProfileOrders(value.value);
  return orders ? { status: 'ready', value: orders } : null;
}

function parseProfileState(value: unknown, _request: HistoryRequest): GetProfileStateResponse | null {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value, [
    'responseMode',
    'sessionWallet',
    'profile',
    'shipments',
  ], ['nextCursor'])) return null;
  if (value.responseMode !== 'profile-state') return null;
  const hasCursor = Object.hasOwn(value, 'nextCursor');
  if (value.sessionWallet === null) {
    return value.profile === null && value.shipments === null && hasCursor && value.nextCursor === null
      ? {
          responseMode: 'profile-state',
          sessionWallet: null,
          profile: null,
          shipments: null,
          nextCursor: null,
        }
      : null;
  }
  if (!isBase58Bytes(value.sessionWallet, 32)) return null;
  const profile = profileStateProfileSection(value.profile, value.sessionWallet);
  const shipments = profileStateShipmentsSection(value.shipments);
  if (!profile || !shipments) return null;
  const state = { responseMode: 'profile-state' as const, sessionWallet: value.sessionWallet, profile, shipments };
  if (shipments.status === 'error') return hasCursor ? null : state;
  if (!hasCursor || (value.nextCursor !== null && !isShipmentHistoryCursor(value.nextCursor, value.sessionWallet))) return null;
  return { ...state, nextCursor: value.nextCursor };
}

function shipmentPage(value: Record<string, unknown>, orders: DeliveryOrderSummary[] | null, owner?: string): ShipmentHistoryPage {
  if (!orders || (value.nextCursor !== null && !isShipmentHistoryCursor(value.nextCursor, owner))) {
    throw new Error('Invalid shipment history response');
  }
  return { orders, nextCursor: value.nextCursor };
}

function parseAdminProfile(value: unknown, { ownerWallet }: GetAdminProfileViewRequest): GetAdminProfileViewResponse | null {
  if (!isRecord(value) || !isRecord(value.profile)) return null;
  const { wallet, email } = value.profile;
  const orders = profileOrders(value.profile.orders);
  if (wallet !== ownerWallet || (email !== undefined && typeof email !== 'string') || !orders) return null;
  return {
    profile: { wallet, ...(email ? { email } : {}), orders },
    nextCursor: shipmentPage(value, orders, ownerWallet).nextCursor,
  };
}

function parseGuestHistory(value: unknown, _request: HistoryRequest): ShipmentHistoryPage | null {
  if (!isRecord(value)) return null;
  const orders = profileOrders(value.orders);
  return orders ? shipmentPage(value, orders) : null;
}

function parseDmxHistory(value: unknown, request: HistoryRequest & { chainId?: DmxSaleChainId }): DmxShipmentPage | null {
  if (!isRecord(value) || !Array.isArray(value.orders)) return null;
  const { dropId, chainId } = dmxProduct(request.chainId ?? DMX_PRODUCTS.sepolia.chainId);
  const page: DmxShipmentPage | null = parseGuestHistory(value, request);
  if (!page) return null;
  if (page.nextCursor && page.nextCursor.documentPath.split('/')[1] !== dropId) return null;
  const cursor = request.shipmentsPage?.cursor;
  if (page.nextCursor && cursor && (page.nextCursor.owner !== cursor.owner || page.nextCursor.sortAtMs > cursor.sortAtMs ||
    page.nextCursor.sortAtMs === cursor.sortAtMs && page.nextCursor.documentPath >= cursor.documentPath)) return null;
  const sessions = new Set<string>();
  for (const [index, delivery] of page.orders.entries()) {
    const raw = value.orders[index];
    if (raw.orderRevision === undefined) continue;
    const revision = parseOrderRevision(raw.orderRevision);
    const id = delivery.stripeCheckoutSessionId;
    if (!id || sessions.has(id) || !revision?.delivery || delivery.status !== 'ready_to_ship' ||
      !validDmxShipment(raw, delivery, chainId)) return null;
    sessions.add(id);
    delivery.orderRevision = revision;
  }
  if (value.disputes !== undefined) {
    if (!Array.isArray(value.disputes) || value.disputes.length + page.orders.length >
      (request.shipmentsPage?.limit ?? DEFAULT_SHIPMENT_PAGE_LIMIT)) return null;
    page.disputes = [];
    for (const entry of value.disputes) {
      if (!isRecord(entry) || !isDmxStripeSessionId(entry.sessionId, chainId) || sessions.has(entry.sessionId)) return null;
      const revision = parseOrderRevision(entry.revision);
      if (!revision) return null;
      sessions.add(entry.sessionId);
      page.disputes.push({ sessionId: entry.sessionId, revision });
    }
  }
  return page;
}

function parseShipments(value: unknown, { ownerWallet }: HistoryRequest & { ownerWallet: string }): GetProfileShipmentsResponse | null {
  if (!isRecord(value) || value.responseMode !== 'shipments' || value.wallet !== ownerWallet) return null;
  return { responseMode: 'shipments', wallet: ownerWallet, ...shipmentPage(value, exactProfileOrders(value.orders), ownerWallet) };
}

function parseShipmentPresence(
  value: unknown,
  { stripeSessionIds = [], deliveries = [] }: ShipmentPresenceRequest,
): ShipmentPresenceResponse | null {
  if (!isRecord(value) || !hasExactKeys(value, ['stripeSessionIds', 'deliveries']) ||
    !Array.isArray(value.stripeSessionIds) || !value.stripeSessionIds.every(id => typeof id === 'string' && stripeSessionIds.includes(id)) ||
    !Array.isArray(value.deliveries)) return null;
  const matched = new Set<number>();
  for (const entry of value.deliveries) {
    if (!isRecord(entry) || !hasExactKeys(entry, ['dropId', 'deliveryId'])) return null;
    const index = deliveries.findIndex(delivery => delivery.dropId === entry.dropId && delivery.deliveryId === entry.deliveryId);
    if (index < 0) return null;
    matched.add(index);
  }
  return {
    stripeSessionIds: [...new Set<string>(value.stripeSessionIds)],
    deliveries: deliveries.filter((_, index) => matched.has(index)),
  };
}

function parseDeliveryOrderOwners(value: unknown, _request: DeliveryOrderOwnersRequest): DeliveryOrderOwnersResponse | null {
  if (!isRecord(value) || !Array.isArray(value.owners) ||
    !value.owners.every(owner => isBase58Bytes(owner, 32)) ||
    (value.nextCursor !== null && typeof value.nextCursor !== 'string') ||
    typeof value.hasMore !== 'boolean') return null;
  return { owners: value.owners, nextCursor: value.nextCursor, hasMore: value.hasMore };
}
