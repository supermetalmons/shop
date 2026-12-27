import { dmxRedemptionRoutes as routes } from '../../../../shared/api/dmxRedemption.js';
import { handleDmxRedemptionRequest } from './dmxRedemption.js';
import { trackProviderFetch } from './providerMetrics.js';
import { exactRoute, type WorkerRouteContext } from './workerRoutes/support.js';

export const dmxRedemptionRoutes = Object.values(routes).map(({ path, method }) => exactRoute(path, {
  commerceMutation: method === 'POST', cors: 'ethereum', profileOriginGate: true,
  staff: 'skip', unexpectedError: 'profile',
}, async ({ request, env, dependencies, metrics }: WorkerRouteContext) => ({ response: await handleDmxRedemptionRequest(request, env, path,
  { fetch: trackProviderFetch(dependencies.providerFetch, metrics) }) })));
