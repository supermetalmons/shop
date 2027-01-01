import { STRIPE_CHECKOUT_STATUS } from '../../../../shared/stripeCheckoutSession.js';
import { STRIPE_CHECKOUT_FULFILLMENT_PROCESSOR } from '../../../../shared/stripeCheckoutFulfillmentJob.js';
import { STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE } from '../../../../shared/fulfillmentSources.js';
import { dmxStripeNetwork, type DmxStripeDropId } from '../../../../shared/ethereum/dmxStripe.js';
import type { CommerceTimestamp } from './commerceRepositoryTypes.js';
import type { NotificationOutboxFamily } from '../../../../shared/notificationOutbox.js';
import type { FulfillmentManualReviewCursor } from '../../../../shared/contracts.js';
import type { ManualReviewSelection } from '../../../../shared/fulfillmentManualReviewPagination.js';
import type { FulfillmentOrderVisibilityFilter } from '../../../../shared/fulfillmentOrderVisibility.js';
import type { ShipmentHistoryCursor } from '../../../../shared/shipmentHistory.js';
import { stripeCheckoutStateSelectColumns } from './stripeCheckoutStateStore.js';
import { API_DROPS } from './dropConfig.js';
import { DELIVERY_RECOVERY_CURSOR_MAX_PATH_LENGTH } from '../../../../shared/deliveryRecoveryPagination.js';
import { PACK_STATUS_OUTBOX_FIELD_COLUMNS } from '../../../../shared/packStatusOutbox.js';
import type { NotificationDueCursor, StripeCheckoutRequeueCursor } from './commerceDiscoveryCandidates.js';

export type CommerceSqlQuery = {
  bindings: Array<string | number>;
  sql: string;
};

export type FulfillmentOrdersQueryArgs = Readonly<{
  limit: number;
  startAfter?: Readonly<{
    processedAt: CommerceTimestamp | null;
    documentPath: string;
  }>;
} & (
  | { dropId: string; dropIds?: never; visibility?: FulfillmentOrderVisibilityFilter; includeUndated?: boolean }
  | { dropIds: readonly string[]; dropId?: never; visibility: FulfillmentOrderVisibilityFilter; includeUndated: true }
)>;

export type ManualReviewCheckoutsQueryArgs = Readonly<ManualReviewSelection & {
  limit: number;
  startAfter?: FulfillmentManualReviewCursor;
}>;

const DOCUMENT_COLUMN_NAMES = [
  'document_path',
  'document_kind',
  'drop_id',
  'document_id',
  'document_json',
  'version',
  'create_time',
  'update_time',
  'processed_at_seconds',
  'processed_at_nanos',
] as const;

const DOCUMENT_COLUMNS = DOCUMENT_COLUMN_NAMES.join(', ');
export const COMMERCE_DOCUMENT_COLUMNS = `${DOCUMENT_COLUMNS}, ${stripeCheckoutStateSelectColumns()}`;
const SHIPMENT_FIELDS = [
  'source', 'dropId', 'deliveryId', 'status', 'items', 'stripeCheckoutSessionId',
  'createdAt', 'processingAt', 'processedAt', 'fulfillmentStatus',
  'fulfillmentTrackingCode', 'fulfillmentTrackingOwnership', 'fulfillmentLabelTracking', 'fulfillmentUpdatedAt',
] as const;
const SHIPMENT_LABEL_FIELDS = ['labelId', 'shipmentId', 'status', 'carrierCode', 'serviceCode', 'trackingNumber', 'trackable'] as const;
const SHIPMENT_COLUMNS = DOCUMENT_COLUMN_NAMES.map((name) => name === 'document_json'
  ? `json_object(${SHIPMENT_FIELDS.map((field) => `'${field}', document_json -> '$.${field}'`).join(', ')},
      'shipstation', json_object('shipmentId', document_json -> '$.shipstation.shipmentId',
        'voidedLabelIds', document_json -> '$.shipstation.voidedLabelIds',
        'label', json_object(${SHIPMENT_LABEL_FIELDS.map((field) =>
        `'${field}', document_json -> '$.shipstation.label.${field}'`).join(', ')}))) AS document_json`
  : name).join(', ');
const SHIPMENT_PREDICATE = `document_kind = 'delivery_order'
  AND status IN ('processing', 'ready_to_ship') AND source IS NOT 'admin_irl_redeem'
  AND source IS NOT 'admin_receipt_issuance'`;
export const NOTIFICATION_OUTBOX_COLUMNS = 'parent_path, family, drop_id, generation, outcome, state, entries_json, revision, attempt_count, next_attempt_at_ms, claim_id, claim_expires_at_ms, retry_until_ms, created_at_ms, updated_at_ms, last_error_code';
const NOTIFICATION_OUTBOX_ACTIVE_SQL = `EXISTS (
  SELECT 1 FROM commerce_authority_control AS authority
  CROSS JOIN commerce_notification_outbox_control AS control
  WHERE authority.singleton = 1 AND authority.authority_state = 'd1'
    AND control.singleton = 1 AND control.storage_mode = 'table'
)`;

