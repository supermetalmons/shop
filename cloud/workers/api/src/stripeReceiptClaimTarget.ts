import { normalizeDropId } from '../../../../shared/deploymentCore.js';
import {
  isAdminIrlRedeemDeliveryOrderSource, isInternalReceiptDeliveryOrderSource, isReceiptClaimDeliveryOrderSource,
} from '../../../../shared/fulfillmentSources.js';
import { parseLegacyPositiveInteger, parsePositiveDecimalInteger } from '../../../../shared/positiveInteger.js';
import {
  normalizeStripeReceiptClaimStatus, stripeAssignedIrlClaimForBox, stripeReceiptClaimBoxMapKey,
  stripeReceiptClaimCodeMaybe, stripeReceiptClaimMirrors,
} from '../../../../shared/stripeReceiptClaims.js';
import { isRecord } from './dataAccess.js';
import { dropDeliveryOrderPath } from './dropPaths.js';
import { StripeReceiptClaimError } from './stripeReceiptClaimErrors.js';
import type { StartedClaim } from './stripeReceiptClaimStore.js';
import type { ReceiptClaimWorkflowState } from './stripeReceiptClaimWorkflowState.js';

function sameReceiptIds(actual: unknown, expected: number[]): boolean {
  return Array.isArray(actual) && actual.length === expected.length &&
    actual.every((id, index) => parsePositiveDecimalInteger(id) === expected[index]);
}

export class StripeReceiptClaimTargetError extends StripeReceiptClaimError {
  constructor() {
    super('failed-precondition', 'Receipt claim target is inconsistent.');
  }
}

function inconsistentTarget(): never {
  throw new StripeReceiptClaimTargetError();
}

function matchesReceiptReference(value: unknown, expected: number): boolean {
  const id = parsePositiveDecimalInteger(value);
  if (id !== null) return id === expected;
  if (parseLegacyPositiveInteger(value) === expected) inconsistentTarget();
  return false;
}

type MirrorSelection = Pick<StartedClaim, 'updatePluralOrderClaim' | 'updateSingularOrderClaim'>;
type ClaimCandidate = Omit<StartedClaim, keyof MirrorSelection>;

function orderMirrors(
  order: Record<string, unknown>, code: string, boxId: number, recipient: string, reserved?: ReceiptClaimWorkflowState,
): MirrorSelection {
  const { stripeReceiptClaimsByBoxId: keyed, stripeReceiptClaims: listed, stripeReceiptClaim: singular } = order;
  if ((keyed !== undefined && !isRecord(keyed)) || (listed !== undefined && !Array.isArray(listed)) ||
    (singular !== undefined && !isRecord(singular))) inconsistentTarget();

  const conflictingCode = () => {
    if (reserved) inconsistentTarget();
    throw new StripeReceiptClaimError('failed-precondition', 'Receipt order claim code mismatch.');
  };
  const checkRecipient = (claim: Record<string, unknown>) => {
    if (claim.recipient != null && claim.recipient !== recipient) inconsistentTarget();
  };
  let plural = false;
  let inList = false;
  const { plural: mirrors, singularRef } = stripeReceiptClaimMirrors(order);
  for (const { key, claim } of mirrors) {
    const sameId = isRecord(claim) && matchesReceiptReference(claim.boxId, boxId);
    const claimCode = stripeReceiptClaimCodeMaybe(claim);
    const matches = key === undefined ? sameId : matchesReceiptReference(key, boxId);
    if (!matches) {
      if (sameId || claimCode === code) inconsistentTarget();
      continue;
    }
    if (!isRecord(claim) || (claim.boxId !== undefined && !sameId)) inconsistentTarget();
    if (claimCode && claimCode !== code) conflictingCode();
    checkRecipient(claim);
    if (key === undefined) {
      if (inList) inconsistentTarget();
      inList = true;
    }
    plural = true;
  }
  const singularCode = stripeReceiptClaimCodeMaybe(singular);
  const id = singular?.boxId;
  const sameBox = !!singular && matchesReceiptReference(singularRef, boxId);
  if (singularCode === code && singularRef !== undefined && !sameBox) inconsistentTarget();
  if (!singularCode && id !== undefined && !parsePositiveDecimalInteger(id)) inconsistentTarget();
  if (singularCode && singularCode !== code && sameBox) conflictingCode();
  if (singular && (singularCode === code || sameBox || !plural)) checkRecipient(singular);

  if (reserved) {
    const { updatePluralOrderClaim, updateSingularOrderClaim } = reserved.claim;
    const check = (claim: unknown) => {
      if (!isRecord(claim) || stripeReceiptClaimCodeMaybe(claim) !== code || parsePositiveDecimalInteger(claim.boxId) !== boxId ||
        normalizeStripeReceiptClaimStatus(claim.status) !== 'processing' || claim.recipient !== recipient) inconsistentTarget();
    };
    if (updatePluralOrderClaim) check(keyed?.[stripeReceiptClaimBoxMapKey(boxId)]);
    if (updateSingularOrderClaim) check(singular);
    if (!updatePluralOrderClaim && !updateSingularOrderClaim) inconsistentTarget();
    return { updatePluralOrderClaim, updateSingularOrderClaim };
  }
  if (plural) return { updatePluralOrderClaim: true, updateSingularOrderClaim: singularCode === code || (id !== undefined && sameBox) };
  if (mirrors.length || (singularCode && singularCode !== code)) conflictingCode();
  if (singularRef !== undefined && parsePositiveDecimalInteger(singularRef) !== boxId) inconsistentTarget();
  return { updatePluralOrderClaim: false, updateSingularOrderClaim: true };
}

