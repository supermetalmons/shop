import { parsePositiveDecimalInteger } from './positiveInteger.ts';

const STRIPE_RECEIPT_CLAIM_CODE_PATTERN = /^[A-Z]{6}-\d{10}$/;
const STRIPE_RECEIPT_CLAIM_CODE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const STRIPE_RECEIPT_CLAIM_DIGIT_MAX = 10 ** 10;

export const STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE = 'stripe_receipt_v1';

function normalizedString(value: unknown): string {
  return String(value || '').trim();
}

export function normalizeStripeReceiptClaimCode(code: unknown): string {
  return normalizedString(code).toUpperCase();
}

export function isStripeReceiptClaimCode(code: unknown): boolean {
  return STRIPE_RECEIPT_CLAIM_CODE_PATTERN.test(normalizeStripeReceiptClaimCode(code));
}

export function hasAlphabeticClaimCodeCharacters(code: unknown): boolean {
  return /[A-Za-z]/.test(String(code || ''));
}

export function requireStripeReceiptClaimCode(code: unknown): string {
  const normalized = normalizeStripeReceiptClaimCode(code);
  if (!isStripeReceiptClaimCode(normalized)) {
    throw new Error('Invalid Stripe receipt claim code');
  }
  return normalized;
}

function secureRandomInt(maxExclusive: number): number {
  if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) throw new Error('Invalid random bound');
  const maximum = BigInt(maxExclusive);
  const range = 1n << 64n;
  const limit = range - (range % maximum);
  const bytes = new Uint8Array(8);
  let value: bigint;
  do {
    crypto.getRandomValues(bytes);
    value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  } while (value >= limit);
  return Number(value % maximum);
}

export function generateStripeReceiptClaimCode(): string {
  let prefix = '';
  for (let index = 0; index < 6; index += 1) {
    prefix += STRIPE_RECEIPT_CLAIM_CODE_LETTERS[secureRandomInt(STRIPE_RECEIPT_CLAIM_CODE_LETTERS.length)];
  }
  return `${prefix}-${String(secureRandomInt(STRIPE_RECEIPT_CLAIM_DIGIT_MAX)).padStart(10, '0')}`;
}

export function generateUniqueStripeReceiptClaimCodes(quantity: number): string[] {
  const normalizedQuantity = Math.floor(Number(quantity));
  if (!Number.isFinite(normalizedQuantity) || normalizedQuantity <= 0) {
    throw new Error('Stripe receipt claim code quantity must be positive');
  }
  const codes = new Set<string>();
  while (codes.size < normalizedQuantity) codes.add(generateStripeReceiptClaimCode());
  return [...codes];
}

export function stripeReceiptClaimBoxMapKey(boxId: number): string {
  return `box_${boxId}`;
}

export function stripeReceiptClaimCodeMaybe(rawClaim: unknown): string {
  return rawClaim && typeof rawClaim === 'object' && !Array.isArray(rawClaim) &&
    typeof (rawClaim as { code?: unknown }).code === 'string'
    ? normalizeStripeReceiptClaimCode((rawClaim as { code: string }).code)
    : '';
}

export function buildStripeReceiptClaimsByBoxId(
  claims: Array<{ namespace: string; code: string; boxId: number; status: string }>,
): Record<string, { namespace: string; code: string; boxId: number; status: string }> {
  return Object.fromEntries(claims.map((claim) => [stripeReceiptClaimBoxMapKey(claim.boxId), claim]));
}

export type StripeAssignedIrlClaim = {
  boxId: number;
  boxAssetId: string;
  dudeIds: number[];
};

function plainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

type ClaimMirror = { key?: string; claim: unknown };

function mirrorReference({ key, claim }: ClaimMirror) {
  return key ?? (plainObject(claim) ? claim.boxId : undefined);
}

export function stripeReceiptClaimMirrors(order: Record<string, unknown>) {
  const canonical: ClaimMirror[] = [];
  const legacy: ClaimMirror[] = [];
  const keyed = order.stripeReceiptClaimsByBoxId;
  if (plainObject(keyed)) {
    for (const [key, claim] of Object.entries(keyed)) {
      const list = /^box_[1-9]\d*$/.test(key) ? canonical : legacy;
      list.push({ key: key.replace(/^box_/, ''), claim });
    }
  }
  if (Array.isArray(order.stripeReceiptClaims)) {
    for (const claim of order.stripeReceiptClaims) legacy.push({ claim });
  }
  const plural = canonical.concat(legacy);
  const singular = plainObject(order.stripeReceiptClaim) ? order.stripeReceiptClaim : undefined;
  let singularRef = singular?.boxId;
  if (singularRef === undefined) {
    const code = stripeReceiptClaimCodeMaybe(singular);
    const linked = code && plural.find(row => stripeReceiptClaimCodeMaybe(row.claim) === code);
    const first = Array.isArray(order.items) && order.items[0];
    singularRef = linked ? mirrorReference(linked) : plainObject(first) ? first.refId : undefined;
  }
  return { plural, singular, singularRef };
}