export function notificationOutboxDueQuery(args: { family?: NotificationOutboxFamily; dueAtMs: number; limit: number; startAfter?: NotificationDueCursor }): CommerceSqlQuery {
  const cursor = args.startAfter;
  return {
    sql: `SELECT outbox.parent_path, outbox.family, outbox.next_attempt_at_ms
      FROM commerce_notification_outbox AS outbox
        INDEXED BY ${args.family ? 'commerce_notification_outbox_family_due' : 'commerce_notification_outbox_due'}
      WHERE outbox.state = 'pending' AND outbox.next_attempt_at_ms <= ?${args.family ? ' AND outbox.family = ?' : ''}
        ${cursor ? args.family
          ? 'AND (outbox.next_attempt_at_ms, outbox.parent_path) > (?, ?)'
          : 'AND (outbox.next_attempt_at_ms, outbox.parent_path, outbox.family) > (?, ?, ?)' : ''}
      ORDER BY outbox.next_attempt_at_ms, outbox.parent_path, outbox.family
      LIMIT CASE WHEN ${NOTIFICATION_OUTBOX_ACTIVE_SQL} THEN ? ELSE 0 END`,
    bindings: [args.dueAtMs, ...(args.family ? [args.family] : []),
      ...(cursor ? [cursor.nextAttemptAtMs, cursor.parentPath, ...(args.family ? [] : [cursor.family])] : []), args.limit],
  };
}

function qualifiedDocumentColumns(alias: string): string {
  return DOCUMENT_COLUMN_NAMES.map((name) => `${alias}.${name}`).join(', ');
}

export function stripeChargebackLinkedSessionsQuery(paymentIntentId: string): CommerceSqlQuery {
  return {
    sql: `SELECT DISTINCT
      CASE WHEN document_kind = 'stripe_checkout' THEN document_id
        ELSE json_extract(document_json, '$.stripeCheckoutSessionId') END AS session_id
      FROM commerce_documents INDEXED BY commerce_documents_stripe_payment_intent
      WHERE document_kind IN ('stripe_checkout', 'delivery_order')
        AND (document_kind = 'stripe_checkout' OR (document_kind = 'delivery_order' AND source = ?))
        AND json_extract(document_json, '$.stripePaymentIntentId') = ?`,
    bindings: [STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE, paymentIntentId],
  };
}

export function stripeChargebackMatchedDocumentsQuery(sessionId: string): CommerceSqlQuery {
  const columns = 'document_path, document_kind, document_id, drop_id, document_json';
  return {
    sql: `SELECT ${columns}
      FROM commerce_documents INDEXED BY commerce_stripe_checkouts_session_id
      WHERE document_kind = 'stripe_checkout' AND document_id = ?
      UNION ALL
      SELECT ${columns}
      FROM commerce_documents INDEXED BY commerce_stripe_delivery_orders_session_id
      WHERE document_kind = 'delivery_order' AND source = ?
        AND json_extract(document_json, '$.stripeCheckoutSessionId') = ?`,
    bindings: [sessionId, STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE, sessionId],
  };
}

export type ShipmentHistoryQueryArgs = {
  owner: string;
  limit: number;
  dropId?: string;
  allowPaused?: boolean;
  startAfter?: ShipmentHistoryCursor;
};

export type DmxHistoryArgs = Omit<ShipmentHistoryQueryArgs, 'allowPaused'> & { dropId: DmxStripeDropId };

const SHIPMENT_ORDER = 'shipment_sort_at_ms DESC, document_path DESC';

function shipmentPage(args: ShipmentHistoryQueryArgs, dmxGuest: boolean): CommerceSqlQuery {
  const dmxFields = dmxGuest ? `,
      row_number() OVER (ORDER BY ${SHIPMENT_ORDER}) AS page_position,
      (json_type(document_json, '$.stripeCheckoutSessionId') IS NULL
        AND json_type(document_json, '$.fulfillmentMode') IS NULL
        AND json_type(document_json, '$.dmx') IS NULL
        AND json_type(document_json, '$.offchainOrderHash') IS NULL) AS legacy_dmx_shipment` : '';
  return {
    sql: `SELECT ${SHIPMENT_COLUMNS}, shipment_sort_at_ms${dmxFields}
      FROM commerce_documents INDEXED BY commerce_delivery_orders_shipment_cursor
      WHERE ${SHIPMENT_PREDICATE} AND owner = ?
        ${args.dropId === undefined ? '' : 'AND drop_id = ?'}
        AND length(CAST(document_path AS BLOB)) <= 512
        AND EXISTS (SELECT 1 FROM commerce_authority_control WHERE singleton = 1 AND authority_state ${args.allowPaused ? "IN ('d1', 'paused')" : "= 'd1'"})
        ${args.startAfter ? 'AND (shipment_sort_at_ms, document_path) < (?, ?)' : ''}
      ORDER BY ${SHIPMENT_ORDER} LIMIT ?`,
    bindings: [args.owner, ...(args.dropId === undefined ? [] : [args.dropId]),
      ...(args.startAfter ? [args.startAfter.sortAtMs, args.startAfter.documentPath] : []), args.limit],
  };
}