function receiptOrderItem(started: ClaimCandidate, order: Record<string, unknown>, assignedAsset: unknown) {
  const kind = started.directFigureReceipt ? 'dude' : 'box';
  const { items } = order;
  const requiresAsset = started.orderItemBinding === 'asset' || isAdminIrlRedeemDeliveryOrderSource(order.source) ||
    (isInternalReceiptDeliveryOrderSource(order.source) && assignedAsset != null) ||
    (started.legacyBoxAssetId !== undefined && assignedAsset == null);
  if (items === undefined && !started.orderItemBinding && !requiresAsset) return;
  if (!Array.isArray(items)) inconsistentTarget();
  let match: Record<string, unknown> | undefined;
  for (const item of items) {
    if (!isRecord(item) || item.kind !== kind || !matchesReceiptReference(item.refId, started.boxId)) continue;
    if (match) inconsistentTarget();
    match = item;
  }
  if (!match || (requiresAsset && match.assetId == null)) inconsistentTarget();
  return match;
}

function packAssignment(claims: unknown, boxId: number) {
  let entry: Record<string, unknown> | undefined;
  for (const value of Array.isArray(claims) ? claims : []) {
    if (!isRecord(value) || !matchesReceiptReference(value.boxId, boxId)) continue;
    if (entry) inconsistentTarget();
    entry = value;
  }
  if (!Array.isArray(entry?.dudeIds) || !entry.dudeIds.length) {
    const assetId = entry?.boxAssetId;
    if (assetId != null && (typeof assetId !== 'string' || !assetId.trim())) inconsistentTarget();
    return { flow: 'legacy_pack' as const, assetId: assetId?.trim(), figureIds: [] };
  }
  try {
    const pack = stripeAssignedIrlClaimForBox({ irlClaims: [entry] }, boxId, {
      itemsPerBox: entry.dudeIds.length, maxDudeId: Number.MAX_SAFE_INTEGER,
    });
    return pack ? { flow: 'openable_pack' as const, assetId: pack.boxAssetId, figureIds: pack.dudeIds } : inconsistentTarget();
  } catch {
    return inconsistentTarget();
  }
}

type NewReservation = { claim: ClaimCandidate; code: string; order: Record<string, unknown>; recipient: string };

