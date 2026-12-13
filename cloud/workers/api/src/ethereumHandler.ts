import { ethereumRequestOrigin, limitEthereumRequest } from './ethereumAuth.js';
import { ethereumErrorResponse, EthereumApiError } from './ethereumError.js';
import type { EthereumEnvironment, EthereumRequestContext } from './ethereumRuntime.js';
import { jsonResponse } from './httpResponse.js';
import { isAllowedEthereumCheckoutStatusOrigin } from './ethereumCheckoutOrigin.js';
import { ethereumRouteDefinition, unregisteredEthereumHandler, type EthereumRequestDependencies } from './ethereumRouteDefinitions.js';
import { ethereumProviderApiError, RpcProviderError } from './ethereumProvider.js';
import { ProviderBudgetUnavailable } from './ethereumProviderBudget.js';

export async function handleEthereumRequest(request: Request, env: EthereumEnvironment, path: string,
  dependencies: EthereumRequestDependencies = {}): Promise<Response> {
  try {
    const route = ethereumRouteDefinition(path);
    const methods: readonly string[] = route?.methods || ['POST'];
    if (!methods.includes(request.method)) return jsonResponse({ ok: false, error: { code: 'invalid-argument', message: 'Method not allowed.' } }, 405,
      { headers: { Allow: [...methods, 'OPTIONS'].join(', ') } });
    const isAllowedOrigin = route && route.originPolicy !== 'profile'
      ? isAllowedEthereumCheckoutStatusOrigin : undefined;
    ethereumRequestOrigin(request, isAllowedOrigin);
    if (request.method === 'POST' && request.headers.get('X-Mons-CSRF') !== '1') {
      throw new EthereumApiError('permission-denied', 'Invalid Ethereum request.');
    }
    const context: EthereumRequestContext = { env, nowMs: (dependencies.nowMs || Date.now)(),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]), fetch: dependencies.fetch || ((input, init) => fetch(input, init)) };
    if (route?.publicRateLimit) await limitEthereumRequest(request, context, path, env.PUBLIC_SHOP_RATE_LIMITER, isAllowedOrigin);
    const handler = route?.handler ?? unregisteredEthereumHandler(path);
    const result = await handler(request, context, path, dependencies);
    return jsonResponse(result, 200);
  } catch (error) {
    if (request.signal.aborted) throw request.signal.reason;
    if (error instanceof RpcProviderError || error instanceof ProviderBudgetUnavailable) return ethereumErrorResponse(ethereumProviderApiError(error));
    if (!(error instanceof EthereumApiError)) console.error({ event: 'ethereum_request_failed', path,
      errorName: error instanceof Error ? error.name : 'UnknownError' });
    return ethereumErrorResponse(error);
  }
}
