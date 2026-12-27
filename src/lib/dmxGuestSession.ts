import { browserSessionRoutes } from '../../shared/api/browserSession';
import { createBrowserSessionClient } from './browserSession';

const session = createBrowserSessionClient({storageKey: 'monsDmxGuestSession:v1', lockName: 'monsDmxGuestSession:lock',
  route: browserSessionRoutes.dmx});

export const currentDmxGuestSubject = session.currentSubject;
export const subscribeDmxGuestSession = session.subscribe;
export const ensureDmxGuestSession = session.ensureSession;
export const dmxGuestSessionTestHooks = session.testHooks;
