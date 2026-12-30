import type { FulfillmentOrder } from '../types';

export type FulfillmentOrderGroup = {
  pageIndex: number;
  groupKey: string;
  firstOrderKey: string;
  orders: FulfillmentOrder[];
  collapseSharedContact: boolean;
};

export function fulfillmentOrderKey(order: Pick<FulfillmentOrder, 'dropId' | 'deliveryId'>): string {
  return `${order.dropId}:${order.deliveryId}`;
}

export function ethereumPreviewScope(order: FulfillmentOrder): string {
  const transaction = order.ethereumTransaction;
  return transaction ? `${transaction.chainId}:${transaction.hash}` : fulfillmentOrderKey(order);
}

function fulfillmentOrderGroupKey(order: FulfillmentOrder): string {
  const owner = typeof order.owner === 'string' ? order.owner.trim() : '';
  return owner ? `owner:${owner}` : `delivery:${fulfillmentOrderKey(order)}`;
}

export function dedupeOrdersByKey(
  orders: readonly FulfillmentOrder[],
  existingOrderKeys?: ReadonlySet<string>,
): FulfillmentOrder[] {
  const seen = existingOrderKeys ? new Set(existingOrderKeys) : new Set<string>();
  return orders.filter((order) => {
    const key = fulfillmentOrderKey(order);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeFulfillmentOrderMatchValue(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\s\u200B\u200C\u200D\u2060\uFEFF]+/g, '')
    .toLowerCase();
}

function parseFulfillmentOrderFullAddress(full?: string | null): { name: string; deliveryAddress: string } | null {
  if (typeof full !== 'string') return null;
  const normalized = full.replace(/\r\n/g, '\n').trim();
  if (!normalized || normalized === '***') return null;
  const [name, ...addressLines] = normalized.split('\n');
  const deliveryAddress = addressLines.join('\n');
  if (!name || !deliveryAddress) return null;
  return { name, deliveryAddress };
}

export function canCollapseFulfillmentOrderGroupContact(orders: readonly FulfillmentOrder[]): boolean {
  if (orders.length < 2) return false;
  const [firstOrder, ...restOrders] = orders;
  const firstAddress = parseFulfillmentOrderFullAddress(firstOrder.address.full);
  if (!firstAddress) return false;
  const firstEmail = normalizeFulfillmentOrderMatchValue(
    typeof firstOrder.address.email === 'string' ? firstOrder.address.email : '',
  );
  const firstName = normalizeFulfillmentOrderMatchValue(firstAddress.name);
  const firstDeliveryAddress = normalizeFulfillmentOrderMatchValue(firstAddress.deliveryAddress);
  if (!firstName) return false;

  return restOrders.every((order) => {
    const currentAddress = parseFulfillmentOrderFullAddress(order.address.full);
    if (!currentAddress) return false;
    const currentEmail = normalizeFulfillmentOrderMatchValue(
      typeof order.address.email === 'string' ? order.address.email : '',
    );
    return (
      currentEmail === firstEmail &&
      normalizeFulfillmentOrderMatchValue(currentAddress.deliveryAddress) === firstDeliveryAddress &&
      normalizeFulfillmentOrderMatchValue(currentAddress.name) === firstName
    );
  });
}

export function groupFulfillmentOrders(args: {
  orders: readonly FulfillmentOrder[];
  pageOrderKeys: readonly (readonly string[])[];
  visibleOrderKeys: ReadonlySet<string>;
}): FulfillmentOrderGroup[] {
  const orderByKey = new Map(args.orders.map((order) => [fulfillmentOrderKey(order), order] as const));
  const groups: FulfillmentOrderGroup[] = [];
  args.pageOrderKeys.forEach((pageOrderKeys, pageIndex) => {
    let group: FulfillmentOrderGroup | undefined;
    for (const key of pageOrderKeys) {
      const order = orderByKey.get(key);
      if (!order) {
        group = undefined;
        continue;
      }
      const groupKey = fulfillmentOrderGroupKey(order);
      if (group?.groupKey !== groupKey) {
        group = { pageIndex, groupKey, firstOrderKey: key, orders: [], collapseSharedContact: false };
      }
      if (!args.visibleOrderKeys.has(key)) continue;
      if (!group.orders.length) groups.push(group);
      group.orders.push(order);
    }
  });
  for (const group of groups) group.collapseSharedContact = canCollapseFulfillmentOrderGroupContact(group.orders);
  return groups;
}
