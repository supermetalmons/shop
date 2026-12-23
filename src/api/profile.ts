import { profileRoutes, type DeliveryOrderOwnersRequest, type DeliveryOrderOwnersResponse } from '../../shared/api/profile.ts';
import type { DmxSaleChainId } from '../../shared/ethereum/dmxSale';
import { DMX_CHECKOUT_GUEST_HEADER } from '../../shared/ethereum/dmxStripe';
import type {
  DeliveryOrderSummary,
  GetAdminProfileViewResponse,
  GetProfileStateResponse,
  ProfileAddress,
  ProfileStateProfile,
  ProfileStateSection,
  ReconcileProfileStateRequest,
  ReconcileProfileStateResponse,
  SaveProfileAddressRequest,
} from '../types';
import { parseDeliveryOrderSummary } from '../../shared/deliveryOrderSummary.ts';
import { createProfileAddressId } from '../../shared/profileD1.ts';
import { isBase58Bytes } from '../../shared/solanaRpcProxy.ts';
import {
  DEFAULT_SHIPMENT_PAGE_LIMIT,
  MAX_SHIPMENT_PRESENCE_SELECTORS,
  isShipmentHistoryCursor,
  type ShipmentHistoryCursor,
  type ShipmentHistoryPage,
  type ShipmentPageRequest,
  type ShipmentPresenceRequest,
  type ShipmentPresenceResponse,
} from '../../shared/shipmentHistory.ts';
import { ensureAnonymousSession } from '../lib/anonymousSession';
import { ensureStaffWalletSession } from '../lib/staffWalletSession';
import { endpoint } from './endpoint';
import {
  callProfileApi as defaultCallProfileApi,
  ProfileApiError,
  type AuthenticatedApiCall,
} from './transport';
import {
  hasExactKeys,
  hasExactRequiredAndOptionalKeys,
  isRecord,
} from './validation';

export async function ensureAuthenticated(): Promise<string> {
  const staffSession = await ensureStaffWalletSession();
  if (staffSession) return staffSession.wallet;
  return (await ensureAnonymousSession()).subject;
}

export function profileOrders(value: unknown): DeliveryOrderSummary[] | null {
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

export function parseProfileAddress(value: unknown): ProfileAddress | null {
  if (
    !isRecord(value) ||
    !hasExactRequiredAndOptionalKeys(value, ['id', 'country', 'hint', 'encrypted'], ['countryCode', 'email']) ||
    typeof value.id !== 'string' || !/^[A-Za-z0-9]{20}$/.test(value.id) ||
    typeof value.country !== 'string' || value.country.length > 64 ||
    typeof value.hint !== 'string' || value.hint.length > 256 ||
    typeof value.encrypted !== 'string' || value.encrypted.length > 4096 ||
    (value.countryCode !== undefined && (typeof value.countryCode !== 'string' || value.countryCode.length > 32)) ||
    (value.email !== undefined && (typeof value.email !== 'string' || !value.email || value.email.length > 254))
  ) return null;
  return {
    id: value.id,
    country: value.country,
    hint: value.hint,
    encrypted: value.encrypted,
    ...(typeof value.countryCode === 'string' ? { countryCode: value.countryCode } : {}),
    ...(typeof value.email === 'string' ? { email: value.email } : {}),
  };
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
  if (!isRecord(profile)) return null;
  const keys = Object.keys(profile).sort().join(',');
  if (keys !== 'wallet' && keys !== 'email,wallet') return null;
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

export function parseProfileState(value: unknown): GetProfileStateResponse | null {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value, [
    'responseMode',
    'sessionWallet',
    'profile',
    'shipments',
  ], ['nextCursor'])) return null;
  if (value.responseMode !== 'profile-state') return null;
  const hasCursor = Object.hasOwn(value, 'nextCursor');
  if (hasCursor && value.nextCursor !== null && !isShipmentHistoryCursor(value.nextCursor, typeof value.sessionWallet === 'string' ? value.sessionWallet : undefined)) return null;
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
  if (typeof value.sessionWallet !== 'string' || !isBase58Bytes(value.sessionWallet, 32)) return null;
  const profile = profileStateProfileSection(value.profile, value.sessionWallet);
  const shipments = profileStateShipmentsSection(value.shipments);
  if (!profile || !shipments) return null;
  if (shipments.status === 'error' && hasCursor) return null;
  if (shipments.status === 'ready' && !hasCursor) return null;
  return {
    responseMode: 'profile-state',
    sessionWallet: value.sessionWallet,
    profile,
    shipments,
    ...(hasCursor ? { nextCursor: value.nextCursor as ShipmentHistoryCursor | null } : {}),
  };
}