export function shipmentHistoryPageQuery(args: ShipmentHistoryQueryArgs): CommerceSqlQuery {
  return shipmentPage(args, false);
}

function dmxCheckouts(source: 'orders' | 'history') {
  const selector = source === 'orders' ? 'document_path IN (SELECT value FROM json_each(?))'
    : `document_path IN (
        SELECT 'drops/' || drop_id || '/stripeCheckouts/' || json_extract(document_json, '$.stripeCheckoutSessionId')
        FROM page WHERE page_position <= ? AND json_type(document_json, '$.stripeCheckoutSessionId') = 'text'
      ) AND document_kind = 'stripe_checkout' AND drop_id = ?
      AND document_path = 'drops/' || drop_id || '/stripeCheckouts/' || document_id`;
  return `checkouts AS MATERIALIZED (
    SELECT ${COMMERCE_DOCUMENT_COLUMNS}, owner
    FROM commerce_authority_control AS authority
    CROSS JOIN commerce_documents INDEXED BY sqlite_autoindex_commerce_documents_1
    WHERE authority.singleton = 1 AND authority.authority_state = 'd1'
      AND ${selector} AND owner = ?
  )`;
}

const DMX_CONFLICTING_SHIPMENTS = `CASE WHEN json_extract(checkout_state_json, '$.status') = 'fulfilled' THEN 0 ELSE EXISTS (
  SELECT 1 FROM commerce_documents INDEXED BY commerce_delivery_orders_shipment_session
  WHERE ${SHIPMENT_PREDICATE} AND owner = checkouts.owner AND drop_id = checkouts.drop_id
    AND json_extract(document_json, '$.stripeCheckoutSessionId') = json_extract(checkouts.document_json, '$.sessionId')
    AND source = ? AND json_extract(document_json, '$.authSubject') = json_extract(checkouts.document_json, '$.authSubject')
    AND json_extract(document_json, '$.fulfillmentMode') = json_extract(checkouts.document_json, '$.fulfillmentMode')
  LIMIT 1 OFFSET 1
) END AS conflicting_shipments`;

export function dmxCheckoutsQuery(owner: string, paths: readonly string[]): CommerceSqlQuery {
  return {
    sql: `WITH ${dmxCheckouts('orders')}
      SELECT checkouts.*, ${DMX_CONFLICTING_SHIPMENTS} FROM checkouts`,
    bindings: [JSON.stringify(paths), owner, STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE],
  };
}

export function dmxShipmentHistoryPageQuery(args: DmxHistoryArgs): CommerceSqlQuery {
  const page = shipmentPage({ ...args, limit: args.limit + 1, allowPaused: false }, true);
  return {
    sql: `WITH page AS MATERIALIZED (${page.sql}), ${dmxCheckouts('history')}
      SELECT ${DOCUMENT_COLUMNS}, page_position, shipment_sort_at_ms, legacy_dmx_shipment,
        NULL AS checkout_state_json, NULL AS checkout_state_mode, NULL AS conflicting_shipments FROM page
      UNION ALL
      SELECT ${DOCUMENT_COLUMNS}, NULL, NULL, NULL,
        checkout_state_json, checkout_state_mode, ${DMX_CONFLICTING_SHIPMENTS} FROM checkouts
      UNION ALL
      SELECT ${DOCUMENT_COLUMNS}, NULL, NULL, NULL, NULL, NULL, NULL FROM commerce_documents
      WHERE document_path IN (
        SELECT 'drops/' || drop_id || '/deliveryOrders/' || CAST(json_extract(document_json, '$.deliveryId') AS INTEGER)
        FROM checkouts WHERE json_extract(checkout_state_json, '$.status') = 'fulfilled'
          AND json_type(document_json, '$.deliveryId') IN ('integer', 'real')
      ) AND owner = ?`,
    bindings: [...page.bindings, args.limit, args.dropId, args.owner, STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE, args.owner],
  };
}

export function dueDmxRedemptionsQuery(beforeMs: number, limit: number): CommerceSqlQuery {
  const mainnet = dmxStripeNetwork(1);
  const sepolia = dmxStripeNetwork(11155111);
  return {
    sql: `SELECT * FROM dmx_redemptions
      WHERE published_at_ms IS NULL AND status != 'failed' AND checked_at_ms <= ?
        AND contract_address = CASE chain_id WHEN ? THEN ? WHEN ? THEN ? END
      ORDER BY checked_at_ms, chain_id, contract_address, order_id LIMIT ?`,
    bindings: [beforeMs, mainnet.chainId, mainnet.collectionAddress, sepolia.chainId, sepolia.collectionAddress, limit],
  };
}

