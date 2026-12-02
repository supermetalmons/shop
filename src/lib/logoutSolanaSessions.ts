import { logoutAnonymousSession } from './anonymousSession';
import { logoutStaffWalletSession, readStaffWalletSession } from './staffWalletSession';
import { DMX_STRIPE_DROP_ID } from '../../shared/ethereum/dmxStripe';
import { loadStripeCheckoutMarkers } from './stripeCheckoutMarkers';
import { dmxStripeMarkerStorage } from './dmxStripeCheckoutMarkers';
import { ensureDmxGuestSession } from './dmxGuestSession';

const DEFAULT_RUNTIME = {
  logoutAnonymousSession: () => logoutAnonymousSession(async session => {
    if (!session || !loadStripeCheckoutMarkers(dmxStripeMarkerStorage).some(marker =>
      marker.dropId === DMX_STRIPE_DROP_ID && marker.authSubject === session.subject)) return;
    const guest = await ensureDmxGuestSession(true);
    if (guest.subject !== session.subject) throw new Error('Your card order session changed. Reload before signing out.');
  }),
  logoutStaffWalletSession, readStaffWalletSession,
};

export async function logoutSolanaSessions(runtime = DEFAULT_RUNTIME): Promise<void> {
  const staffSession = runtime.readStaffWalletSession();
  const errors: unknown[] = [];
  try {
    await runtime.logoutAnonymousSession();
  } catch (error) {
    errors.push(error);
  }
  if (staffSession) {
    try {
      await runtime.logoutStaffWalletSession(staffSession);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Unable to end all sign-in sessions. Please try again.');
}
