import { commerceRoutes } from '../../../shared/api/commerce.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID } from '../../../shared/ethereum/dmxStripe.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import bs58 from 'bs58';
import {
  parseAdminIrlRedeemFinalizeResult,
  parseAdminIrlRedeemPrepareResponse,
  parseDeliveryPrepareResponse,
  parseIrlClaimPrepareResponse,
  parseIssueReceiptsResult,
  parseReceiptTransferPrepareResponse,
  parseRecoverDeliveryOrdersResult,
  parseRevealDudesResponse,
  parseRevealDudesSubmissionUnknownDetails,
  parseStripeReceiptClaimResponse,
} from '../../../shared/commerceResponses.ts';
import {
  revealDudesSubmissionUnknownDetails,
  createCommerceApiClient,
  stripeCheckoutOperationAfterFailure,
  stripeCheckoutOperationState,
  stripeCheckoutOperationWithCredential,
} from '../../../src/api/commerce.ts';
import {
  ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
  ADMIN_IRL_REDEEM_FINALIZE_OVERALL_TIMEOUT_MS,
  ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  ADMIN_IRL_REDEEM_FINALIZE_RECOVERY,
  ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
  createAdminIrlRedeemFinalizeOperationId,
  parseAdminIrlRedeemFinalizePendingResponse,
  STRIPE_CHECKOUT_OPERATION_HEADER,
  STRIPE_CHECKOUT_RETRY_HEADER,
  STRIPE_CHECKOUT_RETRY_SAME_OPERATION,
  type AdminIrlRedeemFinalizeOperationId,
} from '../../../shared/contracts.ts';
import {
  addFulfillmentOrderToShipStationRequestPayload,
  createFulfillmentApiClient,
  parseFulfillmentShipStationAddressCorrectionDetails,
  ShipStationPurchaseError,
} from '../../../src/api/fulfillment.ts';
import {
  parseAddFulfillmentOrderToShipStation,
  parseFulfillmentStatusUpdate,
  parseGetFulfillmentShipStationLabel,
  parseGetFulfillmentShipStationRates,
  parsePurchaseFulfillmentShipStationLabel,
  parseUpdateFulfillmentAddress,
  parseVoidFulfillmentShipStationLabel,
} from '../../../shared/fulfillmentWrites.ts';
import { profileRoutes } from '../../../shared/api/profile.ts';
import { createProfileApiClient, saveProfileAddressRequest } from '../../../src/api/profile.ts';
import {
  ProfileApiError,
  requestProfileApi,
  type AuthenticatedApiCall,
  type ProfileApiClientDependencies,
} from '../../../src/api/transport.ts';

const OWNER = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
const DESTINATION = '11111111111111111111111111111112';
const REVEAL_SIGNATURE = bs58.encode(new Uint8Array(64).fill(5));
const RECENT_BLOCKHASH = bs58.encode(new Uint8Array(32).fill(7));
const ZERO_SIGNATURE = bs58.encode(new Uint8Array(64));
const ZERO_BLOCKHASH = bs58.encode(new Uint8Array(32));
const STRIPE_CHECKOUT_OPERATION_ID = '11111111-1111-4111-8111-111111111111';

const ADMIN_IRL_REDEEM_FINALIZE_RESPONSE = {
  processed: true,
  dropId: 'card_nft_2',
  requestId: 'AbCdEfGhIjKlMnOpQrSt',
  deliveryId: 7,
  receiptTxs: [],
  claimCodes: ['ABCDEF-1234567890'],
  boxes: [{
    boxId: 3,
    receiptAssetId: DESTINATION,
    claimCode: 'ABCDEF-1234567890',
    dudeIds: [1, 2, 3],
  }],
  cards: [],
} as const;

const ADMIN_IRL_REDEEM_FINALIZE_REQUEST = {
  requestId: ADMIN_IRL_REDEEM_FINALIZE_RESPONSE.requestId,
  dropId: ADMIN_IRL_REDEEM_FINALIZE_RESPONSE.dropId,
  transferSignature: REVEAL_SIGNATURE,
} as const;

function expectedAdminIrlRedeemOperationId(staffWallet: string): AdminIrlRedeemFinalizeOperationId {
  const hash = createHash('sha256')
    .update(JSON.stringify([
      ADMIN_IRL_REDEEM_FINALIZE_REQUEST.dropId,
      ADMIN_IRL_REDEEM_FINALIZE_REQUEST.requestId,
      ADMIN_IRL_REDEEM_FINALIZE_REQUEST.transferSignature,
      staffWallet,
    ]))
    .digest('hex');
  return `airf-v1-${hash}`;
}

const ADMIN_IRL_REDEEM_OPERATION_ID = expectedAdminIrlRedeemOperationId(OWNER);
const OTHER_ADMIN_IRL_REDEEM_OPERATION_ID = expectedAdminIrlRedeemOperationId(DESTINATION);

function adminIrlRedeemPending(operationId = ADMIN_IRL_REDEEM_OPERATION_ID) {
  return {
    accepted: true,
    operationId,
    status: 'pending',
    retryAfterMs: ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  } as const;
}

test('Admin IRL finalization operation ids hash the exact canonical tuple', async () => {
  assert.equal(
    await createAdminIrlRedeemFinalizeOperationId([
      ADMIN_IRL_REDEEM_FINALIZE_REQUEST.dropId,
      ADMIN_IRL_REDEEM_FINALIZE_REQUEST.requestId,
      ADMIN_IRL_REDEEM_FINALIZE_REQUEST.transferSignature,
      OWNER,
    ]),
    ADMIN_IRL_REDEEM_OPERATION_ID,
  );
});

test('Stripe checkout operation ids survive one retry and rotate when inputs change', () => {
  const ids = [
    STRIPE_CHECKOUT_OPERATION_ID,
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ];
  const createId = () => ids.shift() || assert.fail('unexpected operation id request');
  const first = stripeCheckoutOperationState(null, {
    dropId: 'card_nft_2',
    quantity: 1,
    returnUrl: ' https://mons.shop/drop ',
  }, 'auth-one', createId);
  const retry = stripeCheckoutOperationState(first, {
    dropId: 'card_nft_2',
    quantity: 1,
    returnUrl: 'https://mons.shop/drop',
  }, 'auth-one', createId);
  const distinct = stripeCheckoutOperationState(retry, {
    dropId: 'card_nft_2',
    quantity: 2,
    returnUrl: 'https://mons.shop/drop',
  }, 'auth-one', createId);
  const changedIdentity = stripeCheckoutOperationState(distinct, {
    dropId: 'card_nft_2',
    quantity: 2,
    returnUrl: 'https://mons.shop/drop',
  }, 'auth-two', createId);

  assert.equal(retry.operationId, first.operationId);
  assert.notEqual(distinct.operationId, first.operationId);
  assert.notEqual(changedIdentity.operationId, distinct.operationId);
});

test('Stripe retries retain the original return fragment but a changed query starts a new checkout', () => {
  const request = { dropId: 'card_nft_2', quantity: 1, returnUrl: 'https://mons.shop/drop?item=1#art' };
  const first = stripeCheckoutOperationState(null, request, 'buyer');
  const retry = stripeCheckoutOperationState(first, { ...request, returnUrl: 'https://mons.shop/drop?item=1#inventory' }, 'buyer');
  const next = stripeCheckoutOperationState(retry, { ...request, returnUrl: 'https://mons.shop/drop?item=2#inventory' }, 'buyer');
  assert.equal(retry.operationId, first.operationId);
  assert.deepEqual(retry.request, request);
  assert.notEqual(next.operationId, first.operationId);
  assert.equal(next.request.returnUrl, 'https://mons.shop/drop?item=2#inventory');
});

test('Stripe checkout operation ids adopt an initially unresolved identity only once', () => {
  const ids = [
    STRIPE_CHECKOUT_OPERATION_ID,
    '22222222-2222-4222-8222-222222222222',
  ];
  const createId = () => ids.shift() || assert.fail('unexpected operation id request');
  const unresolved = stripeCheckoutOperationState(null, {
    dropId: 'card_nft_2',
    quantity: 1,
  }, null, createId);
  const resolved = stripeCheckoutOperationState(unresolved, {
    dropId: 'card_nft_2',
    quantity: 1,
  }, 'auth-one', createId);
  const changed = stripeCheckoutOperationState(resolved, {
    dropId: 'card_nft_2',
    quantity: 1,
  }, 'auth-two', createId);

  assert.equal(resolved.operationId, unresolved.operationId);
  assert.equal(resolved.authSubject, 'auth-one');
  assert.notEqual(changed.operationId, resolved.operationId);
});

test('Stripe checkout operations retain the credential that actually sent the request', () => {
  const ids = [
    STRIPE_CHECKOUT_OPERATION_ID,
    '22222222-2222-4222-8222-222222222222',
  ];
  const createId = () => ids.shift() || assert.fail('unexpected operation id request');
  const unresolved = stripeCheckoutOperationState(null, {
    dropId: 'card_nft_2',
    quantity: 1,
  }, null, createId);
  const sentByAuthOne = stripeCheckoutOperationWithCredential(unresolved, 'auth-one');
  const retryAsAuthTwo = stripeCheckoutOperationState(sentByAuthOne, {
    dropId: 'card_nft_2',
    quantity: 1,
  }, 'auth-two', createId);

  assert.equal(sentByAuthOne.operationId, unresolved.operationId);
  assert.equal(sentByAuthOne.authSubject, 'auth-one');
  assert.deepEqual(stripeCheckoutOperationWithCredential(sentByAuthOne, 'auth-one'), sentByAuthOne);
  assert.throws(() => stripeCheckoutOperationWithCredential(sentByAuthOne, 'auth-two'), (error: unknown) =>
    error instanceof ProfileApiError && error.code === 'auth-subject-changed' && !error.retrySameOperation);
  assert.notEqual(retryAsAuthTwo.operationId, sentByAuthOne.operationId);
});

test('Stripe checkout observes the credential before a failed request returns', async () => {
  let observed = '';
  const commerce = createCommerceApiClient(async (_pathname, _data, _credentialCapture, options) => {
    options?.onCredential?.('auth-one');
    throw new TypeError('network failed');
  });

  await assert.rejects(
    commerce.createStripeCheckoutSession(
      { dropId: 'card_nft_2', quantity: 1 },
      STRIPE_CHECKOUT_OPERATION_ID,
      (authSubject) => { observed = authSubject; },
    ),
    /network failed/,
  );
  assert.equal(observed, 'auth-one');
});

test('Stripe checkout operation ids survive only uncertain failures', () => {
  const current = stripeCheckoutOperationState(null, { dropId: 'card_nft_2' }, null);
  const uncertain = new ProfileApiError({
    code: 'unavailable',
    message: 'Temporarily unavailable.',
    retrySameOperation: true,
  });
  const definitive = new ProfileApiError({
    code: 'unavailable',
    message: 'Temporarily unavailable.',
  });

  assert.equal(stripeCheckoutOperationAfterFailure(current, uncertain), current);
  assert.equal(stripeCheckoutOperationAfterFailure(current, new TypeError('network failed')), current);
  assert.equal(stripeCheckoutOperationAfterFailure(current, definitive), null);
});


test('label purchases default to a status check without dispatch callbacks and honor explicit recovery actions', async () => {
  const request = {
    deliveryId: 7, dropId: 'card_nft_2', rateId: 'rate-1', expectedTotal: { currency: 'usd', amount: 10 },
    requestId: crypto.randomUUID(),
  };
  const check = async (call: AuthenticatedApiCall, expected: ShipStationPurchaseError['action']) => {
    const client = createFulfillmentApiClient(call);
    await assert.rejects(client.purchaseFulfillmentShipStationLabel(request), error => {
      assert.ok(error instanceof ShipStationPurchaseError);
      assert.equal(error.action, expected);
      return true;
    });
  };
  await check(async () => ({}), 'check-status');
  await check(async () => { throw new TypeError('Disconnected'); }, 'check-status');
  const limited = (details?: unknown) => async () => {
    throw new ProfileApiError({ status: 429, code: 'resource-exhausted', message: 'Rate limited.', details });
  };
  await check(limited(), 'check-status');
  await check(limited({ kind: 'shipstation-label-purchase', action: 'retry' }), 'check-status');
  for (const action of ['check-status', 'refresh-rates', 'review'] as const) {
    await check(limited({ kind: 'shipstation-label-purchase', action }), action);
    await check(async () => {
      throw new ProfileApiError({
        status: 409, code: 'failed-precondition', message: 'Purchase rejected.',
        details: { kind: 'shipstation-label-purchase', action },
      });
    }, action);
  }
});

