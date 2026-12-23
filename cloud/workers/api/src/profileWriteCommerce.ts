import type { FulfillmentTrackingResponse } from '../../../../shared/contracts.js';
import type { ProfileProviderFetch } from './boundedResponse.js';
import type { D1CommerceRepository } from './commerceRepository.js';

export type ProfileWriteCommerceRepository = Pick<D1CommerceRepository, 'get' | 'run' | 'notificationOutbox'>;

export type FulfillmentStoreContext = {
  nowMs: number;
  repository: ProfileWriteCommerceRepository;
  signal: AbortSignal;
  orderTracking?: { snapshot?: Required<FulfillmentTrackingResponse> };
};

export type CommerceWriteCommon = FulfillmentStoreContext & {
  pauseForRatePoll: (signal: AbortSignal, delayMs: number) => Promise<void>;
  providerFetch: ProfileProviderFetch;
};
