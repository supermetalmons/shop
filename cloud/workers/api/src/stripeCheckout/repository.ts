import {
  commerceFieldValue,
  CommerceRepositoryError,
  type CommerceDocumentData,
  type CommerceDocumentKey,
} from '../commerceRepositoryTypes.js';
import type { StripeCheckoutState, StripeCheckoutStatus } from '../../../../../shared/stripeCheckoutState.js';
import type { StripeWebhookTransition } from '../../../../../shared/stripeWebhook.js';
import { cloneData, commerceKeys, parseRow, type StoredDocument } from '../commerceDocumentCodec.js';
import { COMMERCE_DOCUMENT_COLUMNS, dmxCheckoutsQuery, type CommerceSqlQuery } from '../commerceQueries.js';
import { deliveryOwner, reportInefficientQuery, unavailableCommerceData } from '../commerceRepositorySupport.js';
import { MAX_SHIPMENT_PAGE_LIMIT } from '../../../../../shared/shipmentHistory.js';
import { prepareStripeCheckoutWrite, type StripeCheckoutWrite } from './writes.js';
import type { StripeCheckoutCreatedDocument } from '../../../../../shared/stripeCheckoutSession.js';

type CheckoutKey = CommerceDocumentKey<'stripe_checkout'>;
export type StripeCheckoutSnapshot = Readonly<{
  key: CheckoutKey;
  metadata: CommerceDocumentData;
  state: Readonly<StripeCheckoutState>;
}>;

type WithoutTimestamps<T> = T extends unknown ? Omit<T, 'createdAt' | 'updatedAt'> & {
  createdAt?: never;
  updatedAt?: never;
} : never;

export type StripeCheckoutCreate = WithoutTimestamps<StripeCheckoutCreatedDocument>;

export type StripeReconciliationFailure = { name: string; message?: string };

type DeleteField = ReturnType<typeof commerceFieldValue.delete>;
type TimestampWrite = number | ReturnType<typeof commerceFieldValue.timestamp> |
  ReturnType<typeof commerceFieldValue.serverTimestamp>;

export type StripeCheckoutUpdate = {
  dmxAllocationAttention?: boolean | DeleteField;
  status?: StripeCheckoutStatus;
  dropId?: string;
  sessionId?: string;
  processingAttemptId?: string | DeleteField;
  processingAttemptCount?: number | ReturnType<typeof commerceFieldValue.increment>;
  processingStartedAt?: TimestampWrite | DeleteField;
  processingLeaseExpiresAt?: TimestampWrite | DeleteField;
  lastRetryableFulfillmentAttempt?: number | DeleteField;
  lastRetryableFulfillmentError?: unknown;
  lastRetryableFulfillmentErrorAt?: TimestampWrite | DeleteField;
  nextFulfillmentRetryAt?: TimestampWrite | DeleteField;
  lastFulfillmentError?: unknown;
  manualRefundReviewRequired?: boolean | DeleteField;
  manualRefundReviewReason?: string | DeleteField;
  failedAt?: TimestampWrite | DeleteField;
  fulfilledAt?: TimestampWrite;
  fulfillmentCompletedBy?: string;
  fulfillmentCompletedAt?: TimestampWrite;
  deliveryId?: number;
  metadataId?: number | DeleteField;
  metadataIds?: number[];
  quantity?: number;
  receiptTx?: string | null;
  fulfillmentQueueReenqueuedAt?: TimestampWrite;
  lastFulfillmentReconciliationError?: StripeReconciliationFailure;
  lastFulfillmentReconciliationErrorAt?: TimestampWrite;
  updatedAt?: TimestampWrite;
};

type WebhookDeleteField = StripeWebhookTransition['deleteFields'][number];
type WebhookTimestampField = StripeWebhookTransition['serverTimestampFields'][number];

export type StripeCheckoutWebhookUpdate = StripeWebhookTransition['fields'] &
  Partial<Record<WebhookDeleteField, DeleteField>> &
  Partial<Record<WebhookTimestampField, ReturnType<typeof commerceFieldValue.serverTimestamp>>> & {
    stripeWebhookEventIds: ReturnType<typeof commerceFieldValue.arrayUnion>;
  };

function stripeCheckoutSnapshot(key: CheckoutKey, document: StoredDocument): StripeCheckoutSnapshot {
  const { key: actual, checkoutState: state } = document;
  if (!state || actual.kind !== 'stripe_checkout' || actual.path !== key.path ||
    actual.dropId !== key.dropId || actual.documentId !== key.documentId ||
    state.documentPath !== key.path || state.documentVersion !== document.version) {
    throw new CommerceRepositoryError('unavailable', 'Invalid Stripe checkout document identity.');
  }
  return { key, metadata: cloneData(document.data), state: Object.freeze({ ...state }) };
}