export function shipmentPresenceQuery(args: {
  owner: string;
  stripeSessionIds?: readonly string[];
  documentPaths?: readonly string[];
}): CommerceSqlQuery {
  const selectors = [
    { values: args.stripeSessionIds ?? [], field: "json_extract(document_json, '$.stripeCheckoutSessionId')", index: 'commerce_delivery_orders_shipment_session' },
    { values: args.documentPaths ?? [], field: 'document_path', index: 'sqlite_autoindex_commerce_documents_1' },
  ].filter(({ values }) => values.length);
  return {
    sql: selectors.map(({ values, field, index }) => `SELECT ${SHIPMENT_COLUMNS}
      FROM commerce_documents INDEXED BY ${index}
      WHERE ${SHIPMENT_PREDICATE} AND owner = ? AND ${field} IN (${values.map(() => '?').join(', ')})
        AND EXISTS (SELECT 1 FROM commerce_authority_control WHERE singleton = 1 AND authority_state = 'd1')`).join(' UNION ALL '),
    bindings: selectors.flatMap(({ values }) => [args.owner, ...values]),
  };
}

function mergeFulfillmentRanges(branches: string[]): string {
  // D1 allows five terms per compound SELECT. Unbounded subqueries keep the ordered index merge lazy.
  const maxTerms = 5;
  if (branches.length <= maxTerms) return branches.join(' UNION ALL ');
  const groups: string[] = [];
  for (let i = 0; i < branches.length; i += maxTerms) {
    groups.push(`SELECT * FROM (${branches.slice(i, i + maxTerms).join(' UNION ALL ')})`);
  }
  return mergeFulfillmentRanges(groups);
}

function fulfillmentQuery(args: FulfillmentOrdersQueryArgs, columns: string): CommerceSqlQuery {
  const { visibility, startAfter: cursor } = args;
  const index = visibility === undefined
    ? 'commerce_documents_drop_processed_cursor' : 'commerce_delivery_orders_visibility_cursor';
  const select = `SELECT ${columns}
      FROM commerce_documents INDEXED BY ${index}
      WHERE document_kind = 'delivery_order' AND drop_id = ? AND status = 'ready_to_ship'`;
  const filters = visibility === 'all'
    ? [" AND fulfillment_visibility = 'not_shipped'", " AND fulfillment_visibility = 'shipped'"]
    : [visibility === undefined ? '' : ' AND fulfillment_visibility = ?'];
  const values = cursor?.processedAt
    ? [cursor.processedAt.seconds, cursor.processedAt.nanos, cursor.documentPath]
    : cursor ? [cursor.documentPath] : [];
  const placeholders = cursor?.processedAt ? '?, ?, ?' : '?';
  // Share one cursor across all drops to stay within D1's 100-parameter limit.
  const sharedCursor = args.dropIds !== undefined && cursor !== undefined;
  const prefix = sharedCursor ? `WITH boundary AS NOT MATERIALIZED (VALUES (${placeholders})) ` : '';
  const boundary = sharedCursor ? 'SELECT * FROM boundary' : placeholders;
  const bindings: CommerceSqlQuery['bindings'] = sharedCursor ? [...values] : [];
  const branches: string[] = [];
  for (const dropId of args.dropIds ?? [args.dropId]) {
    const scope = visibility === undefined || visibility === 'all' ? [dropId] : [dropId, visibility];
    for (const filter of filters) {
      const branch = select + filter;
      bindings.push(...scope);
      if (!cursor) {
        branches.push(branch);
        continue;
      }
      if (!sharedCursor) bindings.push(...values);
      if (cursor.processedAt === null) {
        branches.push(`${branch} AND processed_at_seconds IS NULL AND processed_at_nanos IS NULL AND document_path < (${boundary})`);
      } else {
        branches.push(`${branch} AND (processed_at_seconds, processed_at_nanos, document_path) < (${boundary})`,
          `${branch} AND processed_at_seconds IS NULL`);
        bindings.push(...scope);
      }
    }
  }
  return {
    sql: `${prefix}${mergeFulfillmentRanges(branches)}
      ORDER BY processed_at_seconds DESC, processed_at_nanos DESC, document_path DESC
      LIMIT CASE WHEN EXISTS (SELECT 1 FROM commerce_authority_control
        WHERE singleton = 1 AND authority_state = 'd1') THEN ? ELSE 0 END`,
    bindings: [...bindings, args.limit],
  };
}

export function fulfillmentOrdersQuery(args: FulfillmentOrdersQueryArgs): CommerceSqlQuery {
  return fulfillmentQuery(args, DOCUMENT_COLUMNS);
}

