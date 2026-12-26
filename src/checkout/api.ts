import { ethereumCommerceRoutes as routes } from '../../shared/api/ethereumCommerce';
import type { EthereumRoute } from '../../shared/api/ethereumRoute';
import { isRecord } from '../../shared/api/validation';
import type { EthereumSession } from '../../shared/ethereum/api';
import {
  ETHEREUM_CHECKOUT_ID, type EthereumCheckoutCreateRequest, type EthereumCheckoutPrepareRequest,
  type EthereumCheckoutSubmissionRequest,
} from '../../shared/ethereum/checkout';
import { EthereumApiError, requestEthereumRoute, type EthereumRequestOptions } from '../ethereum/request';

export class CheckoutApiError extends EthereumApiError {
  constructor(status: number, message: string, readonly blockingCheckoutId: string | null,
    code: string | null = null, rejectedSessionToken: string | null = null) {
    super(status, message, code, rejectedSessionToken);
  }
}

export function checkoutNotFound(error: unknown): boolean {
  return error instanceof CheckoutApiError && error.status === 404 && error.code === 'not-found';
}

function request<Request, Result extends object>(
  route: EthereumRoute<Request, Result>,
  context: NoInfer<Request>,
  options: EthereumRequestOptions & { query?: URLSearchParams },
): Promise<Result> {
  return requestEthereumRoute(route, context, {
    ...options,
    preserveTraitNumbers: true,
    invalidResponse: 'The checkout service returned an invalid response.',
    failure(response, error, session) {
      const blockingId = isRecord(error.details) ? error.details.blockingCheckoutId : null;
      return new CheckoutApiError(response.status, typeof error.message === 'string' ? error.message : 'Couldn’t update checkout. Please try again.',
        typeof blockingId === 'string' && ETHEREUM_CHECKOUT_ID.test(blockingId) ? blockingId : null,
        typeof error.code === 'string' ? error.code : null, response.status === 401 ? session?.token ?? null : null);
    },
  });
}

export const checkoutApi = {
  create(body: EthereumCheckoutCreateRequest, signal?: AbortSignal) {
    return request(routes.create, { ...body, origin: window.location.origin }, { body, signal });
  },
  status(checkoutId: string, signal?: AbortSignal) {
    return request(routes.status, { checkoutId, origin: window.location.origin }, { query: new URLSearchParams({ checkoutId }), signal });
  },
  refresh(checkoutId: string, signal?: AbortSignal) {
    return request(routes.refresh, { checkoutId, origin: window.location.origin }, { body: { checkoutId }, signal });
  },
  prepare(body: EthereumCheckoutPrepareRequest, session: EthereumSession, signal?: AbortSignal) {
    return request(routes.prepare, { ...body, wallet: session.address, chainId: session.chainId }, { body, session, signal });
  },
  submission(body: EthereumCheckoutSubmissionRequest, session: EthereumSession) {
    return request(routes.submission, { ...body, wallet: session.address, chainId: session.chainId, origin: window.location.origin },
      { body, session });
  },
};
