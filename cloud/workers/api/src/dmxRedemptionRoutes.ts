import { DMX_REDEMPTION_PATHS } from '../../../../shared/ethereum/dmxRedemption.js';
import { handleDmxRedemptionRequest } from './dmxRedemption.js';
import { trackProviderFetch } from './providerMetrics.js';
import { exactRoute, type WorkerRouteContext } from './workerRoutes/support.js';

export const dmxRedemptionRoutes = Object.values(DMX_REDEMPTION_PATHS).map(path => exactRoute(path, {
  commerceMutation: path !== DMX_REDEMPTION_PATHS.status, cors: 'ethereum', profileOriginGate: true,
  staff: 'skip', unexpectedError: 'profile',
}, async ({ request, env, dependencies, metrics }: WorkerRouteContext) => ({ response: await handleDmxRedemptionRequest(request, env, path,
  { fetch: trackProviderFetch(dependencies.providerFetch, metrics) }) })));