function shipmentPage(value: unknown, ordersValue: unknown, owner?: string): ShipmentHistoryPage {
  if (!isRecord(value)) throw new Error('Invalid shipment history response');
  const orders = exactProfileOrders(ordersValue);
  if (!orders || (value.nextCursor !== null && !isShipmentHistoryCursor(value.nextCursor, owner))) {
    throw new Error('Invalid shipment history response');
  }
  return { orders, nextCursor: value.nextCursor as ShipmentHistoryCursor | null };
}

const loadState = endpoint(profileRoutes.state, parseProfileState, 'Invalid profile state response');
const saveAddress = endpoint(profileRoutes.addresses, (value, request) => {
  const address = parseProfileAddress(value);
  if (!address || address.encrypted !== request.encrypted || (request.id !== undefined && address.id !== request.id)) return null;
  return address;
}, 'Invalid saved address response');

const authenticate = endpoint(profileRoutes.solanaAuth, (value) => {
  if (!isRecord(value) || !hasExactKeys(value, ['wallet']) || !isBase58Bytes(value.wallet, 32)) return null;
  return { wallet: value.wallet };
}, 'Invalid wallet session response');

const reconcile = endpoint(profileRoutes.reconcile, (value) => {
  if (!isRecord(value) || !hasExactRequiredAndOptionalKeys(value, ['mergedStripeDeliveryOrders'], ['deliveryRecovery']) ||
    !Number.isSafeInteger(value.mergedStripeDeliveryOrders) || Number(value.mergedStripeDeliveryOrders) < 0) return null;
  const recovery = value.deliveryRecovery;
  const mergedStripeDeliveryOrders = Number(value.mergedStripeDeliveryOrders);
  if (recovery === undefined) return { mergedStripeDeliveryOrders };
  if (!isRecord(recovery) || !hasExactKeys(recovery, ['nextCheckAt']) ||
    typeof recovery.nextCheckAt !== 'number' || !Number.isFinite(recovery.nextCheckAt)) return null;
  return { mergedStripeDeliveryOrders, deliveryRecovery: { nextCheckAt: recovery.nextCheckAt } };
}, 'Invalid profile reconciliation response');

const adminProfile = endpoint(profileRoutes.adminProfile, (value, { ownerWallet }) => {
  if (!isRecord(value) || !isRecord(value.profile)) return null;
  const { wallet, email } = value.profile;
  const orders = profileOrders(value.profile.orders);
  if (wallet !== ownerWallet || (email !== undefined && typeof email !== 'string') || !orders) return null;
  return {
    profile: { wallet, ...(email ? { email } : {}), orders },
    nextCursor: shipmentPage(value, orders, ownerWallet).nextCursor,
  };
}, 'Invalid admin profile response');

function parseGuestHistory(value: unknown): ShipmentHistoryPage | null {
  if (!isRecord(value)) return null;
  const orders = profileOrders(value.orders);
  return orders ? shipmentPage(value, orders) : null;
}

const anonymousHistory = endpoint(profileRoutes.anonymousHistory, parseGuestHistory, 'Invalid anonymous Stripe delivery history response');
const dmxHistory = endpoint(profileRoutes.dmxHistory, parseGuestHistory, 'Invalid card shipment history response');

const shipments = endpoint(profileRoutes.shipments, (value, { ownerWallet }) => {
  if (!isRecord(value) || value.responseMode !== 'shipments' || value.wallet !== ownerWallet) return null;
  return { responseMode: 'shipments', wallet: ownerWallet, ...shipmentPage(value, value.orders, ownerWallet) };
}, 'Invalid shipment history response');