export function resolveReceiptClaimTarget(
  input: ReceiptClaimWorkflowState | NewReservation,
  fields: Record<string, unknown> = {},
  delivery?: { order: Record<string, unknown>; code: string },
) {
  const { claim: started } = input;
  const reserved = 'phase' in input ? input : undefined;
  const source = 'phase' in input ? delivery : input;
  const order = source?.order;
  const { submission, result } = reserved ?? {};
  if (started.orderPath !== dropDeliveryOrderPath(started.dropId, started.deliveryId)) inconsistentTarget();
  if (order && !isReceiptClaimDeliveryOrderSource(order.source)) {
    if (reserved) inconsistentTarget();
    throw new StripeReceiptClaimError('failed-precondition', 'Claim code is not for a receipt claim order.');
  }
  if (order && ((order.dropId != null && (typeof order.dropId !== 'string' || normalizeDropId(order.dropId) !== started.dropId)) ||
    (fields.source != null && fields.source !== order.source) ||
    (order.deliveryId !== undefined && parsePositiveDecimalInteger(order.deliveryId) !== started.deliveryId))) inconsistentTarget();
  const mirrors = source ? orderMirrors(source.order, source.code, started.boxId, input.recipient, reserved) : reserved?.claim;
  if (!mirrors) inconsistentTarget();
  const direct = started.directFigureReceipt;
  if (direct && direct.figureId !== started.boxId) inconsistentTarget();
  const { flow, assetId, figureIds } = direct
    ? { flow: 'direct_figure' as const, assetId: direct.receiptAssetId, figureIds: [direct.figureId] }
    : packAssignment(started.orderIrlClaims, started.boxId);
  const receiptKind = flow === 'legacy_pack' ? 'box' : 'figure';
  const target = submission?.target;
  let receiptAssetId = assetId ?? target?.receiptAssetId;
  const matchAsset = (value: unknown) => {
    if (value == null) return;
    if (typeof value !== 'string' || !value.trim() ||
      (receiptAssetId !== undefined && value.trim() !== receiptAssetId)) inconsistentTarget();
    receiptAssetId = value.trim();
  };
  if (started.legacyBoxAssetId !== undefined && flow !== 'legacy_pack') inconsistentTarget();
  matchAsset(started.legacyBoxAssetId);
  matchAsset(fields.boxAssetId);
  const item = order && receiptOrderItem(started, order, assetId ?? fields.boxAssetId);
  matchAsset(item?.assetId);
  if (order && direct) {
    const claim = order.stripeReceiptClaim;
    if (!isRecord(claim) || claim.receiptKind !== 'figure' ||
      claim.receiptAssetId !== direct.receiptAssetId || parsePositiveDecimalInteger(claim.figureId) !== direct.figureId) inconsistentTarget();
  } else if (order && order.irlClaims !== started.orderIrlClaims) {
    const current = packAssignment(order.irlClaims, started.boxId);
    if (current.assetId !== assetId || !sameReceiptIds(current.figureIds, figureIds)) inconsistentTarget();
  }
  if ((fields.receiptKind != null && fields.receiptKind !== receiptKind) ||
    (fields.receiptAssetId != null && (typeof fields.receiptAssetId !== 'string' || fields.receiptAssetId.trim() !== direct?.receiptAssetId)) ||
    (direct && fields.figureId !== undefined && parsePositiveDecimalInteger(fields.figureId) !== direct.figureId) ||
    (!direct && fields.dudeIds != null && !sameReceiptIds(fields.dudeIds, figureIds)) ||
    (fields.figureIds != null && !sameReceiptIds(fields.figureIds, figureIds))) inconsistentTarget();
  if (target && (target.dropId !== started.dropId || target.flow !== flow ||
    target.receiptAssetId !== receiptAssetId || !sameReceiptIds(target.figureIds, figureIds))) inconsistentTarget();
  if (result && (result.dropId !== started.dropId || result.deliveryId !== started.deliveryId ||
    result.receiptKind !== receiptKind || result.receiptsTransferred !== (figureIds.length || 1) ||
    (result.figureIds && !sameReceiptIds(result.figureIds, figureIds)) ||
    (result.receiptAssetIds && (flow === 'openable_pack' ? result.receiptAssetIds.length > 0 :
      result.receiptAssetIds.length !== 1 || result.receiptAssetIds[0] !== receiptAssetId)))) inconsistentTarget();
  const claim: StartedClaim = {
    ...started,
    updatePluralOrderClaim: mirrors.updatePluralOrderClaim,
    updateSingularOrderClaim: mirrors.updateSingularOrderClaim,
    ...(flow === 'legacy_pack' && receiptAssetId ? { legacyBoxAssetId: receiptAssetId } : {}),
    ...(item ? { orderItemBinding: item.assetId == null ? 'reference' : 'asset' } : {}),
  };
  return { flow, assetId: receiptAssetId, figureIds, claim };
}
