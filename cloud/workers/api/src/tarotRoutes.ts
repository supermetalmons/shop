import { tarotRoutes as contracts } from '../../../../shared/api/tarot.js';
import { handleTarotRequest } from './tarot.js';
import { trackProviderFetch } from './providerMetrics.js';
import { exactRoute, type ExactWorkerRoute } from './workerRoutes/support.js';

export const tarotRoutes: readonly ExactWorkerRoute[] = Object.values(contracts).map(({ path }) => exactRoute(path, {
  commerceMutation: path === contracts.prepare.path || path === contracts.claim.path, cors: 'ethereum', profileOriginGate: true,
  staff: 'skip', unexpectedError: 'profile',
}, async context => ({ response: await handleTarotRequest(context.request, context.env, path, {
  fetch: trackProviderFetch(context.dependencies.providerFetch, context.metrics),
}) })));
