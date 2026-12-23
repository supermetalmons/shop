import type { FulfillmentShipStationLabel as Label } from '../../../../../shared/contracts.js';
import { isActiveShipStationLabel } from '../../../../../shared/fulfillmentTracking.js';
import type { ShipStationLabelResult } from '../../../../../shared/shipstationLabels.js';
import type { ShipStationErrorPeer } from '../deliveryOrderReadModel.js';

export type LabelSearch = Readonly<{
  voidedLabelIds: ReadonlySet<string>;
  latestVoidedLabelCreatedAt?: number;
  inactive?: Label;
  inactiveDate?: number;
  errorCreatedAt?: number;
  errorPeers: readonly ShipStationErrorPeer[];
}>;

export type DiscoveredLabel = ShipStationLabelResult & {
  source: 'list' | 'lookup';
  errorPeers?: ShipStationErrorPeer[];
  emailReviewId?: string;
  trackingEvidence?: readonly Label[];
};

type StoredDecision =
  | { kind: 'retire'; observed?: Label }
  | { kind: 'replacement-only'; observed?: Label }
  | { kind: 'missing' | 'unchanged' | 'wrong-shipment' }
  | { kind: 'verified'; result: ShipStationLabelResult };

export function storedLabelWithoutLookup(
  stored: Label, shipmentId: string, retired: boolean, refresh: boolean,
): StoredDecision | undefined {
  const mismatched = stored.shipmentId !== shipmentId;
  if (stored.status === 'voided') {
    if (mismatched) return { kind: 'retire' };
    if (retired) return { kind: 'unchanged' };
  }
  if (!mismatched && retired) return { kind: 'replacement-only' };
  if (!mismatched && !refresh) return { kind: 'unchanged' };
}

export function decideStoredLabel(
  stored: Label, shipmentId: string, retired: boolean, direct: ShipStationLabelResult | 'missing',
): StoredDecision {
  const mismatched = stored.shipmentId !== shipmentId;
  if (direct === 'missing') return { kind: mismatched ? 'replacement-only' : 'missing' };
  const { label } = direct;
  if (mismatched && label.shipmentId === stored.shipmentId && label.status === 'voided') {
    return { kind: 'retire', observed: label };
  }
  if (retired && (label.shipmentId !== shipmentId || label.status !== 'voided')) return { kind: 'replacement-only' };
  if (label.shipmentId !== shipmentId) return { kind: 'wrong-shipment' };
  if (mismatched && !isActiveShipStationLabel(label)) return { kind: 'replacement-only', observed: label };
  if (stored.status === 'voided' && label.status !== 'voided') return { kind: 'unchanged' };
  return { kind: 'verified', result: direct };
}

export function hasNewErrorTracking(current: Label, next: Label): boolean {
  return current.status === 'error' && next.status === 'error' && current.labelId === next.labelId &&
    !!next.trackingNumber && next.trackingNumber !== current.trackingNumber;
}

function couldBeTruncated(earlier: number, later: number) {
  return earlier % 1000 === 0 && earlier < later && later - earlier < 1000;
}

// Only refine timestamps for the same error. Distinct labels retain millisecond ordering.
export function compareErrorDates(primary: number | undefined, fallback: number | undefined) {
  if (primary === undefined || fallback === undefined || primary === fallback) {
    return { time: primary ?? fallback, conflict: false };
  }
  const earlier = Math.min(primary, fallback);
  const later = Math.max(primary, fallback);
  if (couldBeTruncated(earlier, later)) return { time: later, conflict: false };
  return { time: primary, conflict: true };
}

function errorTiming(direct: number | undefined, listed: number | undefined, saved: number | undefined) {
  const observed = compareErrorDates(direct, listed);
  const history = compareErrorDates(observed.time, saved);
  return { time: history.time, conflict: observed.conflict, historyConflict: history.conflict };
}

type ScanDecision =
  | { kind: 'adopt'; result: DiscoveredLabel }
  | { kind: 'review'; reason: string }
  | { kind: 'hold' }
  | { kind: 'check-pending' | 'clear'; inactiveDate?: number };

const ambiguousErrors = {
  kind: 'review', reason: 'Multiple ShipStation label errors cannot be ordered. Check the labels in ShipStation before retrying.',
} as const;

export type ScanPhase = 'initial' | 'retry' | 'recheck' | 'replacement-only' | 'missing';

function newestFirst(a: Label, b: Label) {
  return (b.purchasedAt ?? 0) - (a.purchasedAt ?? 0) || (a.labelId < b.labelId ? -1 : a.labelId > b.labelId ? 1 : 0);
}

function resolveListing(
  { inactive, voidedLabelIds }: LabelSearch,
  listed: readonly Label[],
  verified: ReadonlyMap<string, ShipStationLabelResult>,
) {
  const resolved: Label[] = [];
  for (const [id, group] of Map.groupBy(listed, row => row.labelId)) {
    if (group.length === 1) {
      resolved.push(group[0]);
      continue;
    }
    const stored = inactive?.labelId === id ? inactive : undefined;
    if (voidedLabelIds.has(id) && stored?.status !== 'voided') continue;
    const direct = verified.get(id)?.label;
    if (!direct) {
      const active = group.find(isActiveShipStationLabel);
      if (active) resolved.push(active);
    }
    const rows = direct?.status === 'error' ? group : group.filter(row => row.status === (stored?.status ?? 'error'));
    if (!rows.length) continue;
    let selected = rows[0];
    let trackingNumber: string | undefined;
    for (const row of rows) {
      const date = compareErrorDates(row.purchasedAt, selected.purchasedAt);
      if (date.conflict) return;
      if (date.time !== selected.purchasedAt) selected = row;
      if (row.status !== 'error' || !row.trackingNumber) continue;
      if (trackingNumber && trackingNumber !== row.trackingNumber) return;
      trackingNumber = row.trackingNumber;
    }
    if (direct && trackingNumber && direct.trackingNumber !== trackingNumber) return;
    resolved.push(trackingNumber && !selected.trackingNumber ? { ...selected, trackingNumber } : selected);
  }
  return resolved;
}

