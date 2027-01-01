import { profileRoutes, type DeliveryOrderOwnersRequest, type DeliveryOrderOwnersResponse } from '../../shared/api/profile.ts';
import type { DmxSaleChainId } from '../../shared/ethereum/dmxSale';
import type { DmxShipmentPage } from '../../shared/ethereum/dmxShipment';
import { DMX_CHECKOUT_GUEST_HEADER } from '../../shared/ethereum/dmxStripe';
import type {
  GetAdminProfileViewResponse,
  GetProfileStateResponse,
  ProfileAddress,
  ReconcileProfileStateRequest,
  ReconcileProfileStateResponse,
  SaveProfileAddressRequest,
} from '../types';
import { createProfileAddressId } from '../../shared/profileD1.ts';
import {
  DEFAULT_SHIPMENT_PAGE_LIMIT,
  MAX_SHIPMENT_PRESENCE_SELECTORS,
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
  type AuthenticatedApiCallOptions,
} from './transport';

export async function ensureAuthenticated(): Promise<string> {
  const staffSession = await ensureStaffWalletSession();
  if (staffSession) return staffSession.wallet;
  return (await ensureAnonymousSession()).subject;
}

const loadState = endpoint(profileRoutes.state, 'Invalid profile state response');
const saveAddress = endpoint(profileRoutes.addresses, 'Invalid saved address response');
const authenticate = endpoint(profileRoutes.solanaAuth, 'Invalid wallet session response');
const reconcile = endpoint(profileRoutes.reconcile, 'Invalid profile reconciliation response');
const adminProfile = endpoint(profileRoutes.adminProfile, 'Invalid admin profile response');
const anonymousHistory = endpoint(profileRoutes.anonymousHistory, 'Invalid anonymous Stripe delivery history response');
const dmxHistory = endpoint(profileRoutes.dmxHistory, 'Invalid card shipment history response');
const shipments = endpoint(profileRoutes.shipments, 'Invalid shipment history response');
const shipmentPresence = endpoint(profileRoutes.shipmentPresence, 'Invalid shipment presence response');
const deliveryOrderOwners = endpoint(profileRoutes.deliveryOrderOwners, 'Invalid delivery order owners response');

function retryableProfileAddressError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'deadline-exceeded' || code === 'unavailable';
}

export async function saveProfileAddressRequest(
  request: SaveProfileAddressRequest,
  call: AuthenticatedApiCall,
  options?: Pick<AuthenticatedApiCallOptions, 'signal' | 'onDispatch'>,
): Promise<ProfileAddress> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await saveAddress(call, request, undefined, options);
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
    options?: Pick<AuthenticatedApiCallOptions, 'signal' | 'onDispatch'>,
  ): Promise<ProfileAddress> {
    const request: SaveProfileAddressRequest = {
      id: createProfileAddressId(),
      encrypted,
      country,
      countryCode,
      hint,
      email,
    };
    return saveProfileAddressRequest(request, callProfileApi, options);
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

  async function getAdminProfileView(ownerWallet: string, shipmentsPage: ShipmentPageRequest = {}, signal?: AbortSignal): Promise<GetAdminProfileViewResponse> {
    return adminProfile(callProfileApi, { ownerWallet, shipmentsPage }, undefined, { signal });
  }

  async function getAnonymousStripeDeliveryHistory(shipmentsPage: ShipmentPageRequest = {}, expectedAuthSubject?: string | null, signal?: AbortSignal): Promise<ShipmentHistoryPage> {
    return anonymousHistory(callProfileApi, { shipmentsPage }, undefined, { expectedAuthSubject, signal });
  }

  async function getDmxStripeDeliveryHistory(shipmentsPage: ShipmentPageRequest = {}, chainId: DmxSaleChainId = 11155111,
    expectedAuthSubject?: string | null, signal?: AbortSignal): Promise<DmxShipmentPage> {
    return dmxHistory(callProfileApi, { shipmentsPage, ...(chainId === 1 ? { chainId } : {}) },
      undefined, { dmxGuestIdentity: true, credentialSubjectHeader: DMX_CHECKOUT_GUEST_HEADER, expectedAuthSubject, signal });
  }

  async function getProfileShipments(ownerWallet: string, page: ShipmentPageRequest = {}, signal?: AbortSignal): Promise<ShipmentHistoryPage> {
    const { orders, nextCursor } = await shipments(callProfileApi, { ownerWallet, shipmentsPage: page }, undefined, { signal });
    return { orders, nextCursor };
  }

  async function getShipmentPresence(request: ShipmentPresenceRequest, expectedAuthSubject?: string | null,
    signal?: AbortSignal): Promise<ShipmentPresenceResponse> {
    const sessions = [...new Set(request.stripeSessionIds ?? [])];
    const deliveries = [...new Map((request.deliveries ?? []).map((delivery) => [
      JSON.stringify([delivery.dropId, delivery.deliveryId]), delivery,
    ])).values()];
    const selectors = [
      ...sessions.map((session) => ({ session })),
      ...deliveries.map((delivery) => ({ delivery })),
    ];
    const result: ShipmentPresenceResponse = { stripeSessionIds: [], deliveries: [] };
    let authSubject = expectedAuthSubject;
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
        signal,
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
