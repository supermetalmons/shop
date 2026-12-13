import type { DmxStripeAllocation } from './dmxStripe.ts';

export type DmxDrainSnapshot = {
  allocatorAddress: string;
  nextNonce: string | null;
  unresolved: number;
  orders: Array<DmxStripeAllocation & { sessionId: string }>;
};

export type DmxDrainPage = {
  sessions: Array<{ sessionId: string; status: string; paymentStatus: string; quantity: number; subtotal: number }>;
  nextCursor: string | null;
};
