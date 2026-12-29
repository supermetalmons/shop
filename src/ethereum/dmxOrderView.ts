import type { DeliveryOrderSummary } from '../../shared/contracts';
import type { DmxStripeOrderSummary } from '../../shared/ethereum/dmxStripeOrders';
import { dmxProduct, type DmxProduct } from '../../shared/ethereum/dmxProducts';
import { validDmxCards, validDmxShipment, type DmxOrderDispute, type DmxShipment, type DmxShipmentPage, type DmxStripeOrderRevision } from '../../shared/ethereum/dmxShipment';

type Order = Omit<DmxStripeOrderSummary, 'quantity'> & { quantity?: number };
type Session = {
  order?: Order;
  checkoutQuantity?: number | null; // Undefined before lookup, null when the lookup omitted this session.
  resetAt?: number;
  listing?: string | null; // A complete history with no matching shipment records null.
  verified?: boolean;
};
type History = ReturnType<typeof dmxHistoryRows>;
export type DmxBuyerOrders = {
  sessions: ReadonlyMap<string, Session>;
  linkedIds: ReadonlySet<number>;
  version: number;
  history: History & { version: number };
};
type Markers = ReadonlyMap<string, { quantity?: number }>;
type Update =
  | { source: 'checkout'; before: DmxBuyerOrders; ids: string[]; orders: DmxStripeOrderSummary[]; verification?: boolean }
  | { source: 'retry'; active: readonly string[] }
  | { source: 'disputes'; started: number; disputes: DmxOrderDispute[] }
  | { source: 'history'; history: History; complete: boolean; markers: Markers; returnSession?: string;
      readVersions?: ReadonlyMap<DmxShipment, number> };

export const emptyBuyer: DmxBuyerOrders = {
  sessions: new Map(), linkedIds: new Set(), version: 0, history: { version: 0, orders: [], disputes: [] },
};

export function checkoutFailure(order?: Order) {
  if (order?.state === 'expired') return 'This checkout expired before payment.';
  if (order?.state === 'manual_review' && !order.retrying) return 'Your payment was received. Contact support about this card order.';
}

function compareRevisions(a?: DmxStripeOrderRevision, b?: DmxStripeOrderRevision) {
  return (a?.checkout ?? 0) - (b?.checkout ?? 0) || (a?.delivery ?? 0) - (b?.delivery ?? 0);
}

function unlinked(order?: Order) {
  return order?.assignment === 'disputed' && order.revision?.delivery === 0;
}

function shipmentReplaced(a?: Order, b?: Order) {
  return a?.delivery && b?.delivery && (a.delivery.deliveryId !== b.delivery.deliveryId || a.revision?.checkout !== b.revision?.checkout);
}

function chooseOrder(current: Order | undefined, next: Order, canRepair: boolean) {
  if (!current) return next;
  if (next.revision?.checkout === current.revision?.checkout) {
    if (unlinked(next)) return next;
    if (unlinked(current)) return canRepair && next.delivery ? next : current;
  }
  if (current.assignment === 'disputed' && !current.revision && !next.delivery) return current;
  const rank = compareRevisions(next.revision, current.revision);
  if (rank) return rank > 0 ? next : current;
  if (next.state === 'unavailable' && ['allocating', 'manual_review', 'ready_to_ship'].includes(current.state)) return current;
  return next;
}

export function updateDmxOrders(buyer: DmxBuyerOrders, update: Update): DmxBuyerOrders {
  const sessions = new Map(buyer.sessions);
  const linkedIds = new Set(buyer.linkedIds);
  const version = buyer.version + 1;
  const history = update.source === 'history' ? { ...update.history, version } : buyer.history;

  function record(id: string, next: Order | undefined, started: number, canRepair = true) {
    const prior = sessions.get(id);
    const current = prior?.order;
    const entry = { ...prior };
    const checkout = update.source === 'checkout';
    const newerCheckout = (next?.revision?.checkout ?? 0) > (current?.revision?.checkout ?? 0);
    if (started < (prior?.resetAt ?? 0) && !newerCheckout) {
      if (checkout && next && prior?.checkoutQuantity === undefined) sessions.set(id, { ...prior, checkoutQuantity: next.quantity });
      return;
    }
    if (checkout) {
      const start = update.before.sessions.get(id);
      if ((!next || update.verification) && shipmentReplaced(start?.order, current)) return;
      entry.checkoutQuantity = next?.quantity ?? null;
      entry.verified = entry.listing === start?.listing;
    }
    if (next) {
      if (checkout && next.delivery) linkedIds.add(next.delivery.deliveryId);
      entry.order = chooseOrder(current, next, canRepair);
      const broken = unlinked(entry.order);
      const disputedAgain = next.assignment === 'disputed' && next.revision?.checkout === entry.order.revision?.checkout;
      if (broken !== unlinked(current) || broken && disputedAgain) entry.resetAt = version;
      if (shipmentReplaced(current, entry.order) || !entry.order.delivery && entry.listing === null) entry.listing = undefined;
    } else entry.resetAt = version;
    sessions.set(id, entry);
  }

  if (update.source === 'checkout') {
    if (update.verification && update.before.history.version !== history.version) return buyer;
    const received = new Map(update.orders.map(order => [order.sessionId, order]));
    for (const id of update.ids) record(id, received.get(id), update.before.version);
  } else if (update.source === 'disputes') {
    for (const dispute of update.disputes) {
      record(dispute.sessionId, { ...dispute, state: 'allocating', assignment: 'disputed' }, update.started);
    }
  } else if (update.source === 'retry') {
    for (const [id, entry] of sessions) {
      if (entry.listing && !update.active.includes(id)) sessions.set(id, { ...entry, verified: false });
    }
  } else {
    const watched = (id: string) => update.markers.has(id) || id === update.returnSession;
    const listed = new Map<string, string>();
    for (const row of history.orders) {
      const { stripeCheckoutSessionId: id, orderRevision: revision } = row;
      if (!id) continue;
      listed.set(id, JSON.stringify([row.deliveryId, revision]));
      linkedIds.add(row.deliveryId);
      if (!revision) continue;
      const canRepair = !watched(id) && sessions.get(id)?.checkoutQuantity === undefined;
      record(id, { sessionId: id, state: 'ready_to_ship', assignment: 'confirmed', quantity: row.items.length, revision, delivery: row },
        update.readVersions?.get(row) ?? buyer.version, canRepair);
    }
    for (const id of history.conflicts ?? []) {
      if (!sessions.get(id)?.order?.delivery) record(id, { sessionId: id, state: 'allocating', assignment: 'disputed' }, buyer.version);
    }
    for (const [id, entry] of sessions) {
      if (!listed.has(id) && !update.complete) continue;
      const missing = watched(id) && entry.order?.assignment === 'confirmed' && entry.checkoutQuantity !== null;
      const listing = listed.get(id) ?? (missing ? null : undefined);
      if (listing !== entry.listing) sessions.set(id, { ...entry, listing, verified: false });
    }
  }
  return { sessions, linkedIds, history, version };
}