test('domain clients select authenticated routes through injected transport', async () => {
  const calls: Array<{
    pathname: string;
    data: unknown;
    headers?: Readonly<Record<string, string>>;
    replaySafe?: boolean;
  }> = [];
  const stop = new Error('stop after request capture');
  const call: AuthenticatedApiCall = async ({ path: pathname }, data, _credential, options) => {
    calls.push({ pathname, data, headers: options?.headers, replaySafe: options?.replaySafe });
    throw stop;
  };
  const profile = createProfileApiClient({
    callProfileApi: call,
    createProfileAddressId: () => 'AbCdEfGhIjKlMnOpQrSt',
  });
  const commerce = createCommerceApiClient(call);
  const fulfillment = createFulfillmentApiClient(call);
  const cases: Array<() => Promise<unknown>> = [
    () => profile.saveEncryptedAddress('cipher', 'Turkey', 'hint', 'owner@example.com', 'TR'),
    () => profile.solanaAuth(OWNER, 'message', new Uint8Array(64)),
    () => profile.reconcileProfileState({ mergeStripeDeliveryOrders: true }),
    () => profile.loadProfileStateFromServer(),
    () => profile.getAdminProfileView(OWNER),
    () => profile.getAnonymousStripeDeliveryHistory(),
    () => profile.listDeliveryOrderOwners({ cursor: 'next', pageSize: 10 }),
    () => commerce.createStripeCheckoutSession({
      dropId: 'card_nft_2',
      quantity: 1,
    }, STRIPE_CHECKOUT_OPERATION_ID),
    () => commerce.revealDudes(OWNER, DESTINATION, 'card_nft_2'),
    () => commerce.requestDeliveryTx(OWNER, {
      itemIds: [DESTINATION],
      addressId: 'AbCdEfGhIjKlMnOpQrSt',
    }, 'card_nft_2'),
    () => commerce.prepareReceiptTransferTx({
      owner: OWNER,
      dropId: 'card_nft_2',
      receiptAssetId: OWNER,
      destination: DESTINATION,
    }),
    () => commerce.prepareAdminIrlRedeemTx({
      owner: OWNER,
      dropId: 'card_nft_2',
      itemIds: [DESTINATION],
    }),
    () => commerce.finalizeAdminIrlRedeem({
      requestId: 'AbCdEfGhIjKlMnOpQrSt',
      dropId: 'card_nft_2',
      transferSignature: REVEAL_SIGNATURE,
    }),
    () => commerce.issueReceipts(OWNER, 17, REVEAL_SIGNATURE, 'card_nft_2'),
    () => commerce.recoverMyDeliveryOrders({ dropId: 'card_nft_2', deliveryId: 17, force: true }),
    () => commerce.requestClaimTx(OWNER, '1234567890'),
    () => commerce.claimStripeReceipt({ code: 'ABCDEF-1234567890', recipient: OWNER }),
    () => fulfillment.listFulfillmentOrders({ dropId: 'card_nft_2', limit: 10 }),
    () => fulfillment.listFulfillmentManualReviewCheckouts({ dropId: 'card_nft_2' }),
    () => fulfillment.updateFulfillmentStatus(17, 'Shipped', 'card_nft_2', '', 'tracking'),
    () => fulfillment.updateFulfillmentAddress(17, 'Full address', 'card_nft_2'),
    () => fulfillment.addFulfillmentOrderToShipStation(17, 'card_nft_2'),
    () => fulfillment.getFulfillmentShipStationRates(17, 'card_nft_2'),
    () => fulfillment.purchaseFulfillmentShipStationLabel({
      dropId: 'card_nft_2',
      deliveryId: 17,
      rateId: 'rate-1',
      expectedTotal: { currency: 'usd', amount: 10 },
      requestId: 'request-1',
    }),
    () => fulfillment.getFulfillmentShipStationLabel(17, 'card_nft_2'),
    () => fulfillment.voidFulfillmentShipStationLabel({
      dropId: 'card_nft_2',
      deliveryId: 17,
      labelId: 'label-1',
    }),
  ];
  for (const run of cases) {
    await assert.rejects(run, error => calls.at(-1)?.pathname === '/fulfillment/shipstation-label-purchase'
      ? error instanceof ShipStationPurchaseError && error.action === 'check-status' && error.cause === stop : error === stop);
  }
  assert.deepEqual(calls.map(({ pathname }) => pathname), [
    '/profile/addresses',
    '/auth/solana',
    '/profile/reconcile',
    '/profile/state',
    '/admin/profile',
    '/profile/anonymous-stripe-delivery-history',
    '/admin/delivery-order-owners',
    '/checkout/session',
    '/boxes/reveal',
    '/delivery/prepare',
    '/receipts/transfer/prepare',
    '/admin/irl-redeem/prepare',
    '/admin/irl-redeem/finalize',
    '/delivery/receipts/issue',
    '/delivery/receipts/recover',
    '/claims/irl/prepare',
    '/receipts/stripe/claim/start',
    '/fulfillment/orders',
    '/fulfillment/manual-review-checkouts',
    '/fulfillment/order-status',
    '/fulfillment/order-address',
    '/fulfillment/shipstation-shipment',
    '/fulfillment/shipstation-rates',
    '/fulfillment/shipstation-label-purchase',
    '/fulfillment/shipstation-label',
    '/fulfillment/shipstation-label-void',
  ]);
  assert.deepEqual(calls[0]?.data, {
    id: 'AbCdEfGhIjKlMnOpQrSt',
    encrypted: 'cipher',
    country: 'Turkey',
    countryCode: 'TR',
    hint: 'hint',
    email: 'owner@example.com',
  });
  assert.deepEqual(calls[4]?.data, { ownerWallet: OWNER, shipmentsPage: {} });
  assert.deepEqual(calls[5]?.data, { shipmentsPage: {} });
  assert.deepEqual(calls[7]?.data, { dropId: 'card_nft_2', quantity: 1 });
  assert.equal(calls[7]?.headers?.[STRIPE_CHECKOUT_OPERATION_HEADER], STRIPE_CHECKOUT_OPERATION_ID);
  assert.equal(calls[7]?.replaySafe, true);
  assert.equal(calls[12]?.replaySafe, true);
  assert.equal(calls[19]?.headers?.['X-Mons-Expected-Status'], 'unset');
  assert.equal(calls[19]?.headers?.['X-Mons-Order-Tracking'], '2');
  for (const call of calls.slice(-5)) {
    assert.equal(call.headers?.['X-Mons-Tracking'], 'label');
    assert.equal(call.headers?.['X-Mons-Order-Tracking'], '2');
  }
});

test('automatic saves carry a compatible URL for older Workers', async () => {
  const value = 'https://tracking.example/label';
  for (const mode of ['preserve', 'carrier'] as const) {
    const api = createFulfillmentApiClient(async (_path, data, _credential, options) => {
      assert.deepEqual(data, { deliveryId: 17, status: 'Shipped', dropId: 'card_nft_2', trackingCode: value });
      assert.equal(options?.headers?.['X-Mons-Tracking'], mode);
      assert.equal(options?.headers?.['X-Mons-Order-Tracking'], '2');
      assert.equal(options?.headers?.['X-Mons-Expected-Status'], 'Preparing');
      return { deliveryId: 17, fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: value };
    });
    await api.updateFulfillmentStatus(17, 'Shipped', 'card_nft_2', 'Preparing', { mode, value });
  }
});

