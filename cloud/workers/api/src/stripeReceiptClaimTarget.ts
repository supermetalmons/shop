import { normalizeDropId } from '../../../../shared/deploymentCore.js';
import { isReceiptClaimDeliveryOrderSource } from '../../../../shared/fulfillmentSources.js';
import { parsePositiveDecimalInteger } from '../../../../shared/positiveInteger.js';
import {
  normalizeStripeReceiptClaimStatus, stripeReceiptPackAssignment, stripeReceiptClaimBoxMapKey,
  stripeReceiptClaimCodeMaybe, createStripeReceiptOrderResolver,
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

type MirrorSelection = Pick<StartedClaim, 'updatePluralOrderClaim' | 'updateSingularOrderClaim'>;
type ClaimCandidate = Omit<StartedClaim, keyof MirrorSelection>;

function reservedMirrors(
  order: Record<string, unknown>, code: string, reserved: ReceiptClaimWorkflowState,
): MirrorSelection {
  const { boxId, updatePluralOrderClaim, updateSingularOrderClaim } = reserved.claim;
  const check = (claim: unknown) => {
    if (!isRecord(claim) || stripeReceiptClaimCodeMaybe(claim) !== code || parsePositiveDecimalInteger(claim.boxId) !== boxId ||
      normalizeStripeReceiptClaimStatus(claim.status) !== 'processing' || claim.recipient !== reserved.recipient) inconsistentTarget();
  };
  if (updatePluralOrderClaim) {
    if (!isRecord(order.stripeReceiptClaimsByBoxId)) inconsistentTarget();
    check(order.stripeReceiptClaimsByBoxId[stripeReceiptClaimBoxMapKey(boxId)]);
  }
  if (updateSingularOrderClaim) check(order.stripeReceiptClaim);
  if (!updatePluralOrderClaim && !updateSingularOrderClaim) inconsistentTarget();
  return { updatePluralOrderClaim, updateSingularOrderClaim };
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
  const direct = started.directFigureReceipt;
  if (direct && direct.figureId !== started.boxId) inconsistentTarget();
  const selection = source && createStripeReceiptOrderResolver(source.order, direct)(started.boxId, {
    code: source.code, recipient: input.recipient, reserved: !!reserved,
    requireItem: !!started.orderItemBinding, requireAsset: started.orderItemBinding === 'asset',
    assignedAsset: fields.boxAssetId,
  });
  if (selection === 'mismatch' && !reserved) {
    throw new StripeReceiptClaimError('failed-precondition', 'Receipt order claim code mismatch.');
  }
  if (typeof selection === 'string') inconsistentTarget();
  const mirrors = reserved ? (source ? reservedMirrors(source.order, source.code, reserved) : reserved.claim) : selection;
  if (!mirrors) inconsistentTarget();
  const pack = direct
    ? { flow: 'direct_figure' as const, assetId: direct.receiptAssetId, figureIds: [direct.figureId] }
    : selection && order?.irlClaims === started.orderIrlClaims ? selection.pack
    : stripeReceiptPackAssignment(started.orderIrlClaims, started.boxId);
  if (!pack) inconsistentTarget();
  const { flow, assetId, figureIds } = pack;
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
  const item = selection?.item;
  if (order && started.legacyBoxAssetId !== undefined && assetId == null && fields.boxAssetId == null && item?.assetId == null) {
    inconsistentTarget();
  }
  matchAsset(item?.assetId);
  if (selection && !direct && (selection.pack.assetId !== assetId || !sameReceiptIds(selection.pack.figureIds, figureIds))) {
    inconsistentTarget();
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
