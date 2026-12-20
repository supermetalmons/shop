import { regexes } from 'zod/v4/core';
import { normalizeDropFamily } from './deploymentCore.ts';
import type {
  SubscribeToNotificationsRequest,
  SubscribeToNotificationsResponse,
} from './contracts.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
}

export function validateNotificationEmailRecipient(rawEmail: unknown): string | null {
  if (typeof rawEmail !== 'string') return null;
  const email = rawEmail.trim();
  if (email.length > 254 || !regexes.email.test(email)) return null;
  return email;
}

export function normalizeNotificationEmailRecipient(rawEmail: unknown): string | null {
  return validateNotificationEmailRecipient(rawEmail)?.toLowerCase() || null;
}

export function isExactSubscribeToNotificationsRequest(
  value: unknown,
): value is SubscribeToNotificationsRequest {
  if (!isRecord(value) || typeof value.email !== 'string') return false;
  if (hasExactKeys(value, ['email'])) return true;
  return hasExactKeys(value, ['email', 'dropFamily'])
    && typeof value.dropFamily === 'string'
    && value.dropFamily !== 'default'
    && normalizeDropFamily(value.dropFamily) === value.dropFamily;
}

export function isExactSubscribeToNotificationsResponse(
  value: unknown,
): value is SubscribeToNotificationsResponse {
  return isRecord(value) && hasExactKeys(value, ['subscribed']) && value.subscribed === true;
}