export function fulfillmentFigureInputsQuery(dropId: string): CommerceSqlQuery {
  const query = fulfillmentQuery({ dropId, visibility: 'all', limit: -1 },
    'document_path, processed_at_seconds, processed_at_nanos, document_id, source, fulfillment_status, document_json');
  return {
    sql: `SELECT document_id, source, fulfillment_status,
      document_json -> '$.deliveryId' AS delivery_id_json,
      (SELECT json_group_array(json_object('kind', item.value -> '$.kind', 'refId', item.value -> '$.refId'))
        FROM json_each(document_json, '$.items') AS item
        WHERE json_type(document_json, '$.items') = 'array' AND item.type = 'object'
          AND item.value ->> '$.kind' IN ('box', 'dude')) AS items_json,
      (SELECT json_group_array(json_object('boxId', claim.value -> '$.boxId',
          'dudeIds', CASE WHEN json_type(claim.value, '$.dudeIds') = 'array'
            THEN claim.value -> '$.dudeIds' ELSE json('[]') END))
        FROM json_each(document_json, '$.irlClaims') AS claim
        WHERE json_type(document_json, '$.irlClaims') = 'array' AND claim.type = 'object') AS irl_claims_json
      FROM (${query.sql})`,
    bindings: query.bindings,
  };
}

const MANUAL_REVIEW_FROM = `FROM commerce_documents INDEXED BY commerce_stripe_checkouts_manual_review_cursor
      WHERE EXISTS (SELECT 1 FROM commerce_authority_control
        WHERE singleton = 1 AND authority_state = 'd1')
        AND document_kind = 'stripe_checkout'
        AND manual_refund_review_required = 1
        AND EXISTS (SELECT 1 FROM commerce_stripe_checkout_state AS checkout_state
          WHERE checkout_state.document_path = commerce_documents.document_path
            AND (checkout_state.status = 'fulfillment_failed' OR
              (checkout_state.status IN ('fulfillment_pending', 'processing') AND
                json_extract(document_json, '$.fulfillmentMode') = 'dmx_physical' AND
                json_type(document_json, '$.dmxAllocationAttention') = 'true')))
        AND json_type(document_json, '$.manualRefundReviewRequired') = 'true'
        AND length(CAST(manual_review_session_id AS BLOB)) <= 256
        AND length(CAST(document_path AS BLOB)) <= 512`;

export function manualReviewCountQuery(dropIds: readonly string[]): CommerceSqlQuery {
  return {
    sql: `SELECT COUNT(*) AS total FROM (
      SELECT DISTINCT drop_id, manual_review_session_id ${MANUAL_REVIEW_FROM}
        AND drop_id IN (${dropIds.map(() => '?').join(', ')})
        AND length(manual_review_session_id) >= 4 AND instr(manual_review_session_id, char(0)) = 0
        AND manual_review_session_id NOT GLOB '*[^A-Za-z0-9_:-]*'
    )`,
    bindings: [...dropIds],
  };
}

export function manualReviewCheckoutsQuery(args: ManualReviewCheckoutsQueryArgs): CommerceSqlQuery {
  const cursor = args.startAfter;
  const bindings: CommerceSqlQuery['bindings'] = [];
  const branches = (args.dropIds ?? [args.dropId]).map(dropId => {
    const select = `SELECT ${COMMERCE_DOCUMENT_COLUMNS}, manual_review_sort_at_ms, manual_review_session_id
      ${MANUAL_REVIEW_FROM} AND drop_id = ?`;
    bindings.push(dropId);
    if (!cursor) return select;
    bindings.push(cursor.sortAtMs);
    if (dropId !== cursor.dropId) return `${select} AND manual_review_sort_at_ms ${dropId > cursor.dropId ? '<=' : '<'} ?`;
    bindings.push(cursor.sessionId, cursor.documentPath);
    return `${select} AND (manual_review_sort_at_ms, manual_review_session_id, document_path) < (?, ?, ?)`;
  });
  return {
    sql: `${mergeFulfillmentRanges(branches)}
      ORDER BY manual_review_sort_at_ms DESC, drop_id ASC, manual_review_session_id COLLATE BINARY DESC,
        document_path COLLATE BINARY DESC
      LIMIT ?`,
    bindings: [...bindings, args.limit],
  };
}

export function legacyClaimAssignmentsQuery(args: Readonly<{ code: string }>): CommerceSqlQuery {
  return {
    sql: `SELECT ${DOCUMENT_COLUMNS}
      FROM commerce_authority_control AS authority CROSS JOIN commerce_documents
      WHERE authority.singleton = 1 AND authority.authority_state = 'd1'
        AND document_kind = 'box_assignment' AND irl_claim_code = ?
      ORDER BY document_path ASC
      LIMIT 2`,
    bindings: [args.code],
  };
}