test('versioned fulfillment responses require a positive version and an explicit tracking code or clear', () => {
  const shipment = { deliveryId: 7, shipmentId: 'shipment-1' };
  const label = { shipmentId: shipment.shipmentId, labelId: 'label-1', status: 'completed' };
  const status = { deliveryId: 7, fulfillmentStatus: 'Shipped' };
  const voided = { ...shipment, label: { ...label, status: 'voided' } };
  assert.equal(parseFulfillmentStatusUpdate({ ...status, fulfillmentTrackingCode: null }), null);
  for (const fulfillmentTrackingCode of [null, 'TRACK-1']) {
    assert.equal(parseVoidFulfillmentShipStationLabel({ ...voided, fulfillmentTrackingCode }), null);
  }
  for (const [parse, response] of [
    [parseFulfillmentStatusUpdate, status],
    [parseAddFulfillmentOrderToShipStation, { ...shipment, alreadyAdded: true }],
    [parseGetFulfillmentShipStationLabel, { ...shipment, label }],
    [parsePurchaseFulfillmentShipStationLabel, { ...shipment, label, alreadyPurchased: false }],
    [parseGetFulfillmentShipStationRates, { ...shipment, packageCount: 1, rates: [], invalidRates: [] }],
    [parseVoidFulfillmentShipStationLabel, voided],
  ] as const) {
    const versioned = { ...response, fulfillmentTrackingVersion: 42 };
    assert.equal(parse(versioned), null);
    for (const fulfillmentTrackingCode of [null, 'TRACK-1', 'https://tracking.example/7']) {
      const tracked = { ...versioned, fulfillmentTrackingCode };
      assert.deepEqual(parse(tracked), tracked);
    }
    for (const fulfillmentTrackingCode of [undefined, '', ' TRACK-1', 'TRACK-1 ', false, 1]) {
      assert.equal(parse({ ...versioned, fulfillmentTrackingCode }), null);
    }
    for (const fulfillmentTrackingVersion of [undefined, null, '1', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(parse({ ...response, fulfillmentTrackingVersion, fulfillmentTrackingCode: 'TRACK-1' }), null);
    }
  }
});

test('only a versioned unknown purchase without an active label or PDF can offer label confirmation', () => {
  const offer = {
    deliveryId: 7, shipmentId: 'shipment-1', purchaseUnknown: true, canConfirmLabel: true,
    fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 8,
  };
  assert.deepEqual(parseGetFulfillmentShipStationLabel(offer), offer);
  for (const invalid of [
    { canConfirmLabel: false }, { canConfirmLabel: 'true' }, { purchaseUnknown: false },
    { fulfillmentTrackingVersion: 0 }, { labelDownloadUrl: 'https://example.com/label.pdf' },
    { label: { labelId: 'label-1', shipmentId: offer.shipmentId, status: 'completed' } },
  ]) assert.equal(parseGetFulfillmentShipStationLabel({ ...offer, ...invalid }), null);
  assert.equal(parseGetFulfillmentShipStationLabel({
    deliveryId: 7, shipmentId: 'shipment-1', purchaseUnknown: true, canConfirmLabel: true,
  }), null);
});

test('label confirmation requires the exact active label, shipment and a newer order version', async () => {
  const shipmentId = 'shipment-1';
  const confirmLabel = { labelId: 'label-1', shipmentId, orderVersion: 8 };
  const label = { labelId: 'label-1', shipmentId, status: 'completed' };
  const result = { deliveryId: 7, shipmentId, label, fulfillmentTrackingCode: null, fulfillmentTrackingVersion: 9 };
  const confirm = (patch: object) => createFulfillmentApiClient(async ({ path }, body, _, options) => {
    assert.equal(path, '/fulfillment/shipstation-label');
    assert.equal(options?.headers?.['X-Mons-Order-Tracking'], '2');
    assert.deepEqual(body, { deliveryId: 7, dropId: 'card_nft_2', confirmLabel });
    return { ...result, ...patch };
  }).getFulfillmentShipStationLabel(7, 'card_nft_2', confirmLabel);
  assert.deepEqual(await confirm({}), result);
  assert.equal((await confirm({ label: { ...label, status: 'processing' } })).label?.status, 'processing');
  for (const invalid of [
    { purchaseUnknown: true }, { fulfillmentTrackingVersion: 8 }, { deliveryId: 8 },
    { shipmentId: 'other', label: { ...label, shipmentId: 'other' } },
    { label: { ...label, labelId: 'other' } }, { label: { ...label, status: 'voided' } },
    { label: { ...label, status: 'error' } }, { label: undefined },
  ]) await assert.rejects(confirm(invalid), /Invalid fulfillment ShipStation label response/);
});

test('listed fulfillment orders preserve valid tracking versions even when the code is absent', async () => {
  const order = {
    dropId: 'card_nft_2', deliveryId: 7, owner: OWNER, status: 'ready_to_ship',
    address: {}, boxes: [], looseDudes: [], cardClaims: [], relics: [],
  };
  const list = (fields: object) => createFulfillmentApiClient(async () => ({
    orders: [{ ...order, ...fields }],
  })).listFulfillmentOrders({ dropId: order.dropId });
  for (const fields of [
    { fulfillmentTrackingVersion: 1 },
    { fulfillmentTrackingVersion: Number.MAX_SAFE_INTEGER, fulfillmentTrackingCode: 'TRACK-1' },
  ]) assert.deepEqual((await list(fields)).orders, [{ ...order, ...fields }]);
  for (const fulfillmentTrackingVersion of [null, '1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(list({ fulfillmentTrackingVersion }), /Invalid fulfillment orders response/);
  }
  await assert.rejects(list({ fulfillmentTrackingCode: null }), /Invalid fulfillment orders response/);
});

test('111K fulfillment rejects a page with an incomplete crate or malformed artwork IDs', async () => {
  const order = {
    dropId: '111k_devnet', deliveryId: 7, owner: `0x${'12'.repeat(20)}`, source: 'ethereum', status: 'ready_to_ship',
    address: { full: null }, boxes: [{ boxId: 1, dudeIds: [3, 4] }], looseDudes: [5], relics: [2], cardClaims: [],
  };
  const first = { ...order, deliveryId: 8, boxes: [], looseDudes: [6], relics: [] };
  const list = (fields: object) => createFulfillmentApiClient(async () => ({
    orders: [first, { ...order, ...fields }],
  })).listFulfillmentOrders({ dropId: order.dropId });
  assert.deepEqual((await list({})).orders, [first, order]);
  for (const fields of [
    { boxes: [{ boxId: 1 }] }, { boxes: [null] }, { boxes: [{ boxId: 1, dudeIds: null }] },
    ...['1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].flatMap(id => [
      { boxes: [{ boxId: id, dudeIds: [] }] },
      { boxes: [{ boxId: 1, dudeIds: [3, id] }] },
      { looseDudes: [5, id] },
    ]),
  ]) await assert.rejects(list(fields), /Invalid fulfillment orders response/, JSON.stringify(fields));
});

test('fulfillment preserves legacy boxes and validates receipt, address and shipping fields', async () => {
  const legacy = {
    dropId: 'card_nft_2', deliveryId: 7, owner: OWNER, status: 'ready_to_ship',
    address: { full: '***' }, boxes: [{ boxId: 1, claimCode: '1234567890', dudeIds: [] }], looseDudes: [], cardClaims: [],
  };
  const box = { boxId: 2, assetId: DESTINATION, receiptClaimCode: 'ABCDEF-1234567890', receiptClaimStatus: 'pending', dudeIds: [42] };
  const label = { shipmentId: 'shipment-1', labelId: 'label-1', status: 'completed', totalCost: { currency: 'usd', amount: 5 } };
  const current = {
    ...legacy, deliveryId: 8, boxes: [box], relics: [], fulfillmentStatus: 'Preparing', fulfillmentTrackingVersion: 3,
    address: { email: 'buyer@example.com', full: null }, shipstationPackage: { length: 12, width: 9, height: 2, weight: 4 },
    shipstationShipmentId: label.shipmentId, shipstationLabel: label,
  };
  const list = (fields: object) => createFulfillmentApiClient(async () => ({
    orders: [legacy, { ...current, ...fields }], nextCursor: null,
  })).listFulfillmentOrders({ dropId: legacy.dropId });
  assert.deepEqual(await list({}), { orders: [{ ...legacy, relics: [] }, current], nextCursor: null });
  for (const fields of [
    ...['assetId', 'claimCode', 'receiptClaimCode', 'receiptClaimStatus'].map(key => ({ boxes: [{ ...box, [key]: 42 }] })),
    { boxes: [{ ...box, unexpected: true }] }, { address: { ...current.address, unexpected: true } },
    { address: { full: {} } }, { address: { email: false } }, { address: { phone: 42 } }, { address: { countryCode: 1 } },
    { fulfillmentStatus: 'unknown' }, { processedAt: 'yesterday' }, { stripeChargeback: 'false' },
    { shipstationPackage: { ...current.shipstationPackage, weight: '4' } }, { shipstationPackageCount: -1 },
    { shipstationLabel: { ...label, totalCost: { currency: 'usd', amount: '5' } } },
    { shipstationLabel: { ...label, unexpected: true } },
  ]) await assert.rejects(list(fields), /Invalid fulfillment orders response/, JSON.stringify(fields));
});

test('manual review validates checkout totals and nested address fields', async () => {
  const checkout = {
    dropId: 'card_nft_2', sessionId: 'cs_test_review', owner: OWNER, quantity: 1, amountTotal: 0, currency: 'usd',
    address: { full: null, country: 'US', countryCode: 'US', email: 'buyer@example.com' },
  };
  const list = (fields: object) => createFulfillmentApiClient(async () => ({
    checkouts: [{ ...checkout, ...fields }], nextCursor: null,
  })).listFulfillmentManualReviewCheckouts({ dropId: checkout.dropId });
  assert.deepEqual(await list({}), { checkouts: [checkout], nextCursor: null });
  for (const fields of [
    { address: { full: [] } }, { address: { email: 42 } }, { address: { country: false } },
    { quantity: 0 }, { amountTotal: -1 }, { errorMessage: {} },
  ]) await assert.rejects(list(fields), /Invalid fulfillment manual-review response/, JSON.stringify(fields));
});

test('fulfillment orders require a valid card-claims array at the API boundary', async () => {
  const order = {
    dropId: 'card_nft_2', deliveryId: 7, owner: OWNER, status: 'ready_to_ship',
    address: {}, boxes: [], looseDudes: [],
  };
  const invalidClaims: unknown[] = [
    undefined, null, {}, 'claims', [null], [[]], [42], [{}],
    ...[undefined, null, '42', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]
      .map(figureId => [{ figureId }]),
    ...['assetId', 'receiptClaimCode', 'receiptClaimStatus']
      .flatMap(key => [null, 42, false, {}].map(value => [{ figureId: 42, [key]: value }])),
    [{ figureId: 42, unexpected: true }],
    [{ figureId: 42 }, { figureId: 0 }],
  ];
  const missing = createFulfillmentApiClient(async () => ({ orders: [order] }));
  await assert.rejects(missing.listFulfillmentOrders({ dropId: order.dropId }), /Invalid fulfillment orders response/);
  for (const cardClaims of invalidClaims) {
    const client = createFulfillmentApiClient(async () => ({
      orders: [{ ...order, cardClaims: [] }, { ...order, cardClaims }],
    }));
    await assert.rejects(client.listFulfillmentOrders({ dropId: order.dropId }), /Invalid fulfillment orders response/);
  }
});

test('fulfillment orders preserve empty and populated card-claims arrays', async () => {
  const order = {
    dropId: 'card_nft_2', deliveryId: 7, owner: OWNER, status: 'ready_to_ship',
    address: {}, boxes: [], looseDudes: [42],
  };
  for (const cardClaims of [
    [],
    [{ figureId: 42 }],
    [{ figureId: 42, assetId: 'card-42', receiptClaimCode: 'CARD-SECRET', receiptClaimStatus: 'unclaimed' }],
    [{ figureId: Number.MAX_SAFE_INTEGER, assetId: '', receiptClaimCode: '', receiptClaimStatus: '' }],
  ]) {
    const client = createFulfillmentApiClient(async () => ({ orders: [{ ...order, cardClaims }], nextCursor: null }));
    assert.deepEqual(await client.listFulfillmentOrders({ dropId: order.dropId }), {
      orders: [{ ...order, cardClaims, relics: [] }], nextCursor: null,
    });
  }
});

test('domain client factories apply successful response contracts', async () => {
  const profileState = {
    responseMode: 'profile-state' as const,
    sessionWallet: null,
    profile: null,
    shipments: null,
    nextCursor: null,
  };
  const profile = createProfileApiClient({
    callProfileApi: async ({ path: pathname }, data) => {
      assert.equal(pathname, '/profile/state');
      assert.deepEqual(data, { shipmentsPage: { limit: 50 } });
      return profileState;
    },
    createProfileAddressId: () => 'AbCdEfGhIjKlMnOpQrSt',
  });
  assert.deepEqual(await profile.loadProfileStateFromServer(), profileState);

  const checkoutSession = {
    id: 'cs_test_factory_123',
    url: 'https://checkout.stripe.com/c/pay/factory',
    livemode: false,
  };
  let checkoutCredential = '';
  const commerce = createCommerceApiClient(async ({ path: pathname }, data, credentialCapture, options) => {
    assert.equal(pathname, '/checkout/session');
    assert.deepEqual(data, {
      dropId: 'card_nft_2',
      quantity: 1,
    });
    assert.equal(options?.headers?.[STRIPE_CHECKOUT_OPERATION_HEADER], STRIPE_CHECKOUT_OPERATION_ID);
    options?.onCredential?.('anonymous-subject');
    assert.ok(credentialCapture);
    credentialCapture.authSubject = 'anonymous-subject';
    return checkoutSession;
  });
  assert.deepEqual(
    await commerce.createStripeCheckoutSession({
      dropId: 'card_nft_2',
      quantity: 1,
    }, STRIPE_CHECKOUT_OPERATION_ID, (authSubject) => { checkoutCredential = authSubject; }),
    { ...checkoutSession, authSubject: 'anonymous-subject' },
  );
  assert.equal(checkoutCredential, 'anonymous-subject');

  const statusUpdate = {
    deliveryId: 17,
    fulfillmentStatus: 'Shipped' as const,
    fulfillmentTrackingCode: 'tracking-17',
  };
  const fulfillment = createFulfillmentApiClient(async ({ path: pathname }, data, _credential, options) => {
    assert.equal(pathname, '/fulfillment/order-status');
    assert.deepEqual(options?.headers, { 'X-Mons-Expected-Status': 'Shipped', 'X-Mons-Order-Tracking': '2' });
    assert.deepEqual(data, {
      deliveryId: 17,
      status: 'Shipped',
      dropId: 'card_nft_2',
      trackingCode: 'tracking-17',
    });
    return statusUpdate;
  });
  assert.deepEqual(
    await fulfillment.updateFulfillmentStatus(17, 'Shipped', 'card_nft_2', 'Shipped', 'tracking-17'),
    statusUpdate,
  );
});

test('cancelling an export before dispatch stops the order read without a timeout or retry', async () => {
  const controller = new AbortController();
  const waiting = Promise.withResolvers<{ authSubject: string }>();
  let attempts = 0;
  let reads = 0;
  const read = () => requestProfileApi('/fulfillment/orders', { dropId: 'card_nft_2' }, {
    fetch: async () => { reads++; return Response.json({ orders: [], nextCursor: null }); },
    getCredential: () => { attempts++; return waiting.promise; },
    origin: () => '/api',
    timeoutMs: 1000,
  }, undefined, { signal: controller.signal });
  const pending = read();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  waiting.resolve({ authSubject: 'staff' });
  await assert.rejects(read(), { name: 'AbortError' });
  assert.equal(attempts, 1);
  assert.equal(reads, 0);
});

test('profile API client sends bearer JSON without caching and refreshes once after 401', async () => {
  const refreshes: boolean[] = [];
  const authorizations: string[] = [];
  const signals: AbortSignal[] = [];
  const observedCredentials: string[] = [];
  let calls = 0;
  const credentialCapture: { authSubject?: string } = {};
  const payload = await requestProfileApi(
    '/profile/shipments',
    { ownerWallet: OWNER },
    {
      fetch: async (input, init) => {
        calls += 1;
        assert.equal(String(input), 'https://api.mons.shop/profile/shipments');
        assert.equal(init?.method, 'POST');
        assert.equal(init?.cache, 'no-store');
        const signal = init?.signal;
        assert.ok(signal);
        signals.push(signal);
        assert.deepEqual(JSON.parse(String(init?.body)), { ownerWallet: OWNER });
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('content-type'), 'application/json');
        assert.equal(headers.get('x-mons-csrf'), '1');
        assert.equal(init?.credentials, 'same-origin');
        authorizations.push(headers.get('authorization') || '');
        return calls === 1
          ? Response.json({ ok: false, error: { code: 'unauthenticated', message: 'Expired.' } }, { status: 401 })
          : Response.json({ responseMode: 'shipments', wallet: OWNER, orders: [], nextCursor: null });
      },
      getCredential: async (forceRefresh) => {
        refreshes.push(forceRefresh);
        return {
          authSubject: 'subject-a',
          token: forceRefresh ? 'fresh-token' : 'cached-token',
        };
      },
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
    credentialCapture,
    { onCredential: (authSubject) => observedCredentials.push(authSubject) },
  );
  assert.deepEqual(payload, { responseMode: 'shipments', wallet: OWNER, orders: [], nextCursor: null });
  assert.deepEqual(refreshes, [false, true]);
  assert.deepEqual(authorizations, ['Bearer cached-token', 'Bearer fresh-token']);
  assert.equal(signals[0], signals[1]);
  assert.equal(credentialCapture.authSubject, 'subject-a');
  assert.deepEqual(observedCredentials, ['subject-a', 'subject-a']);
});

test('profile API client never replays a request after the auth subject changes', async () => {
  let calls = 0;
  await assert.rejects(
    requestProfileApi('/auth/solana', {
      wallet: OWNER,
      message: 'signed-for-subject-a',
      signature: Array(64).fill(1),
    }, {
      fetch: async () => {
        calls += 1;
        return Response.json({
          ok: false,
          error: { code: 'unauthenticated', message: 'Expired.' },
        }, { status: 401 });
      },
      getCredential: async (forceRefresh) => ({
        authSubject: forceRefresh ? 'subject-b' : 'subject-a',
      }),
      origin: () => '/api',
      timeoutMs: 1000,
    }),
    (error) => {
      const value = error as { code?: unknown; message?: unknown };
      return value.code === 'auth-subject-changed' && value.message === 'Authentication changed. Please retry.';
    },
  );
  assert.equal(calls, 1);
});

test('profile API client uses cookie credentials without exposing an anonymous bearer', async () => {
  let authorization: string | null = 'unset';
  const payload = await requestProfileApi('/profile/state', {}, {
    fetch: async (input, init) => {
      assert.equal(String(input), '/api/profile/state');
      const headers = new Headers(init?.headers);
      authorization = headers.get('authorization');
      assert.equal(headers.get('x-mons-csrf'), '1');
      assert.equal(init?.credentials, 'same-origin');
      return Response.json({ responseMode: 'profile-state', sessionWallet: null, profile: null, shipments: null, nextCursor: null });
    },
    getCredential: async () => ({ authSubject: 'anon:123e4567-e89b-42d3-a456-426614174000' }),
    origin: () => '/api',
    timeoutMs: 1000,
  });
  assert.equal(authorization, null);
  assert.deepEqual(payload, { responseMode: 'profile-state', sessionWallet: null, profile: null, shipments: null, nextCursor: null });
});

test('profile API client caps timeout overrides and returns a stable deadline error', async () => {
  let fetchCalled = false;
  await assert.rejects(
    requestProfileApi('/fulfillment/shipstation-rates', { deliveryId: 7, dropId: 'card_nft_2' }, {
      fetch: async () => {
        fetchCalled = true;
        return Response.json({});
      },
      getCredential: async () => new Promise<never>(() => undefined),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 10,
    }, undefined, { timeoutMs: 1_000 }),
    (error) => {
      const value = error as { code?: unknown; message?: unknown };
      return value.code === 'deadline-exceeded' && value.message === 'Profile API request timed out.';
    },
  );
  assert.equal(fetchCalled, false);
});

test('profile API body deadlines preserve settled checkout retry guidance', async () => {
  for (const testCase of [
    { status: 400, retryHeader: false, expected: false },
    { status: 502, retryHeader: false, expected: true },
    { status: 502, retryHeader: true, expected: true },
  ]) {
    await assert.rejects(
      requestProfileApi(
        '/checkout/session',
        { dropId: 'card_nft_2' },
        {
          fetch: async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), {
            status: testCase.status,
            headers: testCase.retryHeader
              ? { [STRIPE_CHECKOUT_RETRY_HEADER]: STRIPE_CHECKOUT_RETRY_SAME_OPERATION }
              : {},
          }),
          getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
          origin: () => 'https://api.mons.shop',
          timeoutMs: 10,
        },
        undefined,
        { replaySafe: true },
      ),
      (error) => error instanceof ProfileApiError &&
        error.code === 'deadline-exceeded' &&
        error.retrySameOperation === testCase.expected,
    );
  }
});