export function dmxHistoryRows(chainId: DmxProduct['chainId'], pages: readonly DmxShipmentPage[]) {
  const { dropId } = dmxProduct(chainId);
  const rows = new Map<string, DmxShipment>();
  const disputes = new Map<string, DmxOrderDispute>();
  const ambiguous = new Map<string, boolean>();
  const legacy = new Map<number, DmxShipment>();
  for (const page of pages) {
    for (const dispute of page.disputes ?? []) {
      const current = disputes.get(dispute.sessionId)?.revision;
      if (winsDispute(dispute.revision, current)) disputes.set(dispute.sessionId, dispute);
    }
    for (const row of page.orders) {
      const { stripeCheckoutSessionId: id, items } = row;
      if (row.dropId !== dropId) continue;
      if (!id) {
        if (validDmxCards(items)) legacy.set(row.deliveryId, row);
        continue;
      }
      if (!row.orderRevision && !validDmxShipment(row, row, chainId)) continue;
      const known = rows.get(id);
      const rank = compareRevisions(row.orderRevision, known?.orderRevision);
      if (!known || rank > 0) {
        rows.set(id, row);
        ambiguous.delete(id);
      } else if (!rank) {
        const different = items.length !== known.items.length || items.some((item, i) => item.refId !== known.items[i].refId);
        if (different || known.deliveryId !== row.deliveryId) ambiguous.set(id, different || !!ambiguous.get(id));
      }
    }
  }
  const conflicts: string[] = [];
  for (const [id, different] of ambiguous) {
    if (different && !rows.get(id)?.orderRevision) conflicts.push(id);
    rows.delete(id);
  }
  for (const [id, dispute] of disputes) {
    if (winsDispute(dispute.revision, rows.get(id)?.orderRevision)) rows.delete(id);
    else disputes.delete(id);
  }
  return { orders: [...rows.values(), ...legacy.values()], disputes: [...disputes.values()], ...(conflicts.length ? { conflicts } : {}) };
}

function winsDispute(a: DmxStripeOrderRevision, b?: DmxStripeOrderRevision) {
  if (a.checkout === b?.checkout && (!a.delivery || !b.delivery)) return !a.delivery;
  return compareRevisions(a, b) >= 0;
}

export function visibleOrder(entry: Session | undefined, saved?: number, fresh: readonly Order[] = []): Order | undefined {
  if (!entry?.order) return;
  const { order, checkoutQuantity } = entry;
  const quantity = checkoutQuantity ?? saved;
  if (order.assignment === 'disputed') return { ...order, quantity };
  if (checkoutQuantity === null || order.delivery && !quantity) return;
  if (quantity && order.quantity !== quantity) {
    return { sessionId: order.sessionId, state: 'allocating', quantity, assignment: 'disputed', revision: order.revision };
  }
  if (!order.provisionalCardIds || fresh.includes(order)) return order;
  const { provisionalCardIds: _, ...rest } = order;
  return order.assignment ? { ...rest, assignment: 'none' } : rest;
}

export function dmxOrderView(buyer: DmxBuyerOrders, markers: Markers, returnSession?: string, fresh: readonly Order[] = []) {
  const orders: Order[] = [];
  const rows = new Map<number, DeliveryOrderSummary>();
  let unresolved = false;
  for (const [id, entry] of buyer.sessions) {
    const order = visibleOrder(entry, markers.get(id)?.quantity, fresh);
    if (order?.assignment === 'disputed' || entry.checkoutQuantity === null && entry.listing) unresolved = true;
    if (!order || !(markers.has(id) || id === returnSession)) continue;
    orders.push(order);
    if (order.delivery) rows.set(order.delivery.deliveryId, order.delivery);
  }
  for (const row of buyer.history.orders) {
    const id = row.stripeCheckoutSessionId;
    const entry = id ? buyer.sessions.get(id) : undefined;
    if (!id && buyer.linkedIds.has(row.deliveryId)) continue;
    if (id && (id === returnSession || entry && markers.has(id))) continue;
    const quantity = id && markers.get(id)?.quantity;
    if (quantity && quantity !== row.items.length) continue;
    const delivery = entry ? visibleOrder(entry, row.items.length)?.delivery : row;
    if (delivery && !rows.has(delivery.deliveryId)) rows.set(delivery.deliveryId, delivery);
  }
  return { orders, deliveries: [...rows.values()], unresolved };
}