export function adminIrlRedeemWorkflowStatusQuery(operationId: string): CommerceSqlQuery {
  return {
    sql: `SELECT ${DOCUMENT_COLUMNS}
      FROM commerce_authority_control AS authority CROSS JOIN commerce_documents
      WHERE
        authority.singleton = 1 AND
        document_kind = 'admin_irl_redeem_request' AND
        json_type(document_json, '$.workflowFinalizeV1.operationId') = 'text' AND
        json_extract(document_json, '$.workflowFinalizeV1.operationId') = ?
      ORDER BY document_path ASC
      LIMIT 2`,
    bindings: [operationId],
  };
}

export function deliveryOrderOwnersQuery(args: Readonly<{
  startAfterOwner?: string;
  limit: number;
}>): CommerceSqlQuery {
  const cursorPredicate = args.startAfterOwner === undefined ? '' : ' AND\n        document.owner > ?';
  return {
    sql: `SELECT DISTINCT document.owner AS owner
      FROM commerce_authority_control AS authority
      CROSS JOIN commerce_documents AS document INDEXED BY commerce_documents_delivery_owner_path
      WHERE
        authority.singleton = 1 AND
        authority.authority_state = 'd1' AND
        document.document_kind = 'delivery_order' AND
        document.owner IS NOT NULL AND
        typeof(document.owner) = 'text' AND
        length(document.owner) BETWEEN 32 AND 44 AND
        document.owner NOT GLOB '*[^0-9A-Za-z]*' AND
        document.owner NOT GLOB '*[0OIl]*'${cursorPredicate}
      ORDER BY document.owner ASC
      LIMIT ?`,
    bindings: args.startAfterOwner === undefined ? [args.limit] : [args.startAfterOwner, args.limit],
  };
}

function invalidRecoveryUuidSql(column: string): string {
  return `(length(${column}) <> 36 OR substr(${column}, 9, 1) <> '-' OR substr(${column}, 14, 1) <> '-'
    OR substr(${column}, 19, 1) <> '-' OR substr(${column}, 24, 1) <> '-'
    OR substr(${column}, 15, 1) <> '4' OR lower(substr(${column}, 20, 1)) NOT IN ('8', '9', 'a', 'b')
    OR length(replace(${column}, '-', '')) <> 32 OR lower(replace(${column}, '-', '')) GLOB '*[^0-9a-f]*')`;
}

export function deliveryRecoveryStateQuery(owner: string, nowMs: number, preparedNowMs: number): CommerceSqlQuery {
  return {
    sql: `SELECT COUNT(*) FILTER (WHERE document.status = 'processing') AS remaining_processing,
      MIN(CASE WHEN document.status = 'processing' THEN
        max(?, COALESCE(recovery.processing_retry_at_ms, ?), COALESCE(recovery.lease_expires_at_ms, 0))
      WHEN recovery.prepared_delay_ms IS NOT NULL THEN
        COALESCE(recovery.prepared_explicit_at_ms, document.recovery_created_at_ms + recovery.prepared_delay_ms, ?)
      END) FILTER (WHERE document.recovery_delivery_id IS NOT NULL
        AND document.drop_id IN (SELECT value FROM json_each(?))) AS next_check_at,
      COUNT(*) FILTER (WHERE document.recovery_metadata_valid IS NOT 1 OR recovery.parent_path IS NULL
        OR ${invalidRecoveryUuidSql('recovery.generation')}
        OR (recovery.lease_id IS NOT NULL AND ${invalidRecoveryUuidSql('recovery.lease_id')})) AS invalid_count
      FROM commerce_authority_control AS authority
      CROSS JOIN commerce_documents AS document INDEXED BY commerce_documents_delivery_owner_status
      LEFT JOIN commerce_delivery_recovery AS recovery ON recovery.parent_path = document.document_path
      WHERE authority.singleton = 1 AND authority.authority_state = 'd1'
        AND document.document_kind = 'delivery_order' AND document.owner = ?
        AND document.status IN ('processing', 'prepared')`,
    bindings: [nowMs, nowMs, preparedNowMs, JSON.stringify(Object.keys(API_DROPS)), owner],
  };
}

export type DeliveryRecoveryPageQuery = Readonly<{
  owner: string;
  dropId?: string;
  phase: 'processing' | 'prepared' | 'ready';
  startAfterPath?: string;
  limit: number;
}>;

export function deliveryRecoveryPageQuery(args: DeliveryRecoveryPageQuery): CommerceSqlQuery {
  if (args.phase === 'ready') return pendingReadyNotificationsQuery(args, true);
  return {
    sql: `SELECT ${qualifiedDocumentColumns('document')}
      FROM commerce_documents AS document INDEXED BY commerce_documents_delivery_owner_status
      WHERE EXISTS (SELECT 1 FROM commerce_authority_control AS authority
          WHERE authority.singleton = 1 AND authority.authority_state = 'd1')
        AND document.document_kind = 'delivery_order' AND document.owner = ? AND document.status = ?
        AND length(CAST(document.document_path AS BLOB)) <= ${DELIVERY_RECOVERY_CURSOR_MAX_PATH_LENGTH}
        ${args.dropId === undefined ? '' : 'AND document.drop_id = ? AND document.document_path >= ? AND document.document_path < ?'}
        ${args.startAfterPath === undefined ? '' : 'AND document.document_path > ?'}
      ORDER BY document.document_path ASC LIMIT ?`,
    bindings: [args.owner, args.phase, ...(args.dropId === undefined ? [] : [args.dropId,
      `drops/${args.dropId}/deliveryOrders/`, `drops/${args.dropId}/deliveryOrders0`]),
      ...(args.startAfterPath === undefined ? [] : [args.startAfterPath]), args.limit],
  };
}