test('profile API retains checkout operations only for unrecognized infrastructure failures', async () => {
  const dependencies = (response: () => Response) => ({
    fetch: async () => response(),
    getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
    origin: () => 'https://api.mons.shop',
    timeoutMs: 1000,
  });
  const cases = [
    {
      response: () => Response.json({
        ok: false,
        error: { code: 'unavailable', message: 'Stripe checkout is temporarily unavailable.' },
      }, { status: 502 }),
      retry: false,
    },
    { response: () => new Response('gateway failure', { status: 502 }), retry: true },
    { response: () => Response.json({ gateway: 'failure' }, { status: 502 }), retry: true },
  ];

  for (const testCase of cases) {
    await assert.rejects(
      requestProfileApi(
        '/checkout/session',
        { dropId: 'card_nft_2' },
        dependencies(testCase.response),
        undefined,
        { replaySafe: true },
      ),
      (error) => error instanceof ProfileApiError && error.retrySameOperation === testCase.retry,
    );
  }
});

test('profile API parses only canonical finalization recovery guidance', async () => {
  for (const testCase of [
    { recovery: ADMIN_IRL_REDEEM_FINALIZE_RECOVERY, expected: ADMIN_IRL_REDEEM_FINALIZE_RECOVERY },
    { recovery: 'restart', expected: undefined },
    { recovery: undefined, expected: undefined },
  ] as const) {
    await assert.rejects(
      requestProfileApi(
        '/admin/irl-redeem/finalize',
        ADMIN_IRL_REDEEM_FINALIZE_REQUEST,
        {
          fetch: async () => Response.json({
            ok: false,
            error: {
              code: 'unavailable',
              message: 'Finalization is unavailable.',
              ...(testCase.recovery === undefined ? {} : { recovery: testCase.recovery }),
            },
          }, { status: 502 }),
          getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
          origin: () => 'https://api.mons.shop',
          timeoutMs: 1000,
        },
        undefined,
        { replaySafe: true },
      ),
      (error) => error instanceof ProfileApiError &&
        error.recovery === testCase.expected &&
        error.retrySameOperation === false,
    );
  }
});

test('profile API client preserves stable error codes and rejects malformed JSON', async () => {
  await assert.rejects(
    requestProfileApi(
      '/admin/profile',
      { ownerWallet: OWNER },
      {
        fetch: async () => Response.json({
          ok: false,
          error: { code: 'permission-denied', message: 'Admin access denied.', details: { reason: 'wallet' } },
        }, { status: 403 }),
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: 1000,
      },
    ),
    (error) => {
      const value = error as { code?: unknown; message?: unknown; details?: unknown };
      return value.code === 'permission-denied' &&
        value.message === 'Admin access denied.' &&
        JSON.stringify(value.details) === JSON.stringify({ reason: 'wallet' });
    },
  );

  await assert.rejects(
    requestProfileApi(
      '/admin/irl-redeem/finalize',
      ADMIN_IRL_REDEEM_FINALIZE_REQUEST,
      {
        fetch: async () => Response.json({ ok: false, error: 'commerce-maintenance' }, { status: 503 }),
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: 1000,
      },
    ),
    (error) => error instanceof ProfileApiError &&
      error.code === 'commerce-maintenance' &&
      error.message === 'Commerce is temporarily unavailable.' &&
      error.status === 503,
  );

  await assert.rejects(
    requestProfileApi(
      '/profile/anonymous-stripe-delivery-history',
      {},
      {
        fetch: async () => new Response('not-json', { status: 200 }),
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: 1000,
      },
    ),
    (error) => {
      const value = error as { code?: unknown; retrySameOperation?: unknown };
      return value.code === 'unavailable' && value.retrySameOperation === false;
    },
  );

  await assert.rejects(
    requestProfileApi(
      '/checkout/session',
      { dropId: 'card_nft_2' },
      {
        fetch: async () => Response.json({
          ok: false,
          error: { code: 'unavailable', message: 'Stripe checkout is temporarily unavailable.' },
        }, {
          status: 502,
          headers: { [STRIPE_CHECKOUT_RETRY_HEADER]: STRIPE_CHECKOUT_RETRY_SAME_OPERATION },
        }),
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: 1000,
      },
    ),
    (error) => error instanceof ProfileApiError && error.retrySameOperation,
  );
});

test('profile shipment histories validate delivery orders and discard non-public fields', () => {
  const order = {
    dropId: 'card_nft_2',
    deliveryId: 7,
    status: 'ready_to_ship',
    items: [{ kind: 'box', refId: 3 }],
  };
  const page = { orders: [order], nextCursor: null };
  const extra = { ...page, orders: [{ ...order, private: true }] };
  const invalid = { ...page, orders: [{ ...order, deliveryId: 0 }] };
  assert.deepEqual(profileRoutes.anonymousHistory.decode(extra, {}), page);
  assert.deepEqual(profileRoutes.dmxHistory.decode(extra, { chainId: 1 }), page);
  assert.equal(profileRoutes.anonymousHistory.decode(invalid, {}), null);
  assert.equal(profileRoutes.dmxHistory.decode(invalid, {}), null);
  assert.equal(profileRoutes.anonymousHistory.decode({ ...page, orders: {} }, {}), null);
});

test('profile session and reconciliation responses validate identity and recovery values', () => {
  const request = { wallet: OWNER, message: 'message', signature: Array(64).fill(0) };
  assert.deepEqual(profileRoutes.solanaAuth.decode({ wallet: OWNER }, request), { wallet: OWNER });
  assert.equal(profileRoutes.solanaAuth.decode({ wallet: DESTINATION }, request), null);
  assert.equal(profileRoutes.solanaAuth.decode({ wallet: OWNER, extra: true }, request), null);
  const result = { mergedStripeDeliveryOrders: 2, deliveryRecovery: { nextCheckAt: 123 } };
  assert.deepEqual(profileRoutes.reconcile.decode(result, { includeDeliveryRecovery: true }), result);
  assert.equal(profileRoutes.reconcile.decode({ ...result, mergedStripeDeliveryOrders: -1 }, {}), null);
  assert.equal(profileRoutes.reconcile.decode({ ...result, deliveryRecovery: { nextCheckAt: '123' } }, {}), null);
  const owners = { owners: [OWNER], nextCursor: null, hasMore: false };
  assert.deepEqual(profileRoutes.deliveryOrderOwners.decode(owners, {}), owners);
  assert.equal(profileRoutes.deliveryOrderOwners.decode({ ...owners, owners: ['invalid'] }, {}), null);
});

test('profile state client sends an exact authenticated request and validates independent sections', async () => {
  const payload = await requestProfileApi(
    '/profile/state',
    {},
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/profile/state');
        assert.equal(init?.method, 'POST');
        assert.deepEqual(JSON.parse(String(init?.body)), {});
        return Response.json({
          responseMode: 'profile-state',
          sessionWallet: OWNER,
          profile: { status: 'ready', value: { wallet: OWNER, email: 'owner@example.com' } },
          shipments: { status: 'error', error: { code: 'unavailable', message: 'Shipments unavailable.' } },
        });
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
  );
  assert.deepEqual(profileRoutes.state.decode(payload, {}), payload);
});

test('profile API retries one 401 with a fresh token and then fails terminally', async () => {
  const refreshes: boolean[] = [];
  let calls = 0;
  await assert.rejects(
    requestProfileApi('/profile/state', {}, {
      fetch: async () => {
        calls += 1;
        return Response.json({
          ok: false,
          error: { code: 'unauthenticated', message: 'Authentication is required.' },
        }, { status: 401 });
      },
      getCredential: async (forceRefresh) => {
        refreshes.push(forceRefresh);
        return {
          authSubject: OWNER,
          token: forceRefresh ? 'fresh-token' : 'cached-token',
        };
      },
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    }),
    (error) => (error as { code?: unknown }).code === 'unauthenticated',
  );
  assert.equal(calls, 2);
  assert.deepEqual(refreshes, [false, true]);
});

test('saved address retries reuse the exact client-generated id and payload', async () => {
  const request = {
    id: 'AbCdEfGhIjKlMnOpQrSt',
    encrypted: 'cipher-text',
    country: 'United States',
    countryCode: 'US',
    hint: '100…01',
    email: 'owner@example.com',
  };
  const calls: unknown[] = [];
  const response = await saveProfileAddressRequest(
    request,
    async ({ path: pathname }, payload) => {
      assert.equal(pathname, '/profile/addresses');
      calls.push(structuredClone(payload));
      if (calls.length === 1) {
        throw Object.assign(new Error('temporary failure'), { code: 'unavailable' });
      }
      return request;
    },
  );
  assert.deepEqual(response, request);
  assert.deepEqual(calls, [request, request]);
});

test('a saved address must match its client ID and ciphertext before delivery preparation', async () => {
  const address = { id: 'AbCdEfGhIjKlMnOpQrSt', encrypted: 'ciphertext', country: 'United States', hint: '100…01' };
  const saved = { ...address, countryCode: 'US' };
  const client = (response: typeof saved) => createProfileApiClient({
    createProfileAddressId: () => address.id,
    callProfileApi: async () => response,
  }).saveEncryptedAddress(address.encrypted, address.country, address.hint);
  assert.deepEqual(await client(saved), saved);
  await assert.rejects(client({ ...saved, id: 'Z'.repeat(20) }), /Invalid saved address response/);
  await assert.rejects(client({ ...saved, encrypted: 'other-address' }), /Invalid saved address response/);
  const { id: _id, ...withoutId } = address;
  assert.deepEqual(await saveProfileAddressRequest(withoutId, async () => saved), saved);
});

