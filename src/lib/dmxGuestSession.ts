import { DMX_GUEST_SESSION_PATH } from '../../shared/ethereum/dmxGuest';
import { createBrowserSessionClient } from './browserSession';

const session = createBrowserSessionClient({storageKey: 'monsDmxGuestSession:v1', lockName: 'monsDmxGuestSession:lock',
  sessionPath: DMX_GUEST_SESSION_PATH});

export const currentDmxGuestSubject = session.currentSubject;
export const subscribeDmxGuestSession = session.subscribe;
export const ensureDmxGuestSession = session.ensureSession;
export const dmxGuestSessionTestHooks = session.testHooks;
