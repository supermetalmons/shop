import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { ADMIN_IRL_REDEEM_PREPARE_PATH, handleAdminIrlRedeemPrepare } from '../../cloud/workers/api/src/adminIrlRedeemPrepare.ts';
import {
  DELIVERY_RECEIPTS_ISSUE_PATH, DELIVERY_RECEIPTS_RECOVER_PATH, handleDeliveryReceiptRequest,
} from '../../cloud/workers/api/src/deliveryReceipts.ts';
import { API_DROPS } from '../../cloud/workers/api/src/dropConfig.ts';
import { createCommerceD1Harness, d1Database } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { createOpsTestDatabase } from '../../cloud/workers/api/test/opsTestDatabase.ts';
import { ADMIN, OTHER, OWNER } from '../../cloud/workers/api/test/readTestFixtures.ts';
import { createCommerceApiClient } from '../../src/api/commerce.ts';
import { workerApiCall } from '../helpers/workerApiCall.ts';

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
  await assert.rejects(client.issueReceipts(ADMIN, 8, signature, dropId), /Invalid receipt issuance response/);
  const targeted = await client.recoverMyDeliveryOrders({ deliveryId: 7, dropId });
  assert.equal(targeted.results[0]?.outcome, 'not_found');
  assert.equal(targeted.nextCursor, undefined);
  const page = await client.recoverMyDeliveryOrders({ dropId });
  assert.deepEqual(page.results, []);
  assert.equal(page.nextCursor, null);
});