test('Stripe checkout uses the authenticated Cloudflare route with an exact response contract', async () => {
  const payload = await requestProfileApi(
    '/checkout/session',
    { dropId: 'card_nft_binder_devnet', quantity: 1, returnUrl: 'https://mons.shop/drop' },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/checkout/session');
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        assert.equal(
          new Headers(init?.headers).get(STRIPE_CHECKOUT_OPERATION_HEADER),
          STRIPE_CHECKOUT_OPERATION_ID,
        );
        return Response.json({
          id: 'cs_test_123',
          url: 'https://checkout.stripe.com/c/pay/test',
          livemode: false,
        });
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
    undefined,
    {
      headers: { [STRIPE_CHECKOUT_OPERATION_HEADER]: STRIPE_CHECKOUT_OPERATION_ID },
      replaySafe: true,
    },
  );
  const decode = (value: unknown) => commerceRoutes.checkout.decode(value, { dropId: 'card_nft_2' });
  assert.deepEqual(decode(payload), payload);
  assert.equal(decode({ ...payload as object, extra: true }), null);
  assert.equal(decode({ ...payload as object, livemode: 'false' }), null);
  assert.equal(commerceRoutes.checkout.timeoutMs, 35_000);

});

test('HTTP checkout responses must match a live DMX completion on the requested local origin', () => {
  const request = {
    dropId: DMX_MAINNET_STRIPE_DROP_ID,
    returnUrl: 'http://localhost:5173/drop?dmx_checkout=one&session_id=old#cards',
  };
  const session = {
    id: 'cs_live_paid', livemode: true,
    url: 'http://localhost:5173/drop?dmx_checkout=one&stripe_checkout=success&session_id=cs_live_paid#cards',
  };
  const { decode } = commerceRoutes.checkout;
  assert.deepEqual(decode(session, request), session);
  assert.equal(decode(session, { dropId: request.dropId }), null);
  for (const dropId of ['card_nft_2', DMX_STRIPE_DROP_ID]) {
    assert.equal(decode(session, { ...request, dropId }), null);
  }
  for (const host of ['example.com', 'localhost.example.com', 'user@localhost:5173']) {
    assert.equal(decode({ ...session, url: session.url.replace('localhost:5173', host) },
      { ...request, returnUrl: request.returnUrl.replace('localhost:5173', host) }), null);
  }
  for (const url of [
    session.url.replace('5173', '5174'), session.url.replace('/drop', '/other'), session.url.replace('one', 'two'),
    session.url.replace('success', 'cancel'), session.url.replace('#cards', ''), session.url.replace('cs_live_paid', 'cs_live_other'),
  ]) assert.equal(decode({ ...session, url }, request), null);
  assert.equal(decode({ ...session, livemode: false }, request), null);
  assert.equal(decode({ ...session, id: 'cs_test_paid', url: session.url.replace('live', 'test') }, request), null);
});

test('IRL claim preparation uses the authenticated Cloudflare route with an exact response contract', async () => {
  const response = {
    encodedTx: 'AQ==',
    blockhashContextSlot: 123,
    dropId: 'card_nft_2',
    certificates: [1, 2, 3],
    certificateId: OWNER,
    message: 'Sign and send to burn your box receipt and mint your dude receipts.',
  };
  const payload = await requestProfileApi(
    '/claims/irl/prepare',
    { owner: OWNER, code: '1234567890' },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/claims/irl/prepare');
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        assert.deepEqual(JSON.parse(String(init?.body)), { owner: OWNER, code: '1234567890' });
        return Response.json(response);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
  );
  assert.deepEqual(parseIrlClaimPrepareResponse(payload), response);
  assert.equal(parseIrlClaimPrepareResponse({ ...response, extra: true }), null);
  assert.equal(parseIrlClaimPrepareResponse({ ...response, blockhashContextSlot: -1 }), null);
  assert.equal(parseIrlClaimPrepareResponse({ ...response, certificates: [1, 2] }), null);
  assert.equal(parseIrlClaimPrepareResponse({ ...response, certificateId: 'invalid' }), null);
  assert.equal(parseIrlClaimPrepareResponse({ ...response, dropId: 'unknown_drop' }), null);
  assert.equal(commerceRoutes.claimPrepare.timeoutMs, 65_000);

});

test('Stripe receipt claiming uses the authenticated Cloudflare route with an exact response contract', async () => {
  const response = {
    processed: true,
    dropId: 'card_nft_2',
    deliveryId: 7,
    receiptsTransferred: 1,
    receiptTxs: [REVEAL_SIGNATURE],
    receiptKind: 'box',
  } as const;
  const payload = await requestProfileApi(
    '/receipts/stripe/claim/start',
    { code: 'ABCDEF-1234567890', recipient: OWNER },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/receipts/stripe/claim/start');
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        assert.deepEqual(JSON.parse(String(init?.body)), {
          code: 'ABCDEF-1234567890',
          recipient: OWNER,
        });
        return Response.json(response);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1_000,
    },
  );
  assert.deepEqual(parseStripeReceiptClaimResponse(payload), response);
  assert.equal(parseStripeReceiptClaimResponse({ ...response, extra: true }), null);
  assert.equal(parseStripeReceiptClaimResponse({ ...response, deliveryId: 0 }), null);
  assert.equal(parseStripeReceiptClaimResponse({ ...response, receiptTxs: ['invalid'] }), null);
  assert.equal(commerceRoutes.stripeClaim.timeoutMs, 20_000);

});

test('Admin IRL preparation uses the authenticated Cloudflare route with an exact response contract', async () => {
  const response = {
    encodedTx: 'AQ==',
    requestId: 'AbCdEfGhIjKlMnOpQrSt',
    dropId: 'card_nft_2',
    adminWallet: OWNER,
    itemCount: 1,
    targetKind: 'pack',
  } as const;
  const request = { owner: OWNER, dropId: response.dropId, itemIds: [DESTINATION] };
  const payload = await requestProfileApi(
    '/admin/irl-redeem/prepare',
    request,
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/admin/irl-redeem/prepare');
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        return Response.json(response);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
  );
  assert.deepEqual(parseAdminIrlRedeemPrepareResponse(payload), response);
  assert.deepEqual(commerceRoutes.adminPrepare.decode(payload, request), response);
  assert.equal(commerceRoutes.adminPrepare.decode(payload, { ...request, dropId: 'clear_cards_devnet_v2' }), null);
  assert.equal(commerceRoutes.adminPrepare.decode(payload, { ...request, itemIds: [DESTINATION, OWNER] }), null);
  assert.equal(parseAdminIrlRedeemPrepareResponse({ ...response, extra: true }), null);
  assert.equal(parseAdminIrlRedeemPrepareResponse({ ...response, requestId: 'invalid' }), null);
  assert.equal(parseAdminIrlRedeemPrepareResponse({ ...response, itemCount: 0 }), null);
  assert.equal(parseAdminIrlRedeemPrepareResponse({ ...response, targetKind: 'card_receipt', itemCount: 2 }), null);
  assert.equal(commerceRoutes.adminPrepare.timeoutMs, 65_000);

});

test('Admin IRL finalization uses the authenticated Cloudflare route with an exact response contract', async () => {
  const response = ADMIN_IRL_REDEEM_FINALIZE_RESPONSE;
  let responseStatus: number | undefined;
  const payload = await requestProfileApi(
    '/admin/irl-redeem/finalize',
    {
      requestId: response.requestId,
      dropId: response.dropId,
      transferSignature: REVEAL_SIGNATURE,
    },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/admin/irl-redeem/finalize');
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        return Response.json(response);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1_000,
    },
    undefined,
    { onResponseStatus: (status) => { responseStatus = status; } },
  );
  assert.equal(responseStatus, 200);
  assert.deepEqual(parseAdminIrlRedeemFinalizeResult(payload), response);
  assert.equal(parseAdminIrlRedeemFinalizeResult({ ...response, extra: true }), null);
  assert.equal(parseAdminIrlRedeemFinalizeResult({ ...response, processed: false }), null);
  assert.equal(parseAdminIrlRedeemFinalizeResult({ ...response, claimCodes: ['invalid'] }), null);
  assert.equal(commerceRoutes.adminFinalize.timeoutMs, ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS);
  assert.equal(commerceRoutes.adminFinalizeStatus.timeoutMs, ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS);

});

test('Admin IRL finalization accepts legacy success without polling', async () => {
  const calls: Array<{ pathname: string; timeoutMs: number | undefined }> = [];
  const commerce = createCommerceApiClient(async ({ path: pathname }, _data, _credential, options) => {
    options?.onCredential?.(OWNER);
    options?.onResponseStatus?.(200);
    calls.push({ pathname, timeoutMs: options?.timeoutMs });
    return ADMIN_IRL_REDEEM_FINALIZE_RESPONSE;
  });

  assert.deepEqual(
    await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
  );
  assert.deepEqual(calls, [{
    pathname: '/admin/irl-redeem/finalize',
    timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
  }]);
});

test('Admin IRL finalization requires HTTP 200 for success and 202 for pending', async () => {
  for (const testCase of [
    { status: 200, payload: adminIrlRedeemPending() },
    { status: 202, payload: ADMIN_IRL_REDEEM_FINALIZE_RESPONSE },
  ]) {
    let requests = 0;
    const call: AuthenticatedApiCall = ({ path: pathname }, data, credentialCapture, options) => requestProfileApi(
      pathname,
      data,
      {
        fetch: async () => {
          requests += 1;
          return Response.json(testCase.payload, { status: testCase.status });
        },
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
      },
      credentialCapture,
      options,
    );
    const commerce = createCommerceApiClient(call);
    await assert.rejects(
      () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
      /Invalid Admin IRL redeem finalization response/,
    );
    assert.equal(requests, 1);
  }
});

test('Admin IRL finalization polls exact pending responses with one stable operation id', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const calls: Array<{ pathname: string; data: unknown; timeoutMs: number | undefined }> = [];
  const responses = [
    { status: 202, value: adminIrlRedeemPending() },
    { status: 202, value: adminIrlRedeemPending() },
    { status: 200, value: ADMIN_IRL_REDEEM_FINALIZE_RESPONSE },
  ];
  const commerce = createCommerceApiClient(async ({ path: pathname }, data, _credential, options) => {
    options?.onCredential?.(OWNER);
    calls.push({ pathname, data, timeoutMs: options?.timeoutMs });
    const response = responses.shift() || assert.fail('Unexpected Admin IRL finalization request');
    options?.onResponseStatus?.(response.status);
    return response.value;
  }, {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });

  assert.deepEqual(
    await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
  );
  assert.deepEqual(sleeps, [
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  ]);
  assert.deepEqual(calls, [
    {
      pathname: '/admin/irl-redeem/finalize',
      data: ADMIN_IRL_REDEEM_FINALIZE_REQUEST,
      timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
    },
    {
      pathname: ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
      data: { operationId: ADMIN_IRL_REDEEM_OPERATION_ID },
      timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
    },
    {
      pathname: ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
      data: { operationId: ADMIN_IRL_REDEEM_OPERATION_ID },
      timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
    },
  ]);
});

