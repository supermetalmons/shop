import type { ApiRequest, ApiResult, AuthenticatedApiPath, AuthenticatedRoute } from '../../shared/api/contracts.ts';
import type { AuthenticatedApiCall, AuthenticatedApiCallOptions } from './transport';

type Decoder<P extends AuthenticatedApiPath> = (value: unknown, request: ApiRequest<P>) => ApiResult<P>;

export function endpoint<P extends AuthenticatedApiPath>(
  route: AuthenticatedRoute<P>,
  ...validation: [decode: Decoder<NoInfer<P>>] | [
    decode: (value: unknown, request: ApiRequest<NoInfer<P>>) => ApiResult<NoInfer<P>> | null,
    invalidResponse: string,
  ]
) {
  const [decode, invalidResponse] = validation;
  return async (
    call: AuthenticatedApiCall,
    request: ApiRequest<P>,
    credentialCapture?: { authSubject?: string },
    options?: AuthenticatedApiCallOptions,
  ): Promise<ApiResult<P>> => {
    const response = decode(await call(route, request, credentialCapture, options), request);
    if (response === null) throw new Error(invalidResponse);
    return response;
  };
}
