import type { PreorderCancelRequest, PreorderRecoveryResponse, PreorderStatusResponse } from '../../shared/preorders.ts';
import { preorderRecoveryRoutes } from '../../shared/api/preorderRecovery.ts';
import { endpoint } from '../api/endpoint';
import { callProfileApi, type AuthenticatedApiCall } from '../api/transport';

type ApiDependencies = { authenticatedCall: AuthenticatedApiCall };

const cancelOrder = endpoint(preorderRecoveryRoutes.cancel);
const readStatus = endpoint(preorderRecoveryRoutes.status);

export function createPreorderApi(overrides: Partial<ApiDependencies> = {}) {
  const call = overrides.authenticatedCall ?? callProfileApi;
  const options = { replaySafe: true };
  return {
    cancel(input: PreorderCancelRequest): Promise<PreorderStatusResponse> {
      return cancelOrder(call, input, undefined, options);
    },
    status(preorderId: string, orderId?: string): Promise<PreorderStatusResponse> {
      return readStatus(call, { preorderId, ...(orderId ? { orderId } : {}) }, undefined, options);
    },
    async recoveries(preorderId: string, recoveryCursor?: string): Promise<PreorderRecoveryResponse> {
      const result = await readStatus(call, {
        preorderId, includeRecoveries: true, ...(recoveryCursor ? { recoveryCursor } : {}),
      }, undefined, options);
      if (!('recoveries' in result)) throw new Error('Preorder API returned an invalid response.');
      return result;
    },
  };
}