test('Admin IRL finalization rejects parsed operation and result identity changes', async () => {
  assert.deepEqual(
    parseAdminIrlRedeemFinalizePendingResponse(adminIrlRedeemPending()),
    adminIrlRedeemPending(),
  );
  assert.equal(parseAdminIrlRedeemFinalizePendingResponse({
    ...adminIrlRedeemPending(),
    extra: true,
  }), null);
  assert.equal(parseAdminIrlRedeemFinalizePendingResponse({
    ...adminIrlRedeemPending(),
    operationId: 'airf-v1-invalid',
  }), null);
  assert.equal(parseAdminIrlRedeemFinalizePendingResponse({
    ...adminIrlRedeemPending(),
    retryAfterMs: 1,
  }), null);

  const cases: Array<Array<{ status: number; value: unknown }>> = [
    [{ status: 202, value: adminIrlRedeemPending(OTHER_ADMIN_IRL_REDEEM_OPERATION_ID) }],
    [
      { status: 202, value: adminIrlRedeemPending() },
      { status: 202, value: adminIrlRedeemPending(OTHER_ADMIN_IRL_REDEEM_OPERATION_ID) },
    ],
    [{
      status: 200,
      value: {
        ...ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
        requestId: 'DifferentRequestId',
      },
    }],
  ];
  for (const values of cases) {
    let now = 0;
    const commerce = createCommerceApiClient(async (_pathname, _data, _credential, options) => {
      options?.onCredential?.(OWNER);
      const response = values.shift() || assert.fail('Unexpected Admin IRL finalization request');
      options?.onResponseStatus?.(response.status);
      return response.value;
    }, {
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await assert.rejects(
      () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
      /Invalid Admin IRL redeem finalization response/,
    );
  }
});

test('Admin IRL finalization retries raw transport failures', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const paths: string[] = [];
  let call = 0;
  const commerce = createCommerceApiClient(async ({ path: pathname }, _data, _credential, options) => {
    options?.onCredential?.(OWNER);
    paths.push(pathname);
    call += 1;
    if (call === 1) throw new TypeError('fetch failed');
    if (call === 2) {
      options?.onResponseStatus?.(202);
      return adminIrlRedeemPending();
    }
    if (call === 3) {
      throw new ProfileApiError({
        code: 'deadline-exceeded',
        message: 'Profile API request timed out.',
        retrySameOperation: true,
      });
    }
    options?.onResponseStatus?.(200);
    return ADMIN_IRL_REDEEM_FINALIZE_RESPONSE;
  }, {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });

  assert.deepEqual(
    await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
  );
  assert.deepEqual(paths, [
    '/admin/irl-redeem/finalize',
    '/admin/irl-redeem/finalize',
    ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
    ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
  ]);
  assert.deepEqual(sleeps, [
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  ]);
});

test('Admin IRL finalization retries plain staff-auth outages on start and status', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const paths: string[] = [];
  let call = 0;
  const commerce = createCommerceApiClient(async ({ path: pathname }, _data, _credential, options) => {
    paths.push(pathname);
    call += 1;
    if (call === 1 || call === 3) {
      throw Object.assign(new Error('Staff authentication is temporarily unavailable.'), {
        code: 'unavailable',
      });
    }
    options?.onCredential?.(OWNER);
    if (call === 2) {
      options?.onResponseStatus?.(202);
      return adminIrlRedeemPending();
    }
    options?.onResponseStatus?.(200);
    return ADMIN_IRL_REDEEM_FINALIZE_RESPONSE;
  }, {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });

  assert.deepEqual(
    await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
  );
  assert.deepEqual(paths, [
    '/admin/irl-redeem/finalize',
    '/admin/irl-redeem/finalize',
    ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
    ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
  ]);
  assert.deepEqual(sleeps, [
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
    ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  ]);
});

test('Admin IRL finalization does not retry malformed or mismatched 4xx start failures', async () => {
  for (const status of [401, 403, 409]) {
    let requests = 0;
    const call: AuthenticatedApiCall = ({ path: pathname }, data, credentialCapture, options) => requestProfileApi(
      pathname,
      data,
      {
        fetch: async () => {
          requests += 1;
          return new Response('not-json', {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
      },
      credentialCapture,
      options,
    );
    const commerce = createCommerceApiClient(call, {
      sleep: async () => assert.fail('malformed 4xx responses must not retry'),
    });

    await assert.rejects(
      () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
      (error) => error instanceof ProfileApiError &&
        error.code === 'unavailable' &&
        error.status === status,
    );
    assert.equal(requests, 1);
  }

  const mismatchedDeadline = new ProfileApiError({
    code: 'deadline-exceeded',
    message: 'Invalid deadline response.',
    status: 409,
  });
  let calls = 0;
  const commerce = createCommerceApiClient(async () => {
    calls += 1;
    throw mismatchedDeadline;
  }, { sleep: async () => assert.fail('mismatched deadline responses must not retry') });
  await assert.rejects(
    () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    (error) => error === mismatchedDeadline,
  );
  assert.equal(calls, 1);
});

test('Admin IRL finalization does not retry a stalled 4xx response body', async () => {
  let requests = 0;
  const call: AuthenticatedApiCall = ({ path: pathname }, data, credentialCapture, options) => requestProfileApi(
    pathname,
    data,
    {
      fetch: async () => {
        requests += 1;
        return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 409 });
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 10,
    },
    credentialCapture,
    options,
  );
  const commerce = createCommerceApiClient(call, {
    sleep: async () => assert.fail('settled 4xx responses must not retry'),
  });

  await assert.rejects(
    () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    (error) => error instanceof ProfileApiError &&
      error.code === 'deadline-exceeded' &&
      error.retrySameOperation === false,
  );
  assert.equal(requests, 1);
});

test('Admin IRL finalization replays malformed 2xx, 5xx, and 499 responses on start and status', async () => {
  const uncertainties = [
    { status: 200, kind: 'malformed' },
    { status: 200, kind: 'schema' },
    { status: 202, kind: 'malformed' },
    { status: 202, kind: 'schema' },
    { status: 499, kind: 'malformed' },
    { status: 500, kind: 'malformed' },
    { status: 500, kind: 'unrecognized' },
    { status: 504, kind: 'malformed' },
    { status: 504, kind: 'unrecognized' },
  ] as const;
  for (const target of ['start', 'status'] as const) {
    for (const { status, kind } of uncertainties) {
      const uncertainResponse = () => kind === 'malformed'
        ? new Response('not-json', { status, headers: { 'Content-Type': 'application/json' } })
        : kind === 'schema'
          ? Response.json({}, { status })
          : Response.json({ gateway: 'failure' }, { status });
      const responses = target === 'start'
        ? [
            uncertainResponse(),
            Response.json(ADMIN_IRL_REDEEM_FINALIZE_RESPONSE),
          ]
        : [
            Response.json(adminIrlRedeemPending(), { status: 202 }),
            uncertainResponse(),
            Response.json(ADMIN_IRL_REDEEM_FINALIZE_RESPONSE),
          ];
      const paths: string[] = [];
      let requests = 0;
      let now = 0;
      const call: AuthenticatedApiCall = ({ path: pathname }, data, credentialCapture, options) => requestProfileApi(
        pathname,
        data,
        {
          fetch: async () => {
            requests += 1;
            paths.push(pathname);
            return responses.shift() || assert.fail('Unexpected malformed response retry');
          },
          getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
          origin: () => 'https://api.mons.shop',
          timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
        },
        credentialCapture,
        options,
      );
      const commerce = createCommerceApiClient(call, {
        now: () => now,
        sleep: async (ms) => { now += ms; },
      });

      assert.deepEqual(
        await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
        ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
      );
      assert.equal(requests, target === 'start' ? 2 : 3);
      assert.deepEqual(paths, target === 'start'
        ? ['/admin/irl-redeem/finalize', '/admin/irl-redeem/finalize']
        : [
            '/admin/irl-redeem/finalize',
            ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
            ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
          ]);
      assert.equal(
        now,
        ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS * (target === 'start' ? 1 : 2),
      );
    }
  }
});

test('Admin IRL finalization replays commerce maintenance with a bounded Retry-After', async () => {
  for (const target of ['start', 'status'] as const) {
    const responses = target === 'start'
      ? [
          Response.json(
            { ok: false, error: 'commerce-maintenance' },
            { status: 503, headers: { 'Retry-After': '999999' } },
          ),
          Response.json(ADMIN_IRL_REDEEM_FINALIZE_RESPONSE),
        ]
      : [
          Response.json(adminIrlRedeemPending(), { status: 202 }),
          Response.json(
            { ok: false, error: 'commerce-maintenance' },
            { status: 503, headers: { 'Retry-After': '60' } },
          ),
          Response.json(ADMIN_IRL_REDEEM_FINALIZE_RESPONSE),
        ];
    const paths: string[] = [];
    const sleeps: number[] = [];
    let now = 0;
    const call: AuthenticatedApiCall = ({ path: pathname }, data, credentialCapture, options) => requestProfileApi(
      pathname,
      data,
      {
        fetch: async () => {
          paths.push(pathname);
          return responses.shift() || assert.fail('Unexpected maintenance retry');
        },
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
      },
      credentialCapture,
      options,
    );
    const commerce = createCommerceApiClient(call, {
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    assert.deepEqual(
      await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
      ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
    );
    assert.deepEqual(paths, target === 'start'
      ? ['/admin/irl-redeem/finalize', '/admin/irl-redeem/finalize']
      : [
          '/admin/irl-redeem/finalize',
          ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
          ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
        ]);
    assert.deepEqual(sleeps, target === 'start'
      ? [60_000]
      : [ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS, 60_000]);
  }
});

test('Admin IRL finalization honors Retry-After on malformed or stalled replay-safe failures', async () => {
  for (const body of ['malformed', 'stalled'] as const) {
    const responses = [
      new Response(
        body === 'stalled' ? new ReadableStream<Uint8Array>({ start() {} }) : 'gateway failure',
        {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '45' },
        },
      ),
      Response.json(ADMIN_IRL_REDEEM_FINALIZE_RESPONSE),
    ];
    const sleeps: number[] = [];
    let now = 0;
    const call: AuthenticatedApiCall = ({ path: pathname }, data, credentialCapture, options) => requestProfileApi(
      pathname,
      data,
      {
        fetch: async () => responses.shift() || assert.fail('Unexpected replay-safe failure retry'),
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: body === 'stalled' ? 10 : ADMIN_IRL_REDEEM_FINALIZE_HTTP_TIMEOUT_MS,
      },
      credentialCapture,
      options,
    );
    const commerce = createCommerceApiClient(call, {
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    assert.deepEqual(
      await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
      ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
    );
    assert.deepEqual(sleeps, [45_000]);
  }
});

test('Admin IRL finalization routes typed recovery through start', async () => {
  for (const target of ['start', 'status'] as const) {
    let now = 0;
    let call = 0;
    const calls: Array<{ pathname: string; data: unknown; replaySafe: boolean | undefined }> = [];
    const recovery = new ProfileApiError({
      code: 'internal',
      message: 'Ensure the Workflow is running.',
      recovery: ADMIN_IRL_REDEEM_FINALIZE_RECOVERY,
      status: 500,
    });
    const commerce = createCommerceApiClient(async ({ path: pathname }, data, _credential, options) => {
      call += 1;
      calls.push({ pathname, data: structuredClone(data), replaySafe: options?.replaySafe });
      options?.onCredential?.(OWNER);
      if ((target === 'start' && call === 1) || (target === 'status' && call === 2)) throw recovery;
      if ((target === 'status' && call === 1) || (target === 'status' && call === 3)) {
        options?.onResponseStatus?.(202);
        return adminIrlRedeemPending();
      }
      options?.onResponseStatus?.(200);
      return ADMIN_IRL_REDEEM_FINALIZE_RESPONSE;
    }, {
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });

    assert.deepEqual(
      await commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
      ADMIN_IRL_REDEEM_FINALIZE_RESPONSE,
    );
    assert.deepEqual(calls.map(({ pathname }) => pathname), target === 'start'
      ? ['/admin/irl-redeem/finalize', '/admin/irl-redeem/finalize']
      : [
          '/admin/irl-redeem/finalize',
          ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
          '/admin/irl-redeem/finalize',
          ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
        ]);
    assert.deepEqual(
      calls.filter(({ pathname }) => pathname === '/admin/irl-redeem/finalize').map(({ data }) => data),
      Array(2).fill(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    );
    assert.ok(calls.every(({ replaySafe }) => replaySafe === true));
  }
});

test('Admin IRL finalization treats structured errors without recovery as terminal', async () => {
  for (const target of ['start', 'status'] as const) {
    for (const terminal of [
      new ProfileApiError({
        code: 'unavailable',
        message: 'Recognized infrastructure failure.',
        status: 502,
      }),
      new ProfileApiError({
        code: 'deadline-exceeded',
        message: 'Recognized timeout.',
        status: 504,
      }),
    ]) {
      let calls = 0;
      const commerce = createCommerceApiClient(async (_pathname, _data, _credential, options) => {
        calls += 1;
        options?.onCredential?.(OWNER);
        if (target === 'status' && calls === 1) {
          options?.onResponseStatus?.(202);
          return adminIrlRedeemPending();
        }
        throw terminal;
      }, { sleep: async () => undefined });
      await assert.rejects(
        () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
        (error) => error === terminal,
      );
      assert.equal(calls, target === 'start' ? 1 : 2);
    }
  }
});

test('Admin IRL finalization rejects an authentication subject change', async () => {
  let now = 0;
  let calls = 0;
  const commerce = createCommerceApiClient(async (_pathname, _data, _credential, options) => {
    calls += 1;
    options?.onCredential?.(calls === 1 ? OWNER : DESTINATION);
    options?.onResponseStatus?.(202);
    return adminIrlRedeemPending();
  }, {
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });

  await assert.rejects(
    () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    (error) => error instanceof ProfileApiError && error.code === 'auth-subject-changed',
  );
  assert.equal(calls, 2);
});

test('Admin IRL finalization caps calls to the remaining overall deadline', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const timeouts: Array<number | undefined> = [];
  const commerce = createCommerceApiClient(async (_pathname, _data, _credential, options) => {
    options?.onCredential?.(OWNER);
    options?.onResponseStatus?.(202);
    timeouts.push(options?.timeoutMs);
    return adminIrlRedeemPending();
  }, {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    overallTimeoutMs: 4_500,
  });

  await assert.rejects(
    () => commerce.finalizeAdminIrlRedeem(ADMIN_IRL_REDEEM_FINALIZE_REQUEST),
    (error) => error instanceof ProfileApiError &&
      error.code === 'deadline-exceeded' &&
      error.retrySameOperation,
  );
  assert.deepEqual(timeouts, [4_500, 2_500, 500]);
  assert.deepEqual(sleeps, [2_000, 2_000, 500]);
  assert.equal(now, 4_500);
  assert.equal(ADMIN_IRL_REDEEM_FINALIZE_OVERALL_TIMEOUT_MS, 550_000);
});

test('box reveal uses the authenticated Cloudflare route with an exact response contract', async () => {
  const response = { signature: REVEAL_SIGNATURE, dudeIds: [1] };
  const payload = await requestProfileApi(
    '/boxes/reveal',
    { owner: OWNER, boxAssetId: DESTINATION, dropId: 'clear_cards_devnet_v2' },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/boxes/reveal');
        assert.equal(init?.method, 'POST');
        assert.equal(init?.cache, 'no-store');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        assert.deepEqual(JSON.parse(String(init?.body)), {
          owner: OWNER,
          boxAssetId: DESTINATION,
          dropId: 'clear_cards_devnet_v2',
        });
        return Response.json(response);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
  );
  assert.deepEqual(parseRevealDudesResponse(payload, 'clear_cards_devnet_v2'), response);
  assert.equal(parseRevealDudesResponse({ ...response, extra: true }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, signature: OWNER }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, signature: ZERO_SIGNATURE }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, dudeIds: [0] }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, dudeIds: ['1'] }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, dudeIds: [true] }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, dudeIds: [1.5] }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, dudeIds: [1, 2] }, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesResponse({ ...response, dudeIds: [1, 1, 3] }, 'card_nft_2'), null);
  assert.equal(parseRevealDudesResponse(response, 'unknown_drop'), null);
  assert.equal(commerceRoutes.reveal.timeoutMs, 65_000);

});