type LoadCheckout = (key: CheckoutKey) => Promise<StoredDocument | null>;
type CheckoutWriteMode = 'create' | 'update' | 'merge';
type StageCheckout = (key: CheckoutKey, mode: CheckoutWriteMode, write: StripeCheckoutWrite) => Promise<void>;

class StripeCheckoutReader {
  constructor(private readonly load: LoadCheckout) {}

  async get(key: CheckoutKey): Promise<StripeCheckoutSnapshot | null> {
    const document = await this.load(key);
    return document && stripeCheckoutSnapshot(key, document);
  }
}

type CheckoutQuery = (query: CommerceSqlQuery) => Promise<D1Result<Record<string, unknown>>>;

export type DmxCheckoutSnapshot = StripeCheckoutSnapshot & { conflictingShipments: boolean };

export function parseDmxCheckouts(
  rows: Record<string, unknown>[],
  keys: CheckoutKey[],
  mode: 'orders' | 'history',
) {
  const byPath = new Map(keys.map(key => [key.path, key]));
  const documents = new Map<string, DmxCheckoutSnapshot>();
  for (const row of rows) {
    if (row.conflicting_shipments !== 0 && row.conflicting_shipments !== 1) throw unavailableCommerceData();
    let document;
    try {
      document = parseRow(row);
    } catch (error) {
      if (mode === 'history' && error instanceof CommerceRepositoryError) continue;
      throw error;
    }
    const key = byPath.get(document.key.path);
    if (!key && mode === 'history') continue;
    if (!key || documents.has(key.path)) throw unavailableCommerceData();
    documents.set(key.path, { ...stripeCheckoutSnapshot(key, document), conflictingShipments: row.conflicting_shipments === 1 });
  }
  return keys.map(key => documents.get(key.path) ?? null);
}

export class StripeCheckoutRepository extends StripeCheckoutReader {
  constructor(load: LoadCheckout, private readonly query: CheckoutQuery) {
    super(load);
  }

  async getByOperation(dropId: string, owner: string, operationId: string): Promise<StripeCheckoutSnapshot | null> {
    const result = await this.query({
      sql: `SELECT ${COMMERCE_DOCUMENT_COLUMNS}
        FROM commerce_documents INDEXED BY commerce_stripe_checkout_operation
        WHERE document_kind = 'stripe_checkout' AND owner = ? AND drop_id = ?
          AND json_extract(document_json, '$.operationId') = ? LIMIT 2`,
      bindings: [owner, dropId, operationId],
    });
    if (result.results.length > 1) throw unavailableCommerceData();
    if (!result.results[0]) return null;
    const document = parseRow(result.results[0]);
    return stripeCheckoutSnapshot(commerceKeys.stripeCheckout(dropId, document.key.documentId), document);
  }

  async getDmxCheckouts(args: { dropId: string; owner: string; sessionIds: readonly string[] }) {
    if (!args.sessionIds.length) return [];
    if (args.sessionIds.length > MAX_SHIPMENT_PAGE_LIMIT) throw new CommerceRepositoryError('invalid-argument', 'Too many DMX sessions.');
    const keys = args.sessionIds.map(id => commerceKeys.stripeCheckout(args.dropId, id));
    const query = dmxCheckoutsQuery(deliveryOwner(args.owner), keys.map(key => key.path));
    const result = await this.query(query);
    reportInefficientQuery('dmx-checkouts', 'stripe_checkout', result, result.results.length);
    return parseDmxCheckouts(result.results, keys, 'orders');
  }
}

export class StripeCheckoutTransaction extends StripeCheckoutReader {
  constructor(load: LoadCheckout, private readonly stage: StageCheckout) {
    super(load);
  }

  create(key: CheckoutKey, checkout: StripeCheckoutCreate): Promise<void> {
    return this.write(key, 'create', {
      ...checkout, createdAt: commerceFieldValue.serverTimestamp(), updatedAt: commerceFieldValue.serverTimestamp(),
    });
  }

  update(key: CheckoutKey, update: StripeCheckoutUpdate): Promise<void> {
    return this.write(key, 'update', update);
  }

  mergeFailure(key: CheckoutKey, update: StripeCheckoutUpdate & { status: 'fulfillment_failed' }): Promise<void> {
    return this.write(key, 'merge', update);
  }

  applyWebhook(key: CheckoutKey, update: StripeCheckoutWebhookUpdate): Promise<void> {
    return this.write(key, 'update', update);
  }

  private write(key: CheckoutKey, mode: CheckoutWriteMode, fields: Record<string, unknown>) {
    return this.stage(key, mode, prepareStripeCheckoutWrite(fields));
  }
}
