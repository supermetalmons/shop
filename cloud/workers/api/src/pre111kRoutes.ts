import { pre111kRoutes as routes } from '../../../../shared/api/pre111k.js';
import { handlePre111kRequest } from './pre111k.js';
import { trackProviderFetch } from './providerMetrics.js';
import { exactRoute, type ExactWorkerRoute } from './workerRoutes/support.js';

export const pre111kRoutes: readonly ExactWorkerRoute[] = Object.values(routes).map(({ path }) => exactRoute(path, {
  commerceMutation: path === routes.prepare.path, cors: 'ethereum', profileOriginGate: true,
  staff: 'skip', unexpectedError: 'profile',
}, async context => ({ response: await handlePre111kRequest(context.request, context.env, path, {
  fetch: trackProviderFetch(context.dependencies.providerFetch, context.metrics),
}) })));