export function decideLabelScan(
  search: LabelSearch,
  rows: readonly Label[],
  verified: ReadonlyMap<string, ShipStationLabelResult>,
  phase: ScanPhase,
): ScanDecision {
  const { inactive, voidedLabelIds, latestVoidedLabelCreatedAt: voidDate } = search;
  const active = [...verified.values()]
    .filter(({ label }) => isActiveShipStationLabel(label) && !voidedLabelIds.has(label.labelId))
    .sort((a, b) => newestFirst(a.label, b.label))[0];
  if (active) return { kind: 'adopt', result: { ...active, source: 'lookup' } };
  if (phase === 'replacement-only') {
    return { kind: 'review', reason: 'Check the conflicting label in ShipStation before continuing.' };
  }
  if (phase === 'missing') return { kind: 'hold' };

  const listed = resolveListing(search, rows, verified);
  if (!listed) return { kind: 'review', reason: 'ShipStation returned conflicting dates or tracking numbers for the same label.' };
  const current = inactive?.status === 'error' ? inactive : undefined;
  const listedDate = inactive && listed.find(row => row.labelId === inactive.labelId && row.status === inactive.status)?.purchasedAt;
  const previousDate = search.errorCreatedAt ?? (search.errorPeers.length ? current?.purchasedAt : undefined);
  const observed = errorTiming(search.inactiveDate, listedDate, previousDate);
  const conflictingDates = current && observed.conflict;
  const inactiveDate = current ? observed.time : search.inactiveDate ?? listedDate;
  const cutoff = current ? Math.max(conflictingDates ? 0 : inactiveDate ?? 0, voidDate ?? 0) : voidDate ?? inactiveDate;
  const known = new Map<string, string | null>();
  if (current && !conflictingDates && inactiveDate !== undefined && inactiveDate === previousDate) {
    for (const peer of search.errorPeers) known.set(peer.labelId, peer.trackingNumber);
  }

  let conflict: Label | undefined;
  const candidates: Label[] = [];
  for (const row of listed) {
    if (voidedLabelIds.has(row.labelId)) continue;
    if (inactive?.labelId === row.labelId) {
      if (current && hasNewErrorTracking(current, row)) {
        if (current.trackingNumber) {
          return { kind: 'review', reason: 'ShipStation returned conflicting tracking numbers. Check the label before retrying.' };
        }
        conflict = { ...current, ...row };
      } else if (current && isActiveShipStationLabel(row)) conflict ??= current;
      continue;
    }
    const direct = verified.get(row.labelId);
    const candidate = direct?.label ?? row;
    if (isActiveShipStationLabel(candidate)) return { kind: 'review', reason: 'Verify the active label in ShipStation.' };
    if (candidate.status !== 'error') continue;

    const peer = known.has(candidate.labelId);
    const timing = errorTiming(candidate.purchasedAt, row.purchasedAt, peer ? previousDate : undefined);
    const label = candidate.purchasedAt !== undefined && timing.time !== candidate.purchasedAt
      ? { ...candidate, purchasedAt: timing.time } : candidate;
    if (timing.historyConflict) return ambiguousErrors;
    if (cutoff !== undefined && label.purchasedAt !== undefined && label.purchasedAt < cutoff) {
      if (couldBeTruncated(label.purchasedAt, cutoff)) return ambiguousErrors;
      if (current && timing.conflict && row.purchasedAt !== undefined && row.purchasedAt >= cutoff) return ambiguousErrors;
      continue;
    }
    if (peer && label.purchasedAt === inactiveDate &&
      (!label.trackingNumber || known.get(label.labelId) === label.trackingNumber)) continue;
    candidates.push(label);
  }
  candidates.sort(newestFirst);
  const first = candidates[0];
  if (!first) {
    if (conflict) return { kind: 'adopt', result: { source: 'list', label: conflict } };
    if (phase === 'retry') return { kind: 'check-pending', inactiveDate };
    if (current && phase !== 'recheck') return { kind: 'hold' };
    return { kind: 'clear', inactiveDate };
  }
  if (conflictingDates || (phase !== 'recheck' && current &&
    (inactiveDate === undefined || candidates.some(row => row.purchasedAt === undefined)))) {
    return ambiguousErrors;
  }

  const result: DiscoveredLabel = { label: first, source: verified.has(first.labelId) ? 'lookup' : 'list' };
  if (first.purchasedAt !== undefined) {
    const peers = inactiveDate === first.purchasedAt ? known : new Map<string, string | null>();
    if (current && inactiveDate === first.purchasedAt) peers.set(current.labelId, current.trackingNumber ?? null);
    for (const label of candidates) {
      if (label.purchasedAt === first.purchasedAt) peers.set(label.labelId, label.trackingNumber ?? null);
    }
    peers.delete(first.labelId);
    for (const id of voidedLabelIds) peers.delete(id);
    if (peers.size) result.errorPeers = Array.from(peers, ([labelId, trackingNumber]) => ({ labelId, trackingNumber }));
  }
  return { kind: 'adopt', result };
}