export function deliveryOrdersByOwnerQuery(args: Readonly<{
  owner: string;
  limit: number;
  excludeDropId?: string;
  excludeDropIds?: readonly string[];
}>): CommerceSqlQuery {
  const excluded = [...new Set([...(args.excludeDropId === undefined ? [] : [args.excludeDropId]), ...(args.excludeDropIds ?? [])])];
  return {
    sql: `SELECT ${qualifiedDocumentColumns('document')},
          COALESCE(path_revision.revision, 0) AS path_revision
        FROM commerce_documents AS document INDEXED BY commerce_documents_delivery_owner_path
        LEFT JOIN commerce_document_path_revisions AS path_revision
          ON path_revision.document_path = document.document_path
        WHERE document.document_kind = 'delivery_order' AND document.owner = ?
        ${excluded.map(() => 'AND document.drop_id <> ?').join(' ')}
        ORDER BY document.document_path ASC
        LIMIT ?`,
    bindings: [args.owner, ...excluded, args.limit],
  };
}

export function pendingReadyNotificationsQuery(args: Readonly<{
  limit: number;
  owner?: string;
  dropId?: string;
  startAfterPath?: string;
}>, recoveryPage = false): CommerceSqlQuery {
  const ownerPredicate = args.owner === undefined ? '' : ' AND pending.owner = ? AND document.owner = pending.owner';
  const orderedPath = args.owner === undefined ? 'outbox.parent_path' : 'pending.parent_path';
  const cursorPredicate = args.startAfterPath === undefined ? '' : ` AND ${orderedPath} > ?`;
  const bindings = [
    ...(args.owner === undefined ? [] : [args.owner]),
    ...(args.startAfterPath === undefined ? [] : [args.startAfterPath]),
    ...(args.dropId === undefined ? [] : [args.dropId,
      `drops/${args.dropId}/deliveryOrders/`, `drops/${args.dropId}/deliveryOrders0`]),
  ];
  return {
    sql: `SELECT ${qualifiedDocumentColumns('document')}
    ${args.owner === undefined
      ? `FROM commerce_notification_outbox AS outbox INDEXED BY commerce_notification_outbox_pending_path
    CROSS JOIN commerce_documents AS document`
      : `FROM commerce_notification_outbox_pending_owners AS pending INDEXED BY commerce_notification_outbox_pending_owner_path
    CROSS JOIN commerce_notification_outbox AS outbox
    CROSS JOIN commerce_documents AS document`}
    WHERE outbox.parent_path = document.document_path
      AND document.document_kind = 'delivery_order' AND document.status = 'ready_to_ship'
      ${recoveryPage ? `AND length(CAST(document.document_path AS BLOB)) <= ${DELIVERY_RECOVERY_CURSOR_MAX_PATH_LENGTH}` : ''}
      AND outbox.family = 'ready' AND outbox.state = 'pending'${args.owner === undefined ? '' : " AND pending.parent_path = outbox.parent_path AND pending.family = 'ready'"}${ownerPredicate}${cursorPredicate}${args.dropId === undefined ? '' : ` AND document.drop_id = ? AND ${orderedPath} >= ? AND ${orderedPath} < ?`}
    ORDER BY ${orderedPath} ASC
    LIMIT CASE WHEN ${NOTIFICATION_OUTBOX_ACTIVE_SQL} THEN ? ELSE 0 END`,
    bindings: [...bindings, args.limit],
  };
}

export function dueReadyNotificationsQuery(args: Readonly<{
  dueAtMs: number;
  limit: number;
  startAfter?: NotificationDueCursor;
}>): CommerceSqlQuery {
  return {
    sql: `SELECT document.document_path, document.document_kind, document.drop_id, document.document_id,
        document.document_json -> '$.deliveryId' AS delivery_id_json,
        document.document_json -> '$.dropId' AS drop_id_json, outbox.next_attempt_at_ms
      FROM commerce_notification_outbox AS outbox INDEXED BY commerce_notification_outbox_family_due
      CROSS JOIN commerce_documents AS document
      WHERE document.document_path = outbox.parent_path
        AND outbox.family = 'ready' AND outbox.state = 'pending' AND outbox.next_attempt_at_ms <= ?
        AND document.document_kind = 'delivery_order' AND document.status = 'ready_to_ship'
        ${args.startAfter ? 'AND (outbox.next_attempt_at_ms, outbox.parent_path) > (?, ?)' : ''}
      ORDER BY outbox.next_attempt_at_ms, outbox.parent_path
      LIMIT CASE WHEN ${NOTIFICATION_OUTBOX_ACTIVE_SQL} THEN ? ELSE 0 END`,
    bindings: [args.dueAtMs, ...(args.startAfter ? [args.startAfter.nextAttemptAtMs, args.startAfter.parentPath] : []), args.limit],
  };
}

