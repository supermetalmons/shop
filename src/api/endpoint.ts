import type { ApiRequest, ApiResult, AuthenticatedApiPath, AuthenticatedRoute } from '../../shared/api/contracts.ts';
import type { AuthenticatedApiCall, AuthenticatedApiCallOptions } from './transport';

export function endpoint<P extends AuthenticatedApiPath>(
  route: AuthenticatedRoute<P>,
  invalidResponse: string | (() => Error) = 'Invalid API response',
) {
  return async (
    call: AuthenticatedApiCall,
    request: ApiRequest<P>,
    credentialCapture?: { authSubject?: string },
    options?: AuthenticatedApiCallOptions,
  ): Promise<ApiResult<P>> => {
    const response = route.decode(await call(route, request, credentialCapture, options), request);
    if (response === null) {
      throw typeof invalidResponse === 'function' ? invalidResponse() : new Error(invalidResponse);
    }
    return response;
  };
}