const shipmentPresence = endpoint(profileRoutes.shipmentPresence, (value, { stripeSessionIds = [], deliveries = [] }) => {
  if (!isRecord(value) || !hasExactKeys(value, ['stripeSessionIds', 'deliveries']) ||
    !Array.isArray(value.stripeSessionIds) || !value.stripeSessionIds.every(id => typeof id === 'string' && stripeSessionIds.includes(id)) ||
    !Array.isArray(value.deliveries) || !value.deliveries.every(entry =>
      isRecord(entry) && hasExactKeys(entry, ['dropId', 'deliveryId']) &&
      deliveries.some(delivery => delivery.dropId === entry.dropId && delivery.deliveryId === entry.deliveryId))) return null;
  const matchedDeliveries = value.deliveries;
  return {
    stripeSessionIds: [...new Set<string>(value.stripeSessionIds)],
    deliveries: deliveries.filter(delivery => matchedDeliveries.some(entry =>
      entry.dropId === delivery.dropId && entry.deliveryId === delivery.deliveryId)),
  };
}, 'Invalid shipment presence response');

const deliveryOrderOwners = endpoint(profileRoutes.deliveryOrderOwners, (value) => {
  if (!isRecord(value) || !Array.isArray(value.owners) ||
    !value.owners.every(owner => isBase58Bytes(owner, 32)) ||
    (value.nextCursor !== null && typeof value.nextCursor !== 'string') ||
    typeof value.hasMore !== 'boolean') return null;
  return { owners: value.owners, nextCursor: value.nextCursor, hasMore: value.hasMore };
}, 'Invalid delivery order owners response');

function retryableProfileAddressError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'deadline-exceeded' || code === 'unavailable';
}

export async function saveProfileAddressRequest(
  request: SaveProfileAddressRequest,
  call: AuthenticatedApiCall,
): Promise<ProfileAddress> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await saveAddress(call, request);
    } catch (error) {
      if (attempt > 0 || !retryableProfileAddressError(error)) throw error;
    }
  }
  throw new Error('Profile address retry failed');
}

export type ProfileDomainDependencies = {
  callProfileApi: AuthenticatedApiCall;
  createProfileAddressId: typeof createProfileAddressId;
};

