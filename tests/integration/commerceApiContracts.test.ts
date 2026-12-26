import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { ADMIN_IRL_REDEEM_PREPARE_PATH, handleAdminIrlRedeemPrepare } from '../../cloud/workers/api/src/adminIrlRedeemPrepare.ts';
import {
  DELIVERY_RECEIPTS_ISSUE_PATH, DELIVERY_RECEIPTS_RECOVER_PATH, handleDeliveryReceiptRequest,
} from '../../cloud/workers/api/src/deliveryReceipts.ts';
import { API_DROPS } from '../../cloud/workers/api/src/dropConfig.ts';
import {
  handleStripeReceiptClaimWorkflowStart, handleStripeReceiptClaimWorkflowStatus,
} from '../../cloud/workers/api/src/stripeReceiptClaimWorkflowRoutes.ts';
import { createCommerceD1Harness, d1Database } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { createOpsTestDatabase } from '../../cloud/workers/api/test/opsTestDatabase.ts';
import { ADMIN, OTHER, OWNER } from '../../cloud/workers/api/test/readTestFixtures.ts';
import { RECEIPT_RESULT, receiptWorkflowSnapshot } from '../../cloud/workers/api/test/stripeReceiptClaimWorkflowFixtures.ts';
import { STRIPE_RECEIPT_CLAIM_START_PATH, STRIPE_RECEIPT_CLAIM_STATUS_PATH } from '../../shared/stripeReceiptClaimWorkflow.ts';
import { createCommerceApiClient } from '../../src/api/commerce.ts';
import { ProfileApiError } from '../../src/api/transport.ts';
import { workerApiCall } from '../helpers/workerApiCall.ts';

test('the receipt client stops on an invalid completed claim, immediately or after polling', async t => {
  t.mock.method(console, 'error', () => undefined);
  const env = { COMMERCE_DB: {} } as Env;
  const verifyIdentity = async () => ({ kind: 'anonymous' as const, authSubject: 'anon' });
  const result = { ...RECEIPT_RESULT, receiptTxs: ['invalid-saved-signature'] };
  for (const pending of [false, true]) {
    const snapshot = receiptWorkflowSnapshot();
    const paths: string[] = [];
    const call = workerApiCall({ authSubject: 'anon' }, async (path, request) => {
      paths.push(path);
      if (path === STRIPE_RECEIPT_CLAIM_START_PATH) {
        return handleStripeReceiptClaimWorkflowStart(request, env, {}, {
          verifyIdentity,
          reserve: async () => pending ? { status: 'pending', snapshot } : { status: 'complete', result },
          ensure: async () => snapshot,
        });
      }
      assert.equal(path, STRIPE_RECEIPT_CLAIM_STATUS_PATH);
      snapshot.operation.phase = 'complete';
      snapshot.operation.result = result;
      return handleStripeReceiptClaimWorkflowStatus(request, env, {}, { verifyIdentity, load: async () => snapshot });
    });
    let now = 0;
    const client = createCommerceApiClient(call, {}, { now: () => now, sleep: async ms => { now += ms; }, overallTimeoutMs: 5_000 });
    await assert.rejects(client.claimStripeReceipt({ code: snapshot.code, recipient: snapshot.operation.recipient }), error =>
      error instanceof ProfileApiError && error.status === 409 && error.code === 'failed-precondition' && !error.retrySameOperation);
    assert.deepEqual(paths, pending ? [STRIPE_RECEIPT_CLAIM_START_PATH, STRIPE_RECEIPT_CLAIM_STATUS_PATH] : [STRIPE_RECEIPT_CLAIM_START_PATH]);
  }
});

