import { isAdminIrlRedeemDeliveryOrderSource, isInternalReceiptDeliveryOrderSource } from './fulfillmentSources.ts';
import { parseLegacyPositiveInteger, parsePositiveDecimalInteger } from './positiveInteger.ts';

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

function stripeReceiptClaimMirrors(order: Record<string, unknown>, direct?: DirectCard) {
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
  if (singularRef === undefined && direct) singularRef = direct.figureId;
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

type Data = Record<string, unknown>;
type DirectCard = { figureId: number; receiptAssetId: string };

function uniqueReferences(rows: unknown, field: 'refId' | 'boxId', kind?: 'dude' | 'box') {
  const byId = new Map<number, Data | null>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!plainObject(row) || (kind && row.kind !== kind)) continue;
    const exact = parsePositiveDecimalInteger(row[field]);
    const id = exact ?? parseLegacyPositiveInteger(row[field]);
    if (id !== null) byId.set(id, exact !== null && !byId.has(id) ? row : null);
  }
  return byId;
}

function receiptPack(entry: Data | null | undefined, boxId: number) {
  if (entry === null) return null;
  if (!Array.isArray(entry?.dudeIds) || !entry.dudeIds.length) {
    const assetId = entry?.boxAssetId;
    if (assetId != null && (typeof assetId !== 'string' || !assetId.trim())) return null;
    return { flow: 'legacy_pack' as const, assetId: assetId?.trim(), figureIds: [] };
  }
  try {
    const pack = stripeAssignedIrlClaimForBox({ irlClaims: [entry] }, boxId, {
      itemsPerBox: entry.dudeIds.length, maxDudeId: Number.MAX_SAFE_INTEGER,
    });
    return pack && { flow: 'openable_pack' as const, assetId: pack.boxAssetId, figureIds: pack.dudeIds };
  } catch {
    return null;
  }
}

export function stripeReceiptPackAssignment(claims: unknown, boxId: number) {
  return receiptPack(uniqueReferences(claims, 'boxId').get(boxId), boxId);
}

function indexMirrors(order: Data, direct?: DirectCard) {
  const { stripeReceiptClaimsByBoxId: keyed, stripeReceiptClaims: listed, stripeReceiptClaim: single } = order;
  if ((keyed !== undefined && !plainObject(keyed)) || (listed !== undefined && !Array.isArray(listed)) ||
    (single !== undefined && !plainObject(single))) return null;
  const { plural, singular, singularRef } = stripeReceiptClaimMirrors(order, direct);
  const rows = new Map<number, Data[]>();
  const listedIds = new Set<number>();
  const invalid = new Set<number>();
  const codeOwners = new Map<string, number | null>();
  const identify = (raw: unknown) => {
    const id = parsePositiveDecimalInteger(raw);
    if (!id) {
      const alias = parseLegacyPositiveInteger(raw);
      if (alias) invalid.add(alias);
    }
    return id;
  };
  for (const { key, claim } of plural) {
    const nested = plainObject(claim) ? identify(claim.boxId) : null;
    const id = key === undefined ? nested : identify(key);
    const code = stripeReceiptClaimCodeMaybe(claim);
    if (code) {
      const previous = codeOwners.get(code);
      codeOwners.set(code, previous === undefined || previous === id ? id : null);
    }
    if (!id || !plainObject(claim) || (claim.boxId !== undefined && nested !== id)) {
      if (id) invalid.add(id);
      if (nested) invalid.add(nested);
      continue;
    }
    if (key === undefined) {
      if (listedIds.has(id)) invalid.add(id);
      listedIds.add(id);
    }
    const claims = rows.get(id);
    if (claims) claims.push(claim);
    else rows.set(id, [claim]);
  }
  const singularId = singular ? identify(singularRef) : parsePositiveDecimalInteger(singularRef);
  if (direct && singularId !== direct.figureId) return null;
  const singularCode = stripeReceiptClaimCodeMaybe(singular);
  if (!singularCode && singular?.boxId !== undefined && !singularId) return null;
  return { rows, invalid, codeOwners, hasPlural: plural.length > 0, singular, singularCode, singularId, singularRef };
}

type ReceiptOrderSelection = {
  code?: string;
  recipient?: string;
  reserved?: boolean;
  requireItem?: boolean;
  requireAsset?: boolean;
  assignedAsset?: unknown;
};