export function normalizeStripeReceiptClaimStatus(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function receiptStatusPriority(value: unknown) {
  const status = normalizeStripeReceiptClaimStatus(value);
  return status === 'claimed' ? 3 : status === 'processing' ? 2 : status === 'pending' ? 1 : 0;
}

function combinedReceiptClaim(claims: Record<string, unknown>[]) {
  const preferred = claims[0];
  if (claims.length === 1) return preferred;
  const preferredCode = stripeReceiptClaimCodeMaybe(preferred);
  const codes = new Set(claims.map(stripeReceiptClaimCodeMaybe).filter(Boolean));
  const code = preferredCode || (codes.size === 1 ? [...codes][0] : '');
  let status = preferred.status;
  for (const claim of claims) {
    const candidate = stripeReceiptClaimCodeMaybe(claim);
    if (candidate && candidate !== code) continue;
    if (!normalizeStripeReceiptClaimStatus(status) || receiptStatusPriority(claim.status) > receiptStatusPriority(status)) {
      status = claim.status;
    }
  }
  return { ...preferred, ...(!preferredCode && code ? { code } : {}), status };
}

export function orderStripeReceiptClaimsByBoxId(
  order: Record<string, unknown>,
  options: {
    includeSingularFallback?: boolean;
    acceptClaim?: (claim: Record<string, unknown>) => boolean;
    directCard?: { figureId: number; receiptAssetId: string };
  } = {},
) {
  const { plural, singular, singularRef } = stripeReceiptClaimMirrors(order);
  const grouped = new Map<number, Record<string, unknown>[]>();
  const { directCard } = options;
  const add = (ref: unknown, claim: unknown) => {
    const id = parsePositiveDecimalInteger(ref);
    if (!id || !plainObject(claim) || (claim.boxId !== undefined && parsePositiveDecimalInteger(claim.boxId) !== id) ||
      (options.acceptClaim && !options.acceptClaim(claim))) return;
    if (directCard && id === directCard.figureId) {
      if (claim.receiptKind !== undefined && claim.receiptKind !== 'figure') return;
      if (claim.figureId !== undefined && parsePositiveDecimalInteger(claim.figureId) !== id) return;
      if (claim.receiptAssetId !== undefined && (typeof claim.receiptAssetId !== 'string' ||
        claim.receiptAssetId.trim() !== directCard.receiptAssetId)) return;
    }
    const claims = grouped.get(id);
    if (claims) claims.push(claim);
    else grouped.set(id, [claim]);
  };
  if (directCard) add(directCard.figureId, singular);
  for (const row of plural) add(mirrorReference(row), row.claim);
  if (options.includeSingularFallback && singular && !directCard) {
    const hasTarget = singular.boxId !== undefined || stripeReceiptClaimCodeMaybe(singular) ||
      (Array.isArray(order.items) && order.items.length === 1);
    if (hasTarget) add(singularRef, singular);
  }
  const selected = new Map<number, Record<string, unknown>>();
  for (const [id, claims] of grouped) selected.set(id, combinedReceiptClaim(claims));
  return selected;
}

export function stripeAssignedIrlClaimForBox(
  order: unknown,
  boxId: number,
  options: { itemsPerBox: number; maxDudeId: number },
): StripeAssignedIrlClaim | null {
  if (!plainObject(order)) return null;
  const normalizedBoxId = parsePositiveDecimalInteger(boxId);
  if (!normalizedBoxId) throw new Error('Stripe IRL claim box id is invalid');
  const expectedCount = Math.floor(Number(options.itemsPerBox));
  if (!Number.isFinite(expectedCount) || expectedCount < 1) throw new Error('Stripe IRL claim itemsPerBox is invalid');
  const maxDudeId = Math.floor(Number(options.maxDudeId));
  if (!Number.isFinite(maxDudeId) || maxDudeId < 1) throw new Error('Stripe IRL claim maxDudeId is invalid');
  const claims = Array.isArray(order.irlClaims) ? order.irlClaims : [];
  const matchingClaims = claims.filter((entry) => plainObject(entry) && parsePositiveDecimalInteger(entry.boxId) === normalizedBoxId);
  if (matchingClaims.length > 1) throw new Error('Stripe IRL claim has duplicate assigned box entries');
  const claim = matchingClaims[0];
  if (!plainObject(claim)) return null;
  if (!Array.isArray(claim.dudeIds)) throw new Error('Stripe IRL claim is missing assigned receipt ids');
  const dudeIds = claim.dudeIds.map(id => parsePositiveDecimalInteger(id) ?? 0);
  if (dudeIds.length !== expectedCount) {
    throw new Error(`Stripe IRL claim has invalid assigned receipt count (expected ${expectedCount})`);
  }
  for (const dudeId of dudeIds) {
    if (!Number.isInteger(dudeId) || dudeId < 1 || dudeId > maxDudeId) {
      throw new Error(`Stripe IRL claim has invalid assigned receipt id: ${dudeId}`);
    }
  }
  if (new Set(dudeIds).size !== dudeIds.length) throw new Error('Stripe IRL claim has duplicate assigned receipt ids');
  const boxAssetId = typeof claim.boxAssetId === 'string' ? claim.boxAssetId.trim() : '';
  if (!boxAssetId) throw new Error('Stripe IRL claim is missing assigned pack receipt asset id');
  return { boxId: normalizedBoxId, boxAssetId, dudeIds };
}
