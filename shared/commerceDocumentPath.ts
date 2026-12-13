const COLLECTIONS = {
  admin_irl_redeem_pack_marker: 'adminIrlRedeemPackMarkers',
  admin_irl_redeem_receipt_marker: 'adminIrlRedeemReceiptMarkers',
  admin_irl_redeem_request: 'adminIrlRedeemRequests',
  box_assignment: 'boxAssignments',
  delivery_order: 'deliveryOrders',
  dude_assignment: 'dudeAssignments',
  offchain_order: 'offchainOrders',
  stripe_checkout: 'stripeCheckouts',
} as const;

type NestedKind = keyof typeof COLLECTIONS;
const kindsByCollection = new Map<string, NestedKind>(
  Object.entries(COLLECTIONS).map(([kind, collection]) => [collection, kind as NestedKind]),
);

export type CommerceDocumentKind = NestedKind | 'claim_code' | 'dude_pool';

export type CommerceDocumentIdentity<K extends CommerceDocumentKind = CommerceDocumentKind> = {
  documentId: string;
  dropId: string | null;
  kind: K;
};

export function isCommerceDocumentSegment(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]+$/.test(value) && !value.includes('/');
}

function validIdentity({ kind, dropId, documentId }: CommerceDocumentIdentity): boolean {
  return isCommerceDocumentSegment(documentId) &&
    (kind === 'claim_code' ? dropId === null : isCommerceDocumentSegment(dropId)) &&
    (kind !== 'dude_pool' || documentId === 'dudePool');
}

export function formatCommerceDocumentPath(identity: CommerceDocumentIdentity): string | null {
  if (!validIdentity(identity)) return null;
  const { kind, dropId, documentId } = identity;
  if (kind === 'claim_code') return `claimCodes/${documentId}`;
  const collection = kind === 'dude_pool' ? 'meta' : COLLECTIONS[kind];
  return `drops/${dropId}/${collection}/${documentId}`;
}

export function parseCommerceDocumentPath(path: string, invalidSegment?: () => never): CommerceDocumentIdentity | null {
  const segments = path.split('/');
  let identity: CommerceDocumentIdentity;
  if (segments.length === 2 && segments[0] === 'claimCodes' && segments[1]) {
    identity = { documentId: segments[1], dropId: null, kind: 'claim_code' };
  } else {
    const [root, dropId, collection, documentId] = segments;
    if (segments.length !== 4 || root !== 'drops' || !dropId || !documentId) return null;
    const kind = collection === 'meta' && documentId === 'dudePool' ? 'dude_pool' : kindsByCollection.get(collection);
    if (!kind) return null;
    identity = { documentId, dropId, kind };
  }
  if (!validIdentity(identity)) return invalidSegment?.() ?? null;
  return identity;
}
