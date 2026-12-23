import type {
  GetAdminProfileViewRequest, GetAdminProfileViewResponse, GetProfileShipmentsResponse,
  GetProfileStateResponse, ProfileAddress, ReconcileProfileStateRequest,
  ReconcileProfileStateResponse, SaveProfileAddressRequest,
} from '../contracts.ts';
import { DMX_STRIPE_HISTORY_PATH } from '../ethereum/dmxGuest.ts';
import type { DmxSaleChainId } from '../ethereum/dmxSale.ts';
import type {
  ShipmentHistoryPage, ShipmentPageRequest, ShipmentPresenceRequest, ShipmentPresenceResponse,
} from '../shipmentHistory.ts';
import { route } from './route.ts';

type HistoryRequest = { shipmentsPage?: ShipmentPageRequest };
type SolanaAuthRequest = { wallet: string; message: string; signature: number[] };
export type DeliveryOrderOwnersRequest = { cursor?: string; pageSize?: number };
export type DeliveryOrderOwnersResponse = { owners: string[]; nextCursor: string | null; hasMore: boolean };

export const profileRoutes = {
  solanaAuth: route<SolanaAuthRequest, { wallet: string }>()('/auth/solana', 80_000),
  reconcile: route<ReconcileProfileStateRequest, ReconcileProfileStateResponse>()('/profile/reconcile', 65_000),
  state: route<HistoryRequest, GetProfileStateResponse>()('/profile/state'),
  addresses: route<SaveProfileAddressRequest, ProfileAddress>()('/profile/addresses', 80_000),
  shipments: route<HistoryRequest & { ownerWallet: string }, GetProfileShipmentsResponse>()('/profile/shipments'),
  shipmentPresence: route<ShipmentPresenceRequest, ShipmentPresenceResponse>()('/profile/shipment-presence'),
  anonymousHistory: route<HistoryRequest, ShipmentHistoryPage>()('/profile/anonymous-stripe-delivery-history'),
  dmxHistory: route<HistoryRequest & { chainId?: DmxSaleChainId }, ShipmentHistoryPage>()(DMX_STRIPE_HISTORY_PATH),
  adminProfile: route<GetAdminProfileViewRequest, GetAdminProfileViewResponse>()('/admin/profile'),
  deliveryOrderOwners: route<DeliveryOrderOwnersRequest, DeliveryOrderOwnersResponse>()('/admin/delivery-order-owners'),
};