test('box reveal unknown-submission details require an exact drop-specific contract', async () => {
  const details = {
    kind: 'reveal-submission-unknown',
    submission: {
      signature: REVEAL_SIGNATURE,
      recentBlockhash: RECENT_BLOCKHASH,
      dudeIds: [1, 2, 3],
    },
  };
  assert.deepEqual(
    parseRevealDudesSubmissionUnknownDetails(details, 'card_nft_2'),
    details,
  );

  const malformed = [
    { ...details, extra: true },
    { ...details, kind: 'other' },
    { ...details, submission: { ...details.submission, extra: true } },
    { ...details, submission: { ...details.submission, signature: OWNER } },
    { ...details, submission: { ...details.submission, signature: ZERO_SIGNATURE } },
    { ...details, submission: { ...details.submission, recentBlockhash: REVEAL_SIGNATURE } },
    { ...details, submission: { ...details.submission, recentBlockhash: ZERO_BLOCKHASH } },
    { ...details, submission: { ...details.submission, dudeIds: ['1', 2, 3] } },
    { ...details, submission: { ...details.submission, dudeIds: [true, 2, 3] } },
    { ...details, submission: { ...details.submission, dudeIds: [1.5, 2, 3] } },
    { ...details, submission: { ...details.submission, dudeIds: [1, 1, 3] } },
    { ...details, submission: { ...details.submission, dudeIds: [0, 2, 3] } },
  ];
  for (const value of malformed) {
    assert.equal(parseRevealDudesSubmissionUnknownDetails(value, 'card_nft_2'), null);
  }
  assert.equal(parseRevealDudesSubmissionUnknownDetails(details, 'clear_cards_devnet_v2'), null);
  assert.equal(parseRevealDudesSubmissionUnknownDetails(details, 'unknown_drop'), null);

  let profileError: unknown;
  try {
    await requestProfileApi(
      '/boxes/reveal',
      { owner: OWNER, boxAssetId: DESTINATION, dropId: 'card_nft_2' },
      {
        fetch: async () => Response.json({
          error: { code: 'unavailable', message: 'Reveal status is unknown.', details },
        }, { status: 503 }),
        getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
        origin: () => 'https://api.mons.shop',
        timeoutMs: 1000,
      },
    );
  } catch (error) {
    profileError = error;
  }
  assert.deepEqual(
    revealDudesSubmissionUnknownDetails(profileError, 'card_nft_2'),
    details,
  );
  assert.equal(
    revealDudesSubmissionUnknownDetails(new Error('unknown'), 'card_nft_2'),
    null,
  );
});

test('receipt transfer preparation uses the authenticated Cloudflare route with an exact response contract', async () => {
  const response = {
    encodedTx: 'AQ==',
    dropId: 'card_nft_2',
    certificateId: OWNER,
  };
  const payload = await requestProfileApi(
    '/receipts/transfer/prepare',
    { owner: OWNER, dropId: 'card_nft_2', receiptAssetId: OWNER, destination: DESTINATION },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/receipts/transfer/prepare');
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        assert.deepEqual(JSON.parse(String(init?.body)), {
          owner: OWNER,
          dropId: 'card_nft_2',
          receiptAssetId: OWNER,
          destination: DESTINATION,
        });
        return Response.json(response);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
  );
  assert.deepEqual(parseReceiptTransferPrepareResponse(payload), response);
  assert.equal(parseReceiptTransferPrepareResponse({ ...response, extra: true }), null);
  assert.equal(parseReceiptTransferPrepareResponse({ ...response, encodedTx: '' }), null);
  assert.equal(parseReceiptTransferPrepareResponse({ ...response, certificateId: 'invalid' }), null);
  assert.equal(parseReceiptTransferPrepareResponse({ ...response, dropId: 'unknown_drop' }), null);
  assert.equal(commerceRoutes.transferPrepare.timeoutMs, 65_000);

});

test('receipt transfer preparation must match the requested receipt and normalized drop', async () => {
  const request = {
    owner: OWNER, destination: DESTINATION, dropId: ' CARD_NFT_2 ', receiptAssetId: ` ${RECENT_BLOCKHASH} `,
  };
  const prepared = { encodedTx: 'AQ==', dropId: 'card_nft_2', certificateId: RECENT_BLOCKHASH };
  const client = (response: typeof prepared) => createCommerceApiClient(async () => response);
  assert.deepEqual(await client(prepared).prepareReceiptTransferTx(request), prepared);
  for (const mismatch of [{ certificateId: OWNER }, { dropId: 'clear_cards_devnet_v2' }]) {
    const response = { ...prepared, ...mismatch };
    assert.ok(parseReceiptTransferPrepareResponse(response));
    await assert.rejects(client(response).prepareReceiptTransferTx(request), /Invalid receipt transfer transaction response/);
  }
});

test('delivery preparation uses the authenticated Cloudflare route with an exact response contract', async () => {
  const response = {
    encodedTx: 'AQ==',
    blockhashContextSlot: 123,
    deliveryLamports: 200_000_000,
    deliveryId: 17,
  };
  const body = {
    owner: OWNER,
    dropId: 'card_nft_2',
    itemIds: [DESTINATION],
    addressId: 'AbCdEfGhIjKlMnOpQrSt',
  };
  const payload = await requestProfileApi('/delivery/prepare', body, {
    fetch: async (input, init) => {
      assert.equal(String(input), 'https://api.mons.shop/delivery/prepare');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
      assert.deepEqual(JSON.parse(String(init?.body)), body);
      return Response.json(response);
    },
    getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
    origin: () => 'https://api.mons.shop',
    timeoutMs: 1000,
  });
  assert.deepEqual(parseDeliveryPrepareResponse(payload), response);
  assert.equal(parseDeliveryPrepareResponse({ ...response, extra: true }), null);
  assert.equal(parseDeliveryPrepareResponse({ ...response, blockhashContextSlot: -1 }), null);
  assert.equal(parseDeliveryPrepareResponse({ ...response, encodedTx: '' }), null);
  assert.equal(parseDeliveryPrepareResponse({ ...response, deliveryLamports: -1 }), null);
  assert.equal(parseDeliveryPrepareResponse({ ...response, deliveryId: 0 }), null);
  assert.equal(commerceRoutes.deliveryPrepare.timeoutMs, 65_000);

});