export function createStripeReceiptOrderResolver(order: Data, direct?: DirectCard) {
  const index = indexMirrors(order, direct);
  const items = uniqueReferences(order.items, 'refId', direct ? 'dude' : 'box');
  const assignments = uniqueReferences(order.irlClaims, 'boxId');
  return (boxId: number, options: ReceiptOrderSelection = {}) => {
    if (!index || index.invalid.has(boxId) || boxId > 0xffff_ffff) return 'inconsistent' as const;
    const { singular, singularCode, singularId, singularRef, hasPlural, codeOwners } = index;
    const plural = index.rows.get(boxId);
    const sameBox = singularId === boxId;
    const explicitBox = singular?.boxId !== undefined && sameBox;
    const claims = [...(plural ?? [])];
    if (singular && (sameBox || singularCode === options.code || !plural)) claims.push(singular);

    let code = options.code ?? '';
    let recipient: unknown = options.recipient;
    let status = '';
    for (const claim of claims) {
      if (direct && ((claim.receiptKind !== undefined && claim.receiptKind !== 'figure') ||
        (claim.figureId !== undefined && parsePositiveDecimalInteger(claim.figureId) !== direct.figureId) ||
        (claim.receiptAssetId !== undefined && (typeof claim.receiptAssetId !== 'string' ||
          claim.receiptAssetId.trim() !== direct.receiptAssetId)))) return 'inconsistent' as const;
      if (claim.code != null && typeof claim.code !== 'string') return 'inconsistent' as const;
      const candidate = stripeReceiptClaimCodeMaybe(claim);
      if (candidate && code && candidate !== code) return 'mismatch' as const;
      code ||= candidate;
      if (claim.recipient != null && recipient != null && claim.recipient !== recipient) return 'inconsistent' as const;
      recipient ??= claim.recipient;
      if (!status || receiptStatusPriority(claim.status) > receiptStatusPriority(status)) {
        status = normalizeStripeReceiptClaimStatus(claim.status);
      }
    }
    const linkedBox = codeOwners.get(code);
    if (linkedBox !== undefined && linkedBox !== boxId) return 'inconsistent' as const;
    if (singular && singularCode === code && singularRef !== undefined && !sameBox) return 'inconsistent' as const;
    const item = items.get(boxId);
    if (!options.reserved) {
      if (!plural && hasPlural) return 'mismatch' as const;
      if (!plural && (singular || options.code) && singularRef !== undefined && !sameBox) return 'inconsistent' as const;
      const needsFirstBox = code !== '' && !direct && !explicitBox && linkedBox === undefined;
      if (needsFirstBox && Array.isArray(order.items) && order.items[0] !== item) return 'inconsistent' as const;
    }
    if (options.recipient == null && recipient != null && !receiptStatusPriority(status)) return 'recipient-required' as const;

    const assignment = assignments.get(boxId);
    const pack = direct ? { flow: 'direct_figure' as const, assetId: direct.receiptAssetId, figureIds: [direct.figureId] }
      : receiptPack(assignment, boxId);
    if (!pack) return 'inconsistent' as const;
    const assetId = pack.assetId ?? (typeof options.assignedAsset === 'string' ? options.assignedAsset.trim() : options.assignedAsset);
    const requiresAsset = options.requireAsset || isAdminIrlRedeemDeliveryOrderSource(order.source) ||
      (isInternalReceiptDeliveryOrderSource(order.source) && assetId != null);
    if (!item && (order.items !== undefined || options.requireItem || requiresAsset)) return 'inconsistent' as const;
    if (requiresAsset && item?.assetId == null) return 'inconsistent' as const;
    if (item?.assetId != null && (typeof item.assetId !== 'string' || !item.assetId.trim() ||
      (assetId != null && item.assetId.trim() !== assetId))) return 'inconsistent' as const;
    if (direct && (direct.figureId !== boxId || singular?.receiptKind !== 'figure' ||
      singular.receiptAssetId !== direct.receiptAssetId || parsePositiveDecimalInteger(singular.figureId) !== direct.figureId)) {
      return 'inconsistent' as const;
    }
    return {
      code, status, item, pack,
      updatePluralOrderClaim: Boolean(plural),
      updateSingularOrderClaim: !!direct || !plural || singularCode === code || explicitBox,
    };
  };
}
