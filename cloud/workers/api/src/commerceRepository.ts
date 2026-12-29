import { LITTLE_SWAG_BOXES_DROP_ID } from '../../../../shared/fulfillmentDuplicates.js';
import { isCommerceDocumentSegment, parseCommerceDocumentPath } from '../../../../shared/commerceDocumentPath.js';
import { MAX_FULFILLMENT_ORDER_DROPS } from '../../../../shared/fulfillmentOrdersPagination.js';
import { normalizeFulfillmentOrderVisibilityFilter } from '../../../../shared/fulfillmentOrderVisibility.js';
import { createDuplicateFigureSummary } from './fulfillmentDuplicates.js';
import { buildWalletDeliveryRecoveryState } from '../../../../shared/deliveryRecovery.js';
import { loadCommerceInventoryDraw, loadCommerceInventorySnapshot, type CommerceInventoryConfig } from './commerceInventorySampling.js';
import { executeGuardedCommerceRead } from './commerceGuardedRead.js';
import type { ReconciliationPage } from './reconciliationPass.js';
import {
  deliveryRecoveryAuthorityStatement, requireDeliveryRecoveryAuthority,
  recoverySnapshotColumns, parseRecoverySnapshot, type RecoverySnapshot,
} from './deliveryRecoveryPersistence.js';
import {
  CommerceRepositoryError,
  type CommerceDocumentKey,
  type CommerceDocumentKind,
  type CommerceDocumentRecord,
} from './commerceRepositoryTypes.js';
import {
  COMMERCE_DOCUMENT_COLUMNS as DOCUMENT_COLUMNS,
  adminIrlRedeemWorkflowStatusQuery,
  deliveryOrderOwnersQuery,
  deliveryRecoveryStateQuery,
  deliveryRecoveryPageQuery,
  type DeliveryRecoveryPageQuery,
  dmxCheckoutsQuery,
  dueReadyNotificationsQuery,
  dueStripeTerminalNotificationsQuery,
  fulfillmentFigureInputsQuery,
  fulfillmentOrdersQuery,
  legacyClaimAssignmentsQuery,
  manualReviewCheckoutsQuery,
  pendingReadyNotificationsQuery,
  staleStripeFulfillmentsQuery,
  shipmentHistoryPageQuery,
  shipmentPresenceQuery,
  type CommerceSqlQuery,
  type FulfillmentOrdersQueryArgs,
  type ManualReviewCheckoutsQueryArgs,
} from './commerceQueries.js';
import {
  assertDocumentIdentity, commerceKeys, documentKeysByPath, isTimestampLike, parseDocumentBatch, parseRow, publicRecord,
} from './commerceDocumentCodec.js';
import {
  parseReadyNotificationCandidate, parseStripeCheckoutRequeueCandidate, parseStripeTerminalNotificationCandidate,
  validateNotificationDueCursor, validateStripeCheckoutRequeueCursor, type NotificationDueCursor,
  type ReadyNotificationCandidate, type StripeCheckoutRequeueCandidate, type StripeCheckoutRequeueCursor, type StripeTerminalNotificationCandidate,
} from './commerceDiscoveryCandidates.js';
import { deliveryOrderSummaryFromDocument } from './deliveryOrderSummaries.js';
import type { WalletDeliveryRecoveryState } from '../../../../shared/contracts.js';
import {
  MAX_SHIPMENT_PAGE_LIMIT,
  MAX_SHIPMENT_PRESENCE_SELECTORS,
  isShipmentHistoryCursor,
  type ShipmentHistoryPage,
  type ShipmentHistoryCursor,
  type ShipmentPresenceRequest,
  type ShipmentPresenceResponse,
} from '../../../../shared/shipmentHistory.js';
import {
  authorityStatement,
  deliveryOwner,
  isObject,
  parseAuthorityControl,
  positiveQueryLimit,
  reportInefficientQuery,
  unavailableCommerce,
  unavailableCommerceData,
} from './commerceRepositorySupport.js';
import { CommerceUnitOfWork } from './commerceUnitOfWork.js';
import { PackStatusOutboxRepository } from './packStatusOutboxRepository.js';
import {
  NotificationOutboxRepository, notificationOutboxAuthorityStatement, requireNotificationOutboxAuthority,
} from './notificationOutboxRepository.js';
import {
  isFulfillmentManualReviewCursor,
  MAX_MANUAL_REVIEW_LIMIT,
} from '../../../../shared/fulfillmentManualReviewPagination.js';