test('receipt issuance and recovery use authenticated Cloudflare routes with exact contracts', async () => {
  const issueResponse = {
    processed: true,
    deliveryId: 17,
    receiptsMinted: 3,
    receiptTxs: [REVEAL_SIGNATURE],
    closeDeliveryTx: null,
  };
  const issuePayload = await requestProfileApi(
    '/delivery/receipts/issue',
    { owner: OWNER, deliveryId: 17, signature: REVEAL_SIGNATURE, dropId: 'card_nft_2' },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/delivery/receipts/issue');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        return Response.json(issueResponse);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
  );
  assert.deepEqual(parseIssueReceiptsResult(issuePayload), issueResponse);
  assert.equal(parseIssueReceiptsResult({ ...issueResponse, extra: true }), null);
  assert.equal(parseIssueReceiptsResult({ ...issueResponse, processed: false }), null);
  assert.equal(parseIssueReceiptsResult({ ...issueResponse, receiptTxs: [ZERO_SIGNATURE] }), null);
  assert.equal(parseIssueReceiptsResult({ ...issueResponse, deliveryId: 0x1_0000_0000 }), null);

  const recoveryResponse = {
    attempted: 1,
    recovered: 1,
    remainingProcessing: 0,
    walletRecovery: { remainingProcessing: 0, nextCheckAt: null },
    results: [{
      dropId: 'card_nft_2',
      deliveryId: 17,
      statusBefore: 'processing',
      outcome: 'recovered',
      verification: 'delivery_pda',
      message: 'receipts issued',
    }],
  };
  const recoveryPayload = await requestProfileApi(
    '/delivery/receipts/recover',
    { dropId: 'card_nft_2', deliveryId: 17, force: true },
    {
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://api.mons.shop/delivery/receipts/recover');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        return Response.json(recoveryResponse);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    },
  );
  assert.deepEqual(parseRecoverDeliveryOrdersResult(recoveryPayload), recoveryResponse);
  assert.equal(parseRecoverDeliveryOrdersResult({ ...recoveryResponse, extra: true }), null);
  assert.equal(parseRecoverDeliveryOrdersResult({
    ...recoveryResponse,
    remainingProcessing: 1,
  }), null);
  assert.equal(parseRecoverDeliveryOrdersResult({
    ...recoveryResponse,
    results: [{ ...recoveryResponse.results[0], outcome: 'unknown' }],
  }), null);
  assert.equal(parseRecoverDeliveryOrdersResult({
    ...recoveryResponse,
    results: [{ ...recoveryResponse.results[0], deliveryId: 0x1_0000_0000 }],
  }), null);
  assert.equal(commerceRoutes.issue.timeoutMs, 65_000);
  assert.equal(commerceRoutes.recover.timeoutMs, 65_000);

});

test('wallet lifecycle clients use the authenticated Cloudflare routes', async () => {
  function dependencies(pathname: string, body: unknown, response: unknown): ProfileApiClientDependencies {
    return {
      fetch: async (input, init) => {
        assert.equal(String(input), `https://api.mons.shop${pathname}`);
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
        assert.deepEqual(JSON.parse(String(init?.body)), body);
        return Response.json(response);
      },
      getCredential: async () => ({ authSubject: OWNER, token: 'token' }),
      origin: () => 'https://api.mons.shop',
      timeoutMs: 1000,
    };
  }
  const login = { wallet: OWNER, message: 'signed-message', signature: Array(64).fill(1) };
  const reconcile = { mergeStripeDeliveryOrders: true };
  const auth = dependencies('/auth/solana', login, { wallet: OWNER });
  const profile = dependencies('/profile/reconcile', reconcile, { mergedStripeDeliveryOrders: 1 });
  assert.deepEqual(await requestProfileApi('/auth/solana', login, auth), { wallet: OWNER });
  assert.deepEqual(await requestProfileApi('/profile/reconcile', reconcile, profile), { mergedStripeDeliveryOrders: 1 });
});

test('API write response validators accept only exact public contracts', () => {
  const shipment = {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    alreadyAdded: false,
    shipstationAddedAt: 1_755_000_000_000,
  };
  assert.deepEqual(parseAddFulfillmentOrderToShipStation(shipment), shipment);
  assert.equal(parseAddFulfillmentOrderToShipStation({ ...shipment, private: true }), null);
  assert.equal(parseAddFulfillmentOrderToShipStation({ ...shipment, alreadyAdded: 'false' }), null);

  const address = {
    id: 'AbCdEfGhIjKlMnOpQrSt',
    country: 'United States',
    countryCode: 'US',
    hint: '100…01',
    encrypted: 'cipher-text',
    email: 'owner@example.com',
  };
  assert.deepEqual(profileRoutes.addresses.decode(address, address), address);
  assert.equal(profileRoutes.addresses.decode({ ...address, private: true }, address), null);
  const malformed = { ...address, id: 'not-auto-id' };
  assert.equal(profileRoutes.addresses.decode(malformed, malformed), null);

  const status = {
    deliveryId: 7,
    fulfillmentStatus: 'Shipped',
    fulfillmentTrackingCode: 'https://tracking.example/7',
  } as const;
  assert.deepEqual(parseFulfillmentStatusUpdate(status), status);
  assert.deepEqual(parseFulfillmentStatusUpdate({
    ...status,
    buyerOrderShippedEmailState: 'queued',
  }), { ...status, buyerOrderShippedEmailState: 'queued' });
  assert.deepEqual(parseFulfillmentStatusUpdate({
    deliveryId: 7,
    fulfillmentStatus: '',
  }), { deliveryId: 7, fulfillmentStatus: '' });
  assert.equal(parseFulfillmentStatusUpdate({ ...status, fulfillmentStatus: 'Delivered' }), null);
  assert.equal(parseFulfillmentStatusUpdate({
    ...status,
    buyerOrderShippedEmailState: 'sent',
  }), null);
  assert.equal(parseFulfillmentStatusUpdate({ ...status, internal: true }), null);

  const fulfillmentAddress = {
    deliveryId: 7,
    address: {
      full: 'Ivan\n100 Main St\nIstanbul, 34000\nTurkey',
      encrypted: 'cipher-text',
      hint: 'I...ey',
      label: 'Home',
      countryCode: 'TR',
    },
  };
  assert.deepEqual(parseUpdateFulfillmentAddress(fulfillmentAddress), fulfillmentAddress);
  const expandedCipherAddress = {
    ...fulfillmentAddress,
    address: { ...fulfillmentAddress.address, encrypted: 'x'.repeat(12 * 1024) },
  };
  assert.deepEqual(parseUpdateFulfillmentAddress(expandedCipherAddress), expandedCipherAddress);
  assert.equal(parseUpdateFulfillmentAddress({
    ...expandedCipherAddress,
    address: { ...expandedCipherAddress.address, encrypted: `${expandedCipherAddress.address.encrypted}x` },
  }), null);
  assert.equal(parseUpdateFulfillmentAddress({
    ...fulfillmentAddress,
    address: { ...fulfillmentAddress.address, private: true },
  }), null);

  const shipStationLabel = {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    label: {
      labelId: 'label-1',
      shipmentId: 'shipment-1',
      status: 'completed',
      trackingNumber: 'tracking-1',
      trackable: false,
      totalCost: { currency: 'usd', amount: 12.5 },
      purchasedAt: 1_776_513_600_000,
    },
    labelDownloadUrl: 'https://labels.example/label-1.pdf',
  };
  assert.deepEqual(parseGetFulfillmentShipStationLabel(shipStationLabel), shipStationLabel);
  assert.equal(parseGetFulfillmentShipStationLabel({
    ...shipStationLabel, label: { ...shipStationLabel.label, trackable: 'false' },
  }), null);
  const retryable = {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    label: { ...shipStationLabel.label, status: 'error' },
    canRetryLabel: true,
  };
  assert.deepEqual(parseGetFulfillmentShipStationLabel(retryable), retryable);
  assert.equal(parseGetFulfillmentShipStationLabel({ ...retryable, canRetryLabel: 'true' }), null);
  assert.equal(parseGetFulfillmentShipStationLabel({ ...retryable, purchaseUnknown: true }), null);
  assert.equal(parseGetFulfillmentShipStationLabel({ ...shipStationLabel, canRetryLabel: true }), null);
  assert.deepEqual(parseGetFulfillmentShipStationLabel({
    deliveryId: 7,
    shipmentId: 'shipment-1',
    purchaseUnknown: true,
  }), {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    purchaseUnknown: true,
  });
  assert.equal(parseGetFulfillmentShipStationLabel({
    ...shipStationLabel,
    labelDownloadUrl: 'http://labels.example/label-1.pdf',
  }), null);
  assert.equal(parseGetFulfillmentShipStationLabel({
    ...shipStationLabel,
    private: true,
  }), null);
  assert.equal(parseGetFulfillmentShipStationLabel({
    ...shipStationLabel,
    label: { ...shipStationLabel.label, shipmentId: 'shipment-2' },
  }), null);

  const shipStationLabelPurchase = { ...shipStationLabel, alreadyPurchased: false };
  assert.deepEqual(
    parsePurchaseFulfillmentShipStationLabel(shipStationLabelPurchase),
    shipStationLabelPurchase,
  );
  assert.equal(parsePurchaseFulfillmentShipStationLabel({
    ...shipStationLabelPurchase,
    private: true,
  }), null);
  assert.equal(parsePurchaseFulfillmentShipStationLabel({
    ...shipStationLabelPurchase,
    label: { ...shipStationLabelPurchase.label, shipmentId: 'shipment-2' },
  }), null);
  assert.equal(parsePurchaseFulfillmentShipStationLabel({
    ...shipStationLabelPurchase,
    alreadyPurchased: 'false',
  }), null);

  const shipStationLabelVoid = {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    label: { ...shipStationLabel.label, status: 'voided' },
  };
  assert.deepEqual(
    parseVoidFulfillmentShipStationLabel(shipStationLabelVoid),
    shipStationLabelVoid,
  );
  assert.equal(parseVoidFulfillmentShipStationLabel({
    ...shipStationLabelVoid,
    label: { ...shipStationLabelVoid.label, status: 'completed' },
  }), null);
  assert.equal(parseVoidFulfillmentShipStationLabel({
    ...shipStationLabelVoid,
    label: { ...shipStationLabelVoid.label, shipmentId: 'shipment-2' },
  }), null);
  assert.equal(parseVoidFulfillmentShipStationLabel({
    ...shipStationLabelVoid,
    private: true,
  }), null);

  const shipStationRates = {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    package: { length: 10, width: 8, height: 3, weight: 8 },
    packageCount: 1,
    rates: [{
      rateId: 'rate-1',
      shipmentId: 'shipment-1',
      carrierId: 'carrier-1',
      carrierCode: 'ups',
      carrierName: 'UPS',
      serviceCode: 'ups_ground',
      serviceName: 'UPS Ground',
      shippingAmount: { currency: 'usd', amount: 10 },
      insuranceAmount: { currency: 'usd', amount: 1 },
      confirmationAmount: { currency: 'usd', amount: 0 },
      otherAmount: { currency: 'usd', amount: 0.5 },
      totalAmount: { currency: 'usd', amount: 11.5 },
      guaranteedService: false,
      warningMessages: [],
    }],
    invalidRates: [],
  };
  assert.deepEqual(parseGetFulfillmentShipStationRates(shipStationRates), shipStationRates);
  for (const [parse, response] of [
    [parseAddFulfillmentOrderToShipStation, shipment],
    [parseGetFulfillmentShipStationLabel, shipStationLabel],
    [parsePurchaseFulfillmentShipStationLabel, shipStationLabelPurchase],
    [parseGetFulfillmentShipStationRates, shipStationRates],
  ] as const) {
    for (const fulfillmentTrackingCode of [null, 'TRACK-1', 'https://tracking.example/7']) {
      const tracked = { ...response, fulfillmentTrackingCode };
      assert.deepEqual(parse(tracked), tracked);
    }
    for (const fulfillmentTrackingCode of ['', ' TRACK-1', 'TRACK-1 ', false, 1]) {
      assert.equal(parse({ ...response, fulfillmentTrackingCode }), null);
    }
  }
  const retryableRates = { ...shipStationRates, ...retryable };
  assert.deepEqual(parseGetFulfillmentShipStationRates(retryableRates), retryableRates);
  assert.equal(parseGetFulfillmentShipStationRates({ ...retryableRates, canRetryLabel: 'true' }), null);
  assert.equal(parseGetFulfillmentShipStationRates({ ...retryableRates, purchaseUnknown: true }), null);
  assert.equal(parseGetFulfillmentShipStationRates({ ...retryableRates, label: shipStationLabel.label }), null);
  assert.equal(parseGetFulfillmentShipStationRates({ ...shipStationRates, canRetryLabel: true }), null);
  const providerPackage = { ...shipStationRates.package, weight: 1616 };
  assert.deepEqual(parseGetFulfillmentShipStationRates({
    ...shipStationRates,
    package: providerPackage,
  }), { ...shipStationRates, package: providerPackage });
  assert.equal(parseGetFulfillmentShipStationRates({
    ...shipStationRates,
    rates: [{ ...shipStationRates.rates[0], shipmentId: 'shipment-2' }],
  }), null);
  assert.equal(parseGetFulfillmentShipStationRates({
    ...shipStationRates,
    package: { ...shipStationRates.package, private: true },
  }), null);
  for (const field of ['length', 'width', 'height', 'weight'] as const) {
    for (const malformedValue of [
      '10',
      true,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -1,
    ]) {
      assert.equal(parseGetFulfillmentShipStationRates({
        ...shipStationRates,
        package: { ...shipStationRates.package, [field]: malformedValue },
      }), null, `package ${field} must reject ${String(malformedValue)}`);
    }
  }
  assert.equal(parseGetFulfillmentShipStationRates({
    ...shipStationRates,
    rates: [{
      ...shipStationRates.rates[0],
      insuranceAmount: { currency: 'eur', amount: 1 },
    }],
  }), null);
  assert.equal(parseGetFulfillmentShipStationRates({
    ...shipStationRates,
    private: true,
  }), null);
});

test('ShipStation address correction details and request serialization use strict public contracts', () => {
  const details = {
    kind: 'shipstation-address-correction',
    fields: ['name', 'state_province', 'country_code'],
  };
  assert.deepEqual(parseFulfillmentShipStationAddressCorrectionDetails(details), details);
  for (const malformed of [
    { ...details, private: '100 Main St' },
    { ...details, kind: 'address-correction' },
    { ...details, fields: [] },
    { ...details, fields: ['state_province', 'name'] },
    { ...details, fields: ['name', 'name'] },
    { ...details, fields: ['company_name'] },
    { ...details, fields: 'state_province' },
  ]) {
    assert.equal(parseFulfillmentShipStationAddressCorrectionDetails(malformed), null);
  }

  const parcel = { length: 10, width: 8, height: 3, weight: 8 };
  const addressPatch = { address_line2: '', state_province: 'PA', country_code: 'US' };
  assert.deepEqual(addFulfillmentOrderToShipStationRequestPayload(
    7,
    'card_nft_2',
    parcel,
    addressPatch,
  ), {
    deliveryId: 7,
    dropId: 'card_nft_2',
    package: parcel,
    addressPatch,
  });
  assert.deepEqual(addFulfillmentOrderToShipStationRequestPayload(7, 'card_nft_2'), {
    deliveryId: 7,
    dropId: 'card_nft_2',
  });
});

test('profile state validator rejects mismatches, malformed summaries, and extra data', () => {
  const parseProfileState = (value: unknown) => profileRoutes.state.decode(value, {});
  const valid = {
    responseMode: 'profile-state',
    sessionWallet: OWNER,
    profile: { status: 'ready', value: { wallet: OWNER } },
    shipments: { status: 'ready', value: [] },
    nextCursor: null,
  };
  assert.deepEqual(parseProfileState(valid), valid);
  assert.deepEqual(parseProfileState({
    responseMode: 'profile-state',
    sessionWallet: null,
    profile: null,
    shipments: null,
    nextCursor: null,
  }), {
    responseMode: 'profile-state',
    sessionWallet: null,
    profile: null,
    shipments: null,
    nextCursor: null,
  });
  assert.equal(parseProfileState({
    ...valid,
    profile: { status: 'ready', value: { wallet: 'So11111111111111111111111111111111111111112' } },
  }), null);
  assert.equal(parseProfileState({
    ...valid,
    shipments: { status: 'ready', value: [{ dropId: 'drop', deliveryId: 0, status: 'processing', items: [] }] },
  }), null);
  assert.equal(parseProfileState({
    ...valid,
    shipments: {
      status: 'ready',
      value: [{ dropId: 'drop', deliveryId: 1, status: 'processing', items: [], claimCode: 'secret' }],
    },
  }), null);
  assert.equal(parseProfileState({
    ...valid,
    profile: { status: 'ready', value: { wallet: OWNER, email: ' owner@example.com ' } },
  }), null);
  assert.equal(parseProfileState({ ...valid, private: true }), null);
  assert.equal(parseProfileState({
    responseMode: 'profile-state',
    sessionWallet: null,
    profile: { status: 'ready', value: { wallet: OWNER } },
    shipments: null,
    nextCursor: null,
  }), null);
});
