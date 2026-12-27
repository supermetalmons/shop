import { browserSessionRoutes } from '../../shared/api/browserSession';
import { createBrowserSessionClient } from './browserSession';

const session = createBrowserSessionClient({storageKey: 'monsAnonymousSession:v1', lockName: 'monsAnonymousSession:lock',
  route: browserSessionRoutes.anonymous, logoutPath: '/auth/anonymous/logout'});

export const currentAnonymousSession = session.currentSession;
export const currentAnonymousSubject = session.currentSubject;
export const subscribeAnonymousSession = session.subscribe;
export const ensureAnonymousSession = session.ensureSession;
export const logoutAnonymousSession = session.logoutSession;
export const anonymousSessionTestHooks = session.testHooks;
