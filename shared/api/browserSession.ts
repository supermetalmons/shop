import { DMX_GUEST_SESSION_PATH } from '../ethereum/dmxGuest.ts';
import { validatedRoute } from './validatedRoute.ts';
import { isRecord } from './validation.ts';

export type BrowserSession = {
  subject: string;
  refreshedAt: number;
  expiresAt: number;
};

export function isBrowserSessionSubject(value: unknown): value is string {
  return typeof value === 'string' && /^anon:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function session(value: unknown, nowMs: number): BrowserSession | null {
  if (!isRecord(value) || !isBrowserSessionSubject(value.subject)) return null;
  const { subject, refreshedAt, expiresAt } = value;
  if (typeof refreshedAt !== 'number' || !Number.isSafeInteger(refreshedAt) || refreshedAt < 0 ||
    typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= nowMs || refreshedAt > expiresAt) return null;
  return { subject, refreshedAt, expiresAt };
}

export const browserSessionRoutes = {
  anonymous: validatedRoute('/auth/anonymous/session', session),
  dmx: validatedRoute(DMX_GUEST_SESSION_PATH, session),
};
