import type { StripeCheckoutMarkerStorage } from './stripeCheckoutMarkers';

export const dmxStripeMarkerStorage: StripeCheckoutMarkerStorage = {
  getItem: key => { try { return window.localStorage.getItem(`dmx:${key}`); } catch { return null; } },
  setItem: (key, value) => { try { window.localStorage.setItem(`dmx:${key}`, value); } catch {} },
  removeItem: key => { try { window.localStorage.removeItem(`dmx:${key}`); } catch {} },
};
