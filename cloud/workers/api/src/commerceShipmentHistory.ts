import { dmxStripeChainIdForDropId, isDmxStripeSessionId } from '../../../../shared/ethereum/dmxStripe.js';
import { isShipmentHistoryCursor, MAX_SHIPMENT_PAGE_LIMIT, type ShipmentHistoryPage } from '../../../../shared/shipmentHistory.js';
import { commerceKeys, parseRow } from './commerceDocumentCodec.js';
import type { DmxHistoryArgs, ShipmentHistoryQueryArgs } from './commerceQueries.js';
import { CommerceRepositoryError, type CommerceDocumentRecord } from './commerceRepositoryTypes.js';
import { deliveryOwner, positiveQueryLimit, unavailableCommerceData } from './commerceRepositorySupport.js';
import { deliveryOrderSummaryFromDocument } from './deliveryOrderSummaries.js';
import { parseDmxCheckouts } from './stripeCheckout/repository.js';

type Row = Record<string, unknown>;

export function validateShipmentPage({ owner, limit, dropId, startAfter }: ShipmentHistoryQueryArgs) {
  deliveryOwner(owner);
  if (positiveQueryLimit(limit) > MAX_SHIPMENT_PAGE_LIMIT ||
    (dropId !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(dropId)) ||
    (startAfter !== undefined && (!isShipmentHistoryCursor(startAfter, owner) ||
      (dropId !== undefined && startAfter.documentPath.split('/')[1] !== dropId)))) {
    throw new CommerceRepositoryError('invalid-argument', 'Invalid shipment pagination.');
  }
}

export function parseShipmentPage(rows: Row[], { owner, limit }: ShipmentHistoryQueryArgs, dmxGuest = false): ShipmentHistoryPage {
  const page = rows.slice(0, limit);
  const documents = page.map(parseRow);
  const last = page.at(-1);
  if (last && (typeof last.shipment_sort_at_ms !== 'number' || !Number.isFinite(last.shipment_sort_at_ms))) {
    throw unavailableCommerceData();
  }
  return {
    orders: documents.flatMap((document, index) => {
      const summary = deliveryOrderSummaryFromDocument(document);
      if (dmxGuest && !summary?.stripeCheckoutSessionId && page[index].legacy_dmx_shipment !== 1) return [];
      return summary ? [summary] : [];
    }),
    nextCursor: rows.length > limit && last ? {
      version: 1, owner, sortAtMs: last.shipment_sort_at_ms as number, documentPath: documents.at(-1)!.key.path,
    } : null,
  };
}

export function parseDmxHistory(rows: Row[], args: DmxHistoryArgs) {
  const shipments: Row[] = [];
  let shipmentCount = 0;
  const checkouts: Row[] = [];
  const deliveries = new Map<string, CommerceDocumentRecord>();
  for (const row of rows) {
    const position = row.page_position;
    if (position !== null) {
      if (typeof position !== 'number' || !Number.isInteger(position) || position < 1 || position > args.limit + 1 ||
        shipments[position - 1]) throw unavailableCommerceData();
      shipments[position - 1] = row;
      shipmentCount++;
    } else if (row.document_kind === 'stripe_checkout') checkouts.push(row);
    else if (row.document_kind === 'delivery_order') {
      const document = parseRow(row);
      if (document.key.kind !== 'delivery_order' || document.key.dropId !== args.dropId || deliveries.has(document.key.path)) {
        throw unavailableCommerceData();
      }
      deliveries.set(document.key.path, document);
    } else throw unavailableCommerceData();
  }
  const chainId = dmxStripeChainIdForDropId(args.dropId);
  if (!chainId || shipmentCount !== shipments.length) throw unavailableCommerceData();
  const page = parseShipmentPage(shipments, args, true);
  const sessions = new Set(page.orders.flatMap(({ stripeCheckoutSessionId: id }) => isDmxStripeSessionId(id, chainId) ? [id] : []));
  const keys = [...sessions].map(id => commerceKeys.stripeCheckout(args.dropId, id));
  return { ...page, checkouts: parseDmxCheckouts(checkouts, keys, 'history'), deliveries };
}