export * from './commerceRepositoryTypes.js';
export { commerceKeyFromPath, commerceKeys } from './commerceDocumentCodec.js';
export { loadCommerceAuthorityControl } from './commerceRepositorySupport.js';
export { CommerceUnitOfWork } from './commerceUnitOfWork.js';

function parseFigureField(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value !== 'string') throw unavailableCommerceData();
  return JSON.parse(value);
}

export class D1CommerceRepository {
  readonly notificationOutbox: NotificationOutboxRepository;
  readonly packStatusOutbox: PackStatusOutboxRepository;

  constructor(private readonly db: D1Database) {
    this.notificationOutbox = new NotificationOutboxRepository(db);
    this.packStatusOutbox = new PackStatusOutboxRepository(db);
  }

  getDudeInventory(args: CommerceInventoryConfig, signal?: AbortSignal) {
    return loadCommerceInventorySnapshot(this.db, args, signal);
  }

  getDudeDraw(args: CommerceInventoryConfig, signal?: AbortSignal) {
    return loadCommerceInventoryDraw(this.db, args, signal);
  }

  async getAdminIrlRedeemRequestForWorkflowStatus(
    operationId: string,
  ): Promise<CommerceDocumentRecord | null> {
    if (!/^airf-v1-[0-9a-f]{64}$/.test(operationId)) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid Admin IRL redeem Workflow operation id.');
    }
    const query = adminIrlRedeemWorkflowStatusQuery(operationId);
    const result = await this.readBatchWithAuthority(
      () => this.db.prepare(query.sql).bind(...query.bindings),
      true,
    );
    if (result.results.length > 1) {
      throw new CommerceRepositoryError('internal', 'Duplicate Admin IRL redeem Workflow operation id.');
    }
    const document = result.results[0] ? parseRow(result.results[0]) : null;
    return document ? publicRecord(document) : null;
  }

  async getReceiptClaimWorkflowOperation(operationId: string): Promise<CommerceDocumentRecord | null> {
    const result = await this.readBatchWithAuthority(() => this.db.prepare(`SELECT ${DOCUMENT_COLUMNS}
      FROM commerce_documents INDEXED BY commerce_receipt_claim_workflow_operation
      WHERE document_kind = 'claim_code'
        AND json_extract(document_json, '$.receiptClaimWorkflowV1.operationId') = ? LIMIT 2`).bind(operationId), true);
    if (result.results.length > 1) throw unavailableCommerceData();
    return result.results[0] ? publicRecord(parseRow(result.results[0])) : null;
  }

  async getStripeCheckoutOperation(dropId: string, owner: string, operationId: string): Promise<CommerceDocumentRecord | null> {
    const result = await this.readBatchWithAuthority(() => this.db.prepare(`SELECT ${DOCUMENT_COLUMNS}
      FROM commerce_documents INDEXED BY commerce_stripe_checkout_operation
      WHERE document_kind = 'stripe_checkout' AND owner = ? AND drop_id = ?
        AND json_extract(document_json, '$.operationId') = ? LIMIT 2`).bind(owner, dropId, operationId), false, true);
    if (result.results.length > 1) throw unavailableCommerceData();
    return result.results[0] ? publicRecord(parseRow(result.results[0])) : null;
  }

  async get(
    key: CommerceDocumentKey,
  ): Promise<CommerceDocumentRecord | null> {
    const result = await this.readBatchWithAuthority(() => this.db.prepare(`SELECT ${DOCUMENT_COLUMNS}
      FROM commerce_authority_control AS authority CROSS JOIN commerce_documents
      WHERE authority.singleton = 1 AND authority.authority_state = 'd1' AND document_path = ?
      LIMIT 1`).bind(key.path), false, key.kind === 'stripe_checkout');
    if (result.results.length > 1) throw unavailableCommerce();
    const document = result.results[0] ? parseRow(result.results[0]) : null;
    if (document && (
      document.key.kind !== key.kind ||
      document.key.dropId !== key.dropId ||
      document.key.documentId !== key.documentId
    )) throw new CommerceRepositoryError('internal', 'Commerce document identity mismatch.');
    return document ? publicRecord(document) : null;
  }

  async getMany(keys: readonly CommerceDocumentKey[]): Promise<Array<CommerceDocumentRecord | null>> {
    if (!keys.length) return [];
    const keysByPath = documentKeysByPath(keys);
    const result = await this.readBatchWithAuthority(() => this.db.prepare(`SELECT ${DOCUMENT_COLUMNS}
      FROM commerce_authority_control AS authority CROSS JOIN commerce_documents
      WHERE authority.singleton = 1 AND authority.authority_state = 'd1'
        AND document_path IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...keysByPath.keys()])),
      false, keys.some(key => key.kind === 'stripe_checkout'));
    const documents = parseDocumentBatch(result.results, keysByPath);
    return keys.map(key => {
      const document = documents.get(key.path);
      return document ? publicRecord(document) : null;
    });
  }

  async getDmxCheckouts(args: { dropId: string; owner: string; sessionIds: readonly string[]; history: boolean }) {
    if (!args.sessionIds.length) return [];
    if (args.sessionIds.length > MAX_SHIPMENT_PAGE_LIMIT) throw new CommerceRepositoryError('invalid-argument', 'Too many DMX sessions.');
    const keys = args.sessionIds.map(id => commerceKeys.stripeCheckout(args.dropId, id));
    const byPath = documentKeysByPath(keys);
    const query = dmxCheckoutsQuery(deliveryOwner(args.owner), [...byPath.keys()]);
    const result = await this.readBatchWithAuthority(() => this.db.prepare(query.sql).bind(...query.bindings), false, true);
    reportInefficientQuery('dmx-checkouts', 'stripe_checkout', result, result.results.length);
    const documents = new Map<string, CommerceDocumentRecord & { conflictingShipments: boolean }>();
    for (const row of result.results) {
      if (row.conflicting_shipments !== 0 && row.conflicting_shipments !== 1) throw unavailableCommerceData();
      let document;
      try {
        document = parseRow(row);
      } catch (error) {
        if (args.history && error instanceof CommerceRepositoryError) continue;
        throw error;
      }
      const key = byPath.get(document.key.path);
      if (!key || documents.has(key.path)) throw unavailableCommerceData();
      assertDocumentIdentity(document.key, key);
      documents.set(key.path, { ...publicRecord(document), conflictingShipments: row.conflicting_shipments === 1 });
    }
    return keys.map(key => documents.get(key.path) ?? null);
  }

  async queryShipmentHistoryPage(args: {
    owner: string; limit: number; dropId?: string; dmxGuest?: boolean; allowPaused?: boolean; startAfter?: ShipmentHistoryCursor;
  }): Promise<ShipmentHistoryPage> {
    const owner = deliveryOwner(args.owner);
    const limit = positiveQueryLimit(args.limit);
    if (limit > MAX_SHIPMENT_PAGE_LIMIT ||
      (args.dropId !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(args.dropId)) ||
      (args.startAfter !== undefined && (!isShipmentHistoryCursor(args.startAfter, owner) ||
        (args.dropId !== undefined && args.startAfter.documentPath.split('/')[1] !== args.dropId)))) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid shipment pagination.');
    }
    const query = shipmentHistoryPageQuery({ ...args, owner, limit: limit + 1 });
    const result = await this.readBatchWithAuthority(() => this.db.prepare(query.sql).bind(...query.bindings), args.allowPaused);
    const page = result.results.slice(0, limit);
    const documents = page.map(parseRow);
    const last = page.at(-1);
    if (last && (typeof last.shipment_sort_at_ms !== 'number' || !Number.isFinite(last.shipment_sort_at_ms))) {
      throw unavailableCommerceData();
    }
    reportInefficientQuery('shipment-history-page', 'delivery_order', result, result.results.length);
    return {
      orders: documents.flatMap((document, index) => {
        const summary = deliveryOrderSummaryFromDocument(document);
        if (args.dmxGuest && !summary?.stripeCheckoutSessionId && page[index].legacy_dmx_shipment !== 1) return [];
        return summary ? [summary] : [];
      }),
      nextCursor: result.results.length > limit && last ? {
        version: 1, owner, sortAtMs: last.shipment_sort_at_ms as number,
        documentPath: documents[documents.length - 1]!.key.path,
      } : null,
    };
  }

  async queryShipmentPresence(args: Pick<ShipmentPresenceRequest, 'stripeSessionIds' | 'deliveries'> & { owner: string }): Promise<ShipmentPresenceResponse> {
    const owner = deliveryOwner(args.owner);
    if ((args.stripeSessionIds?.length ?? 0) + (args.deliveries?.length ?? 0) > MAX_SHIPMENT_PRESENCE_SELECTORS) {
      throw new CommerceRepositoryError('invalid-argument', 'Too many shipment presence selectors.');
    }
    const query = shipmentPresenceQuery({
      owner, stripeSessionIds: args.stripeSessionIds,
      documentPaths: args.deliveries?.map(({ dropId, deliveryId }) => commerceKeys.deliveryOrder(dropId, String(deliveryId)).path),
    });
    if (!query.bindings.length) return { stripeSessionIds: [], deliveries: [] };
    const documents = await this.readDocuments(query, 'shipment-presence', 'delivery_order');
    const summaries = documents.flatMap((document) => {
      const summary = deliveryOrderSummaryFromDocument(document);
      return summary ? [summary] : [];
    });
    const sessions = new Set(summaries.map((summary) => summary.stripeCheckoutSessionId));
    const deliveries = new Set(summaries.map(({ dropId, deliveryId }) => JSON.stringify([dropId, deliveryId])));
    return {
      stripeSessionIds: [...new Set(args.stripeSessionIds ?? [])].filter((id) => sessions.has(id)),
      deliveries: Array.from(new Map((args.deliveries ?? []).map((ref) => [JSON.stringify([ref.dropId, ref.deliveryId]), ref])))
        .filter(([key]) => deliveries.has(key)).map(([, ref]) => ref),
    };
  }

  async queryFulfillmentOrders(args: FulfillmentOrdersQueryArgs): Promise<CommerceDocumentRecord[]> {
    const limit = positiveQueryLimit(args.limit);
    const { dropIds } = args;
    if (dropIds !== undefined && (
      !Array.isArray(dropIds) || !dropIds.length || dropIds.length > MAX_FULFILLMENT_ORDER_DROPS ||
      !dropIds.every(isCommerceDocumentSegment) || new Set(dropIds).size !== dropIds.length ||
      args.dropId !== undefined || args.includeUndated !== true || !normalizeFulfillmentOrderVisibilityFilter(args.visibility)
    )) throw new CommerceRepositoryError('invalid-argument', 'Invalid fulfillment drop selection.');
    if (args.startAfter !== undefined && (
      !isObject(args.startAfter) ||
      (args.startAfter.processedAt === null ? args.includeUndated !== true : !isTimestampLike(args.startAfter.processedAt)) ||
      typeof args.startAfter.documentPath !== 'string'
    )) throw new CommerceRepositoryError('invalid-argument', 'Invalid commerce query cursor.');
    if (dropIds && args.startAfter) {
      const key = parseCommerceDocumentPath(args.startAfter.documentPath);
      if (key?.kind !== 'delivery_order' || !key.dropId || !dropIds.includes(key.dropId)) {
        throw new CommerceRepositoryError('invalid-argument', 'Invalid fulfillment cursor drop.');
      }
    }
    return this.readDocuments(fulfillmentOrdersQuery({ ...args, limit }), 'fulfillment-orders', 'delivery_order');
  }

  async queryFulfillmentDuplicateFigures() {
    const query = fulfillmentFigureInputsQuery(LITTLE_SWAG_BOXES_DROP_ID);
    const result = await this.readBatchWithAuthority(() => this.db.prepare(query.sql).bind(...query.bindings));
    const summary = createDuplicateFigureSummary();
    for (const row of result.results) {
      if (typeof row.document_id !== 'string') throw unavailableCommerceData();
      summary.add({
        documentId: row.document_id,
        data: {
          deliveryId: parseFigureField(row.delivery_id_json),
          source: row.source,
          fulfillmentStatus: row.fulfillment_status,
          items: parseFigureField(row.items_json),
          irlClaims: parseFigureField(row.irl_claims_json),
        },
      });
    }
    return summary.result();
  }

  async queryManualReviewCheckouts(args: ManualReviewCheckoutsQueryArgs): Promise<CommerceDocumentRecord[]> {
    const limit = positiveQueryLimit(args.limit);
    if (limit > MAX_MANUAL_REVIEW_LIMIT + 1 || (args.startAfter !== undefined &&
      !isFulfillmentManualReviewCursor(args.startAfter, args.dropId))) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid manual-review pagination.');
    }
    return this.readDocuments(manualReviewCheckoutsQuery({ ...args, limit }), 'manual-review-checkouts', 'stripe_checkout');
  }

  async queryLegacyClaimAssignments(args: Readonly<{ code: string }>): Promise<CommerceDocumentRecord[]> {
    return this.readDocuments(legacyClaimAssignmentsQuery(args), 'legacy-claim-assignments', 'box_assignment');
  }

  async queryDeliveryOrderOwners(args: Readonly<{
    startAfterOwner?: string;
    limit: number;
  }>): Promise<string[]> {
    const limit = positiveQueryLimit(args.limit);
    const startAfterOwner = args.startAfterOwner === undefined
      ? undefined
      : deliveryOwner(args.startAfterOwner);
    const query = deliveryOrderOwnersQuery({ limit, startAfterOwner });
    const result = await this.readBatchWithAuthority(
      () => this.db.prepare(query.sql).bind(...query.bindings),
    );
    if (result.results.length > limit) throw unavailableCommerceData();
    const owners = result.results.map((row) => {
      if (!isObject(row) || typeof row.owner !== 'string') throw unavailableCommerceData();
      return row.owner;
    });
    reportInefficientQuery('delivery-order-owners', 'delivery_order', result, owners.length);
    return owners;
  }

  async getRecoverySnapshot(key: CommerceDocumentKey<'delivery_order'>): Promise<RecoverySnapshot | null> {
    const result = await this.readRecoveryBatch(() => this.db.prepare(`SELECT ${DOCUMENT_COLUMNS},
      ${recoverySnapshotColumns('commerce_documents')} FROM commerce_documents WHERE document_path = ?`).bind(key.path));
    if (result.results.length > 1) throw unavailableCommerceData();
    const snapshot = result.results[0] ? parseRecoverySnapshot(result.results[0]) : null;
    if (snapshot && (snapshot.order.key.kind !== key.kind || snapshot.order.key.dropId !== key.dropId ||
      snapshot.order.key.documentId !== key.documentId)) throw unavailableCommerceData();
    return snapshot;
  }

  async queryDeliveryRecoveryState(args: Readonly<{
    owner: string;
    nowMs: number;
    preparedNowMs?: number;
  }>): Promise<WalletDeliveryRecoveryState> {
    if (!Number.isFinite(args.nowMs) || (args.preparedNowMs !== undefined && !Number.isFinite(args.preparedNowMs))) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid recovery summary clock.');
    }
    const query = deliveryRecoveryStateQuery(deliveryOwner(args.owner), args.nowMs, args.preparedNowMs ?? Date.now());
    const result = await this.readRecoveryBatch(() => this.db.prepare(query.sql).bind(...query.bindings));
    const row = result.results[0];
    if (result.results.length !== 1 || !row || row.invalid_count !== 0 ||
      typeof row.remaining_processing !== 'number' || !Number.isSafeInteger(row.remaining_processing) || row.remaining_processing < 0 ||
      (row.next_check_at !== null && (typeof row.next_check_at !== 'number' || !Number.isFinite(row.next_check_at)))) {
      throw unavailableCommerceData();
    }
    return buildWalletDeliveryRecoveryState({ remainingProcessing: row.remaining_processing, nextCheckCandidates: [row.next_check_at as number | null] });
  }

  async queryDeliveryRecoveryPage(args: DeliveryRecoveryPageQuery): Promise<RecoverySnapshot[]> {
    const owner = deliveryOwner(args.owner);
    const limit = positiveQueryLimit(args.limit);
    if (limit > 9 || !['processing', 'prepared', 'ready'].includes(args.phase) ||
      (args.dropId !== undefined && !/^[a-z0-9_-]{1,64}$/.test(args.dropId)) ||
      (args.startAfterPath !== undefined && (!args.startAfterPath || args.startAfterPath.length > 512))) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid recovery page.');
    }
    const query = deliveryRecoveryPageQuery({ ...args, owner, limit });
    const statement = () => this.db.prepare(`SELECT page.*, ${recoverySnapshotColumns('page')} FROM (${query.sql}) AS page`).bind(...query.bindings);
    const result = await this.readRecoveryBatch(statement, args.phase === 'ready');
    if (result.results.length > limit) throw unavailableCommerceData();
    reportInefficientQuery('delivery-recovery-page', 'delivery_order', result, result.results.length);
    return result.results.map(parseRecoverySnapshot);
  }

  async queryPendingReadyNotifications(args: {
    limit: number;
    owner?: string;
    dropId?: string;
    startAfterPath?: string;
  }): Promise<CommerceDocumentRecord[]> {
    const limit = positiveQueryLimit(args.limit);
    const query = pendingReadyNotificationsQuery({ ...args, limit });
    const result = await this.readNotificationBatch(
      () => this.db.prepare(query.sql).bind(...query.bindings),
    );
    reportInefficientQuery('pending-ready-notifications', 'delivery_order', result, result.results.length);
    return result.results.map(parseRow).map((document) => publicRecord(document));
  }

  async queryDueReadyNotifications(args: {
    dueAtMs: number;
    limit: number;
    startAfter?: NotificationDueCursor;
  }): Promise<ReadyNotificationCandidate[]> {
    const limit = positiveQueryLimit(args.limit);
    validateNotificationDueCursor(args.startAfter, 'ready');
    if (!Number.isSafeInteger(args.dueAtMs) || args.dueAtMs < 0) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid ready-notification cutoff.');
    }
    const query = dueReadyNotificationsQuery({ ...args, limit });
    const result = await this.readNotificationBatch(
      () => this.db.prepare(query.sql).bind(...query.bindings),
    );
    reportInefficientQuery('due-ready-notifications', 'delivery_order', result, result.results.length);
    return result.results.map(parseReadyNotificationCandidate);
  }

  async queryStaleStripeFulfillments(
    cutoffMs: number,
    limit = 100,
    startAfter?: StripeCheckoutRequeueCursor,
  ): Promise<ReconciliationPage<StripeCheckoutRequeueCandidate>> {
    positiveQueryLimit(limit);
    if (limit > 100) throw new CommerceRepositoryError('invalid-argument', 'Invalid Stripe reconciliation query limit.');
    validateStripeCheckoutRequeueCursor(startAfter);
    if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid Stripe reconciliation cutoff.');
    }
    const query = staleStripeFulfillmentsQuery(cutoffMs, limit + 1, startAfter);
    const result = await this.readBatchWithAuthority(
      () => this.db.prepare(query.sql).bind(...query.bindings),
      false,
      true,
    );
    reportInefficientQuery('stale-stripe-fulfillments', 'stripe_checkout', result, result.results.length);
    return {
      candidates: result.results.slice(0, limit).map((row) => {
        const candidate = parseStripeCheckoutRequeueCandidate(row, cutoffMs);
        if (!candidate) throw unavailableCommerceData();
        return candidate;
      }),
      hasMore: result.results.length > limit,
    };
  }

  async queryDueStripeTerminalNotifications(
    dueAtMs: number,
    limit = 20,
    startAfter?: NotificationDueCursor,
  ): Promise<ReconciliationPage<StripeTerminalNotificationCandidate>> {
    positiveQueryLimit(limit);
    validateNotificationDueCursor(startAfter, 'stripe_terminal');
    if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid Stripe notification cutoff.');
    }
    const query = dueStripeTerminalNotificationsQuery({ dueAtMs, limit: limit + 1, startAfter });
    const result = await this.readNotificationBatch(
      () => this.db.prepare(query.sql).bind(...query.bindings),
      true,
    );
    reportInefficientQuery('due-stripe-terminal-notifications', 'stripe_checkout', result, result.results.length);
    return {
      candidates: result.results.slice(0, limit).map(parseStripeTerminalNotificationCandidate),
      hasMore: result.results.length > limit,
    };
  }

  async begin(nowMs: number): Promise<CommerceUnitOfWork> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new CommerceRepositoryError('invalid-argument', 'Invalid commerce operation timestamp.');
    }
    return new CommerceUnitOfWork(this.db, nowMs);
  }

  async run<T>(nowMs: number, operation: (unit: CommerceUnitOfWork) => Promise<T>): Promise<T> {
    const unit = await this.begin(nowMs);
    try {
      const result = await operation(unit);
      await unit.commit();
      return result;
    } catch (error) {
      unit.rollback();
      throw error;
    }
  }

  private async readDocuments(
    query: CommerceSqlQuery,
    operation: string,
    kind: CommerceDocumentKind,
  ): Promise<CommerceDocumentRecord[]> {
    const result = await this.readBatchWithAuthority(
      () => this.db.prepare(query.sql).bind(...query.bindings),
      false,
      kind === 'stripe_checkout',
    );
    const documents = result.results.map(parseRow);
    reportInefficientQuery(operation, kind, result, documents.length);
    return documents.map((document) => publicRecord(document));
  }

  private readRecoveryBatch(statement: () => D1PreparedStatement, requireNotifications = false): Promise<D1Result<Record<string, unknown>>> {
    return executeGuardedCommerceRead(this.db, statement, {
      guards: [{
        createStatement: () => deliveryRecoveryAuthorityStatement(this.db),
        validate: requireDeliveryRecoveryAuthority,
      }, ...(requireNotifications ? [{
        createStatement: () => notificationOutboxAuthorityStatement(this.db),
        validate: requireNotificationOutboxAuthority,
      }] : [])],
      invalidResult: unavailableCommerceData,
    });
  }

  private readBatchWithAuthority(
    statement: () => D1PreparedStatement,
    allowPaused = false,
    requireCheckoutState = false,
  ): Promise<D1Result<Record<string, unknown>>> {
    return executeGuardedCommerceRead(this.db, statement, {
      guards: [{
        createStatement: () => authorityStatement(this.db, requireCheckoutState),
        validate: (result) => {
          if (result.results.length !== 1) throw unavailableCommerce();
          const control = parseAuthorityControl(result.results[0]);
          if (control.state !== 'd1' && !(allowPaused && control.state === 'paused')) throw unavailableCommerce();
          if (requireCheckoutState && result.results[0].checkout_state_mode !== 'table') throw unavailableCommerce();
        },
      }],
      invalidResult: unavailableCommerce,
      requireMeta: true,
    });
  }

  private readNotificationBatch(statement: () => D1PreparedStatement, requireCheckoutState = false): Promise<D1Result<Record<string, unknown>>> {
    return executeGuardedCommerceRead(this.db, statement, {
      guards: [{
        createStatement: () => notificationOutboxAuthorityStatement(this.db, requireCheckoutState),
        validate: (result) => {
          requireNotificationOutboxAuthority(result);
          if (requireCheckoutState && result.results[0].checkout_state_mode !== 'table') throw unavailableCommerce();
        },
      }],
      invalidResult: unavailableCommerceData,
    });
  }
}