export function createProfileApiClient(
  dependencies: ProfileDomainDependencies = {
    callProfileApi: defaultCallProfileApi,
    createProfileAddressId,
  },
) {
  const callProfileApi = dependencies.callProfileApi;
  const createProfileAddressId = dependencies.createProfileAddressId;

  async function saveEncryptedAddress(
    encrypted: string,
    country: string,
    hint: string,
    email?: string,
    countryCode?: string,
  ): Promise<ProfileAddress> {
    const request: SaveProfileAddressRequest = {
      id: createProfileAddressId(),
      encrypted,
      country,
      countryCode,
      hint,
      email,
    };
    return saveProfileAddressRequest(request, callProfileApi);
  }

  async function solanaAuth(
    wallet: string,
    message: string,
    signature: Uint8Array,
  ): Promise<{ wallet: string }> {
    return authenticate(callProfileApi, { wallet, message, signature: Array.from(signature) });
  }

  async function reconcileProfileState(
    options?: ReconcileProfileStateRequest,
  ): Promise<ReconcileProfileStateResponse> {
    const payload: ReconcileProfileStateRequest = {};
    if (options?.mergeStripeDeliveryOrders === true) {
      payload.mergeStripeDeliveryOrders = true;
    }
    if (typeof options?.includeDeliveryRecovery === 'boolean') {
      payload.includeDeliveryRecovery = options.includeDeliveryRecovery;
    }
    return reconcile(callProfileApi, payload);
  }

  async function loadProfileStateFromServer(): Promise<GetProfileStateResponse> {
    return loadState(callProfileApi, { shipmentsPage: { limit: DEFAULT_SHIPMENT_PAGE_LIMIT } });
  }

  async function getAdminProfileView(ownerWallet: string, shipmentsPage: ShipmentPageRequest = {}): Promise<GetAdminProfileViewResponse> {
    return adminProfile(callProfileApi, { ownerWallet, shipmentsPage });
  }

  async function getAnonymousStripeDeliveryHistory(shipmentsPage: ShipmentPageRequest = {}): Promise<ShipmentHistoryPage> {
    return anonymousHistory(callProfileApi, { shipmentsPage });
  }

  async function getDmxStripeDeliveryHistory(shipmentsPage: ShipmentPageRequest = {}, chainId: DmxSaleChainId = 11155111,
    expectedAuthSubject?: string | null): Promise<ShipmentHistoryPage> {
    return dmxHistory(callProfileApi, { shipmentsPage, ...(chainId === 1 ? { chainId } : {}) },
      undefined, { dmxGuestIdentity: true, credentialSubjectHeader: DMX_CHECKOUT_GUEST_HEADER, expectedAuthSubject });
  }

  async function getProfileShipments(ownerWallet: string, page: ShipmentPageRequest = {}): Promise<ShipmentHistoryPage> {
    const { orders, nextCursor } = await shipments(callProfileApi, { ownerWallet, shipmentsPage: page });
    return { orders, nextCursor };
  }

  async function getShipmentPresence(request: ShipmentPresenceRequest): Promise<ShipmentPresenceResponse> {
    const sessions = [...new Set(request.stripeSessionIds ?? [])];
    const deliveries = [...new Map((request.deliveries ?? []).map((delivery) => [
      JSON.stringify([delivery.dropId, delivery.deliveryId]), delivery,
    ])).values()];
    const selectors = [
      ...sessions.map((session) => ({ session })),
      ...deliveries.map((delivery) => ({ delivery })),
    ];
    const result: ShipmentPresenceResponse = { stripeSessionIds: [], deliveries: [] };
    let authSubject: string | undefined;
    for (let offset = 0; offset < selectors.length; offset += MAX_SHIPMENT_PRESENCE_SELECTORS) {
      const batch = selectors.slice(offset, offset + MAX_SHIPMENT_PRESENCE_SELECTORS);
      const stripeSessionIds = batch.flatMap((entry) => 'session' in entry ? [entry.session] : []);
      const deliveryRefs = batch.flatMap((entry) => 'delivery' in entry ? [entry.delivery] : []);
      const response = await shipmentPresence(callProfileApi, {
        ...(request.scope === 'wallet'
          ? { scope: request.scope, expectedWallet: request.expectedWallet }
          : { scope: request.scope }),
        stripeSessionIds, deliveries: deliveryRefs,
      }, undefined, {
        onCredential: (subject) => {
          if (authSubject !== undefined && subject !== authSubject) {
            throw new ProfileApiError({ code: 'auth-subject-changed', message: 'Authentication changed. Please retry.' });
          }
          authSubject = subject;
        },
      });
      result.stripeSessionIds.push(...response.stripeSessionIds);
      result.deliveries.push(...response.deliveries);
    }
    return result;
  }

  async function listDeliveryOrderOwners(options?: DeliveryOrderOwnersRequest): Promise<DeliveryOrderOwnersResponse> {
    const payload: DeliveryOrderOwnersRequest = {};
    if (typeof options?.cursor === 'string' && options.cursor) {
      payload.cursor = options.cursor;
    }
    if (typeof options?.pageSize === 'number' && Number.isFinite(options.pageSize)) {
      payload.pageSize = options.pageSize;
    }
    return deliveryOrderOwners(callProfileApi, payload);
  }

  return {
    getAdminProfileView,
    getAnonymousStripeDeliveryHistory,
    getDmxStripeDeliveryHistory,
    getProfileShipments,
    getShipmentPresence,
    listDeliveryOrderOwners,
    loadProfileStateFromServer,
    reconcileProfileState,
    saveEncryptedAddress,
    solanaAuth,
  };
}

const profileApiClient = createProfileApiClient();

export const {
  getAdminProfileView,
  getAnonymousStripeDeliveryHistory,
  getDmxStripeDeliveryHistory,
  getProfileShipments,
  getShipmentPresence,
  listDeliveryOrderOwners,
  loadProfileStateFromServer,
  reconcileProfileState,
  saveEncryptedAddress,
  solanaAuth,
} = profileApiClient;