export function packStatusOutboxDueQuery(args: { dropId: string; dueAtMs: number; limit: number }): CommerceSqlQuery {
  return {
    sql: `SELECT ${Object.values(PACK_STATUS_OUTBOX_FIELD_COLUMNS).join(', ')} FROM commerce_pack_status_outbox INDEXED BY commerce_pack_status_outbox_due
      WHERE drop_id = ? AND state = 'pending' AND next_attempt_at_ms <= ?
      ORDER BY next_attempt_at_ms, parent_path LIMIT ?`,
    bindings: [args.dropId, args.dueAtMs, args.limit],
  };
}

export function staleStripeFulfillmentsQuery(
  cutoffMs: number,
  limit = 100,
  startAfter?: StripeCheckoutRequeueCursor,
): CommerceSqlQuery {
  const fields = ['fulfillmentProcessor', 'lastStripeWebhookEventId', 'lastStripeWebhookEventType'];
  const columns = DOCUMENT_COLUMN_NAMES.map((name) => name === 'document_json'
    ? `json_object(${fields.map((field) => `'${field}', document.document_json -> '$.${field}'`).join(', ')}) AS document_json`
    : `document.${name}`).join(', ');
  return {
    sql: `SELECT ${columns}, ${stripeCheckoutStateSelectColumns('document')}
      FROM commerce_authority_control AS authority
      CROSS JOIN commerce_stripe_checkout_state AS checkout_state INDEXED BY commerce_stripe_checkout_state_reconciliation_due
      CROSS JOIN commerce_documents AS document
      WHERE
        authority.singleton = 1 AND
        authority.authority_state = 'd1' AND
        document.document_path = checkout_state.document_path AND
        document.document_kind = 'stripe_checkout' AND
        document.fulfillment_processor = '${STRIPE_CHECKOUT_FULFILLMENT_PROCESSOR}' AND
        checkout_state.status IN ('${STRIPE_CHECKOUT_STATUS.FULFILLMENT_PENDING}', '${STRIPE_CHECKOUT_STATUS.PROCESSING}') AND
        json_type(document.document_json, '$.lastStripeWebhookEventId') = 'text' AND
        checkout_state.updated_at_ms <= ?
        ${startAfter ? 'AND (checkout_state.updated_at_ms, checkout_state.document_path) > (?, ?)' : ''}
      ORDER BY checkout_state.updated_at_ms ASC, checkout_state.document_path ASC
      LIMIT ?`,
    bindings: [cutoffMs, ...(startAfter ? [startAfter.updatedAtMs, startAfter.checkoutPath] : []), limit],
  };
}

export function dueStripeTerminalNotificationsQuery(args: Readonly<{
  dueAtMs: number;
  limit: number;
  startAfter?: NotificationDueCursor;
}>): CommerceSqlQuery {
  return {
    sql: `SELECT document.document_path, document.document_kind, document.drop_id, document.document_id, due.next_attempt_at_ms
      FROM commerce_notification_outbox_stripe_due AS due INDEXED BY commerce_notification_outbox_stripe_due_at
      CROSS JOIN commerce_notification_outbox AS outbox
      CROSS JOIN commerce_documents AS document
      WHERE due.parent_path = outbox.parent_path AND due.family = outbox.family
        AND document.document_path = outbox.parent_path
        AND outbox.family = 'stripe_terminal' AND outbox.state = 'pending'
        AND due.next_attempt_at_ms <= ? AND outbox.next_attempt_at_ms = due.next_attempt_at_ms
        ${args.startAfter ? 'AND (due.next_attempt_at_ms, due.parent_path) > (?, ?)' : ''}
        AND document.document_kind = 'stripe_checkout'
        AND EXISTS (SELECT 1 FROM commerce_stripe_checkout_state AS checkout_state
          WHERE checkout_state.document_path = document.document_path
            AND ((outbox.outcome = 'fulfilled' AND checkout_state.status = 'fulfilled') OR
              (outbox.outcome = 'manual_review' AND checkout_state.status = 'fulfillment_failed' AND document.manual_refund_review_required = 1)))
      ORDER BY due.next_attempt_at_ms, due.parent_path
      LIMIT CASE WHEN ${NOTIFICATION_OUTBOX_ACTIVE_SQL} THEN ? ELSE 0 END`,
    bindings: [args.dueAtMs, ...(args.startAfter ? [args.startAfter.nextAttemptAtMs, args.startAfter.parentPath] : []), args.limit],
  };
}
