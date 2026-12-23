import type {
  PreorderCancelRequest, PreorderPrepareResponse, PreorderRecoveryResponse, PreorderStatusResponse,
} from '../preorders.ts';
import { route } from './route.ts';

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
type StatusRequest = CollectionRequest & (
  | { orderId?: string; includeRecoveries?: never; recoveryCursor?: never }
  | { orderId?: never; includeRecoveries: true; recoveryCursor?: string }
);

export const preorderRoutes = {
  availability: route<CollectionRequest, AvailabilityResponse>()('/preorders/availability', 65_000),
  prepare: route<PrepareRequest, PreorderPrepareResponse>()('/preorders/prepare', 65_000),
  submit: route<SubmitRequest, PreorderStatusResponse>()('/preorders/submit', 65_000),
  cancel: route<PreorderCancelRequest, PreorderStatusResponse>()('/preorders/cancel', 65_000),
  status: route<StatusRequest, PreorderStatusResponse | PreorderRecoveryResponse>()('/preorders/status', 65_000),
};