test('admin redemption client decodes a Worker-prepared pack transfer for the selected drop', async t => {
  const commerce = createCommerceD1Harness();
  t.after(() => commerce.database.close());
  const drop = API_DROPS.card_nft_2;
  const env = { COMMERCE_DB: commerce.db, HELIUS_API_KEY: 'fixture' };
  const call = workerApiCall({ authSubject: ADMIN, token: 'test-token' }, async (path, request) => {
    assert.equal(path, ADMIN_IRL_REDEEM_PREPARE_PATH);
    return handleAdminIrlRedeemPrepare(request, env, {}, {
      verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: ADMIN }),
      loadOnchainState: async () => ({ admin: new PublicKey(OWNER), coreCollection: new PublicKey(drop.collectionMint) }),
      fetchAsset: async () => ({
        id: OTHER,
        grouping: [{ group_key: 'collection', group_value: drop.collectionMint }],
        content: {
          json_uri: `${drop.metadataBase}/b7.json`,
          metadata: { attributes: [{ trait_type: 'type', value: 'box' }, { trait_type: 'box_id', value: '7' }] },
        },
        ownership: { owner: ADMIN },
      }),
      loadPendingOpenAccounts: async () => [false],
      loadLatestBlockhash: async () => PublicKey.default.toBase58(),
      providerFetch: async () => assert.fail('Unexpected provider call'),
    });
  });
  const result = await createCommerceApiClient(call).prepareAdminIrlRedeemTx({
    dropId: drop.dropId, owner: ADMIN, itemIds: [OTHER],
  });
  assert.equal(result.itemCount, 1);
  assert.equal(result.targetKind, 'pack');
  assert.equal(result.dropId, drop.dropId);
  assert.equal(result.adminWallet, OWNER);
  const transaction = VersionedTransaction.deserialize(Buffer.from(result.encodedTx, 'base64'));
  assert.equal(transaction.message.staticAccountKeys[0].toBase58(), ADMIN);
});

test('receipt clients match Worker issuance to the delivery and distinguish targeted recovery from a page', async t => {
  const commerce = createCommerceD1Harness();
  const ops = createOpsTestDatabase();
  t.after(() => { commerce.database.close(); ops.close(); });
  const env = {
    COMMERCE_DB: commerce.db, OPS_DB: d1Database(ops), HELIUS_API_KEY: 'fixture', COSIGNER_SECRET: 'fixture',
    NOTIFICATION_EMAIL_QUEUE: { sendBatch: async () => assert.fail('Unexpected notification') },
  };
  const signature = bs58.encode(new Uint8Array(64).fill(5));
  const result = { processed: true as const, deliveryId: 7, receiptsMinted: 1, receiptTxs: [signature], closeDeliveryTx: null };
  const call = workerApiCall({ authSubject: ADMIN, token: 'test-token' }, async (path, request) => {
    assert.ok(path === DELIVERY_RECEIPTS_ISSUE_PATH || path === DELIVERY_RECEIPTS_RECOVER_PATH);
    return handleDeliveryReceiptRequest(request, env, path, () => {}, {}, {
      verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: ADMIN }),
      providerFetch: async () => assert.fail('Unexpected provider call'),
      issue: async () => result,
    });
  });
  const client = createCommerceApiClient(call);
  const dropId = 'card_nft_2';
  assert.deepEqual(await client.issueReceipts(ADMIN, 7, signature, dropId), result);
  await assert.rejects(client.issueReceipts(ADMIN, 8, signature, dropId), error =>
    error instanceof ProfileApiError && error.status === 500 && error.code === 'internal' &&
    error.message === 'Delivery receipt request failed.');
  const staleWorker = createCommerceApiClient(async () => result);
  await assert.rejects(staleWorker.issueReceipts(ADMIN, 8, signature, dropId), /Invalid receipt issuance response/);
  const targeted = await client.recoverMyDeliveryOrders({ deliveryId: 7, dropId });
  assert.equal(targeted.results[0]?.outcome, 'not_found');
  assert.equal(targeted.nextCursor, undefined);
  const page = await client.recoverMyDeliveryOrders({ dropId });
  assert.deepEqual(page.results, []);
  assert.equal(page.nextCursor, null);
});
