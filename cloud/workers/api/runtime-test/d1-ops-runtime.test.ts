import { readApiHarnessConfig } from '../../../../scripts/shared/workerConfig.ts';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { createCommerceD1 } from '../test/commerceD1Harness.ts';
import { createTestHarness } from 'wrangler';
import { DUE_OPS_EXPIRY_SQL, OPS_EXPIRY_CLEANUP_STATEMENTS } from '../../../../shared/opsExpiryCleanupSql.ts';
import { dueOpsExpiryTables } from '../src/opsExpiryCleanup.ts';
import { passkeyNetwork } from '../../../../shared/passkeySafe.ts';
import { DUE_PASSKEY_TRANSFERS_SQL } from '../src/passkeyTransferQueries.ts';
import {
  cleanupExpiredReceiptTransferRateLimitBuckets,
  consumeReceiptTransferRateLimit,
  RECEIPT_TRANSFER_CALLER_RATE_LIMIT,
  RECEIPT_TRANSFER_RATE_LIMIT_WINDOW_MS,
  receiptTransferAssetRateLimitBucket,
  receiptTransferCallerRateLimitBucket,
} from '../src/receiptTransferRateLimit.ts';
import {
  loadD1Profile,
  loadD1ProfileAddress,
  saveD1ProfileAddress,
} from '../src/profileD1.ts';
import { loadEthereumProfileAddress, saveEthereumProfileAddress } from '../src/ethereumProfileStore.ts';
import { ProfileAddressConflictError } from '../src/profilePersistence.ts';
import { loadProfileEmail } from '../src/profileReadSupport.ts';
import { deliveryPrepareTestHooks } from '../src/deliveryPrepare.ts';
import {
  AuthWalletBindingD1BusyError,
  AuthWalletBindingD1SupersededError,
  acquireAuthWalletBindingReconcileLease,
  establishD1AuthWalletBinding,
  loadD1AuthWalletBinding,
  releaseAuthWalletBindingReconcileLease,
  resolveD1AuthWalletBinding,
} from '../src/authWalletBindingD1.ts';
import {
  loadD1RevealSubmission,
  loadRevealSubmissionStorageControl,
  reserveD1RevealSubmission,
  RevealSubmissionStoragePausedError,
  setD1RevealSubmissionStatus,
  type RevealSubmissionRecord,
} from '../src/revealSubmissionD1.ts';
import { activateDmxPaidAllocation, readDmxPaidClaimActivation } from '../src/dmxPaidClaimActivation.ts';
import { DMX_MAINNET_CLAIM_FENCE, mainnetSaleRevokedAtMs } from '../../../../shared/ethereum/dmxMainnetClaimFence.ts';
import { cleanupExpiredAnonymousAuthSessions } from '../src/anonymousAuth.ts';

const PROFILE_WALLET = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
const RACE_WALLET = '11111111111111111111111111111111';
const REVEAL_DROP_ID = 'runtime_drop';
const REVEAL_BOX_ASSET_ID = 'So11111111111111111111111111111111111111112';
const REVEAL_OWNER = PROFILE_WALLET;
const REVEAL_SIGNATURE = '2'.repeat(88);
const REVEAL_BLOCKHASH = '3'.repeat(44);

async function assertEthereumProfilePersistence(db: D1Database): Promise<void> {
  const wallet = `0x${'11'.repeat(20)}`;
  const address = {
    wallet, id: 'ABCDEFGHIJKLMNOPQRST', encrypted: 'ethereum-ciphertext', country: 'United States',
    countryCode: 'US', hint: 'US', email: 'ethereum@example.com', createdAtMs: 1_000, updatedAtMs: 1_000,
  };
  const saved = await saveEthereumProfileAddress(db, 11155111, address);
  assert.equal(await loadEthereumProfileAddress(db, 1, wallet, address.id), null);
  const mainnet = await saveEthereumProfileAddress(db, 1, { ...address, encrypted: 'mainnet-ciphertext', email: 'mainnet@example.com' });
  assert.deepEqual(await loadEthereumProfileAddress(db, 1, wallet, address.id), mainnet);
  const local = await saveEthereumProfileAddress(db, 31337, { ...address, encrypted: 'local-ciphertext', email: 'local@example.com' });
  assert.deepEqual(await loadEthereumProfileAddress(db, 31337, wallet, address.id), local);
  assert.deepEqual(await saveEthereumProfileAddress(db, 11155111, { ...address, createdAtMs: 2_000, updatedAtMs: 2_000 }), saved);
  await assert.rejects(saveEthereumProfileAddress(db, 11155111, {
    ...address, hint: 'changed', email: 'conflict@example.com', createdAtMs: 3_000, updatedAtMs: 3_000,
  }), ProfileAddressConflictError);
  assert.deepEqual(await loadEthereumProfileAddress(db, 11155111, wallet, address.id), saved);
  await saveEthereumProfileAddress(db, 11155111, { ...address, id: 'B'.repeat(20), email: 'older@example.com',
    createdAtMs: 500, updatedAtMs: 500 });
  assert.deepEqual(await db.prepare('SELECT email, created_at_ms, updated_at_ms FROM ethereum_profiles WHERE wallet = ?')
    .bind(wallet).first(), { email: address.email, created_at_ms: 500, updated_at_ms: 2_000 });
  const competing = await Promise.allSettled([
    saveEthereumProfileAddress(db, 11155111, { ...address, id: 'C'.repeat(20), hint: 'first', email: 'first@example.com', updatedAtMs: 4_000 }),
    saveEthereumProfileAddress(db, 11155111, { ...address, id: 'C'.repeat(20), hint: 'second', email: 'second@example.com', updatedAtMs: 4_000 }),
  ]);
  assert.equal(competing.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(competing.filter((result) => result.status === 'rejected' && result.reason instanceof ProfileAddressConflictError).length, 1);
  const winner = await loadEthereumProfileAddress(db, 11155111, wallet, 'C'.repeat(20));
  assert.equal((await db.prepare('SELECT email FROM ethereum_profiles WHERE wallet = ?').bind(wallet)
    .first<{ email: string }>())?.email, winner?.email);
  assert.deepEqual(await loadEthereumProfileAddress(db, 1, wallet, address.id), mainnet);
  assert.equal((await db.prepare('SELECT email FROM ethereum_network_profiles WHERE chain_id = 1 AND wallet = ?').bind(wallet)
    .first<{ email: string }>())?.email, mainnet.email);
  assert.deepEqual(await loadEthereumProfileAddress(db, 31337, wallet, address.id), local);
  const legacyAddress = { ...saved, id: 'D'.repeat(20), email: 'legacy-worker@example.com' };
  await db.batch([
    db.prepare(`INSERT INTO ethereum_profiles (wallet, email, created_at_ms, updated_at_ms)
      VALUES (?, ?, 5000, 5000) ON CONFLICT (wallet) DO UPDATE SET
      email = excluded.email, updated_at_ms = excluded.updated_at_ms`).bind(wallet, legacyAddress.email),
    db.prepare(`INSERT INTO ethereum_profile_addresses (wallet, address_id, address_json, created_at_ms)
      VALUES (?, ?, ?, 5000)`).bind(wallet, legacyAddress.id, JSON.stringify(legacyAddress)),
  ]);
  assert.deepEqual(await loadEthereumProfileAddress(db, 11155111, wallet, legacyAddress.id), legacyAddress);
  assert.equal(await loadEthereumProfileAddress(db, 1, wallet, legacyAddress.id), null);
  assert.equal(await loadEthereumProfileAddress(db, 31337, wallet, legacyAddress.id), null);
  assert.equal((await db.prepare('SELECT address_json FROM ethereum_profile_addresses WHERE wallet = ? AND address_id = ?')
    .bind(wallet, address.id).first<{ address_json: string }>())?.address_json, JSON.stringify(saved));
}

async function assertDmxSepoliaRetirementPersistence(db: D1Database): Promise<void> {
  const retired = '0x' + 'ab'.repeat(20);
  const replacement = '0x' + 'cd'.repeat(20);
  const batch = '11111111-1111-4111-8111-111111111111';
  const originalHash = 'a'.repeat(64);
  await db.batch([
    ...[retired, replacement].map(contract => db.prepare('INSERT INTO tarot_claim_codes VALUES (11155111, ?, 1, ?, 1000, NULL)')
      .bind(contract, originalHash)),
    db.prepare(`INSERT INTO dmx_mainnet_claim_batches VALUES (?, 1, 'dmx-mainnet-v1', 'staged', NULL,
      777, ?, 1000, 2000, NULL)`).bind(batch, originalHash),
    db.prepare('INSERT INTO dmx_mainnet_claim_codes VALUES (?, 1, ?, 1000, NULL)').bind(batch, originalHash),
    db.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?, 1, ?, 1, ?, 1000, NULL)').bind(batch, retired, originalHash),
    db.prepare('INSERT INTO dmx_retired_sepolia_deployments VALUES (11155111, ?, ?, 2000)').bind(retired, replacement),
  ]);
  await assert.rejects(db.batch([
    db.prepare('UPDATE tarot_claim_codes SET code_hash=? WHERE contract_address=?').bind('b'.repeat(64), replacement),
    db.prepare('INSERT INTO tarot_claim_codes VALUES (11155111, ?, 2, ?, 1000, NULL)').bind(retired, 'c'.repeat(64)),
  ]), /Retired DMX Sepolia credentials/);
  assert.equal(await db.prepare('SELECT code_hash FROM tarot_claim_codes WHERE contract_address=?')
    .bind(replacement).first('code_hash'), originalHash);
  await assert.rejects(db.prepare('UPDATE tarot_claim_codes SET contract_address=?,token_id=2 WHERE contract_address=?')
    .bind(retired, replacement).run(), /Retired DMX Sepolia credentials/);
  await assert.rejects(db.prepare('UPDATE tarot_claim_codes SET contract_address=?,token_id=2 WHERE contract_address=?')
    .bind(replacement, retired).run(), /Retired DMX Sepolia credentials/);
  await assert.rejects(db.prepare('UPDATE dmx_retired_sepolia_deployments SET retired_at_ms=3000').run(), /retirement is immutable/);
  await assert.rejects(db.prepare('DELETE FROM dmx_retired_sepolia_deployments').run(), /retirement is immutable/);
  await assert.rejects(db.prepare('INSERT OR REPLACE INTO dmx_retired_sepolia_deployments VALUES (11155111, ?, ?, 3000)')
    .bind(retired, replacement).run(), /retirement is immutable/);
  await db.prepare('DELETE FROM tarot_claim_codes WHERE chain_id=11155111 AND contract_address=?').bind(retired).run();
  assert.equal(await db.prepare('SELECT COUNT(*) AS count FROM tarot_claim_codes WHERE contract_address=?').bind(retired).first('count'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS count FROM tarot_claim_codes WHERE contract_address=?').bind(replacement).first('count'), 1);
  assert.equal(await db.prepare('SELECT status FROM dmx_mainnet_claim_batches WHERE batch_id=?').bind(batch).first('status'), 'staged');
  for (const table of ['dmx_mainnet_claim_codes', 'dmx_mainnet_bound_claim_codes']) {
    assert.equal(await db.prepare(`SELECT code_hash FROM ${table} WHERE batch_id=? AND token_id=1`).bind(batch).first('code_hash'), originalHash);
  }
}

async function assertDmxMainnetActivationPersistence(db: D1Database): Promise<void> {
  const batch = '11111111-1111-4111-8111-111111111111';
  const collection = DMX_MAINNET_CLAIM_FENCE.collection;
  const ids = [41, 351];
  await db.batch([
    db.prepare("UPDATE dmx_mainnet_claim_batches SET status='bound',contract_address=?,bound_at_ms=2000 WHERE batch_id=?")
      .bind(collection, batch),
    ...ids.map(id => db.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?,1,?,?,?,?,?)')
      .bind(batch, collection, id, id.toString(16).padStart(64, '0'), 1000, mainnetSaleRevokedAtMs(id))),
  ]);
  const before = await db.prepare('SELECT * FROM dmx_mainnet_bound_claim_codes ORDER BY token_id').all();
  const proof = {chainId: 1 as const, collectionAddress: collection, controllerAddress: `0x${'22'.repeat(20)}`,
    orderId: `0x${'33'.repeat(32)}`, stripeSessionId: 'cs_live_runtime', quantity: 2, cardIds: ids,
    transactionHash: `0x${'44'.repeat(32)}`, blockNumber: 100, blockHash: `0x${'55'.repeat(32)}`, finalized: true as const};
  await activateDmxPaidAllocation(db, proof, 2_000_000_000_000);
  assert.deepEqual((await db.prepare('SELECT * FROM dmx_mainnet_bound_claim_codes ORDER BY token_id').all()).results,
    before.results.map(row => ids.includes(Number(row.token_id)) ? {...row, revoked_at_ms: null} : row));
  assert.deepEqual(await readDmxPaidClaimActivation(db, {chainId: 1, collectionAddress: collection, tokenId: 351}),
    {controllerAddress: proof.controllerAddress, orderId: proof.orderId});
  await assert.rejects(db.prepare('UPDATE dmx_mainnet_paid_claim_activations SET batch_id=? WHERE token_id=351')
    .bind('99999999-9999-4999-8999-999999999999').run(), /FOREIGN KEY/);
  await db.prepare('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=? WHERE token_id=351').bind(2_000_000_000_001).run();
  assert.equal((await activateDmxPaidAllocation(db, proof, 2_000_000_000_002)).alreadyActivated, 2);
  assert.equal(await readDmxPaidClaimActivation(db, {chainId: 1, collectionAddress: collection, tokenId: 351}), null);
  assert.equal(await db.prepare('SELECT count(*) count FROM dmx_paid_claim_allocations').first('count'), 0);
}

function normalizeRuntimeRevealSubmission(
  raw: Record<string, unknown>,
): RevealSubmissionRecord {
  const dudeIds = Array.isArray(raw.dudeIds) ? raw.dudeIds.map(Number) : [];
  if (
    raw.version !== 1 ||
    raw.owner !== REVEAL_OWNER ||
    typeof raw.signature !== 'string' ||
    typeof raw.recentBlockhash !== 'string' ||
    !Number.isSafeInteger(raw.blockhashContextSlot) ||
    dudeIds.length !== 1 ||
    !Number.isSafeInteger(dudeIds[0]) ||
    typeof raw.reservationId !== 'string' ||
    (raw.status !== 'pending' && raw.status !== 'confirmed' && raw.status !== 'failed')
  ) throw new Error('Invalid runtime reveal submission');
  return {
    owner: raw.owner,
    signature: raw.signature,
    recentBlockhash: raw.recentBlockhash,
    blockhashContextSlot: Number(raw.blockhashContextSlot),
    dudeIds,
    reservationId: raw.reservationId,
    status: raw.status,
  };
}

async function assertAtomicWalletSessionPersistence(db: D1Database): Promise<void> {
  const wallet = 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz';
  const otherWallet = 'So11111111111111111111111111111111111111112';
  await db.prepare(`CREATE TRIGGER reject_session_profile_creation BEFORE INSERT ON profiles
    BEGIN SELECT RAISE(ABORT, 'profile creation failed'); END`).run();
  try {
    for (const operation of ['create', 'renew', 'rebind'] as const) {
      const authSubject = `atomic-failure-${operation}`;
      if (operation !== 'create') {
        await db.prepare(`INSERT INTO auth_wallet_bindings (auth_subject, wallet, updated_at_ms, revision)
          VALUES (?, ?, 1000, 1)`).bind(authSubject, operation === 'renew' ? wallet : otherWallet).run();
      }
      const baseline = await loadD1AuthWalletBinding(db, authSubject);
      await assert.rejects(establishD1AuthWalletBinding({
        baseline, db, authSubject, nowMs: 2000, wallet,
      }), /profile creation failed/);
      assert.deepEqual(await loadD1AuthWalletBinding(db, authSubject), baseline);
      assert.equal(await loadD1Profile(db, wallet), null);
    }
  } finally {
    await db.prepare('DROP TRIGGER reject_session_profile_creation').run();
  }
  for (const operation of ['create', 'renew', 'rebind'] as const) {
    const authSubject = `atomic-no-op-${operation}`;
    if (operation !== 'create') {
      await db.prepare(`INSERT INTO auth_wallet_bindings (auth_subject, wallet, updated_at_ms, revision)
        VALUES (?, ?, 1000, 1)`).bind(authSubject, operation === 'renew' ? wallet : otherWallet).run();
    }
    const baseline = await loadD1AuthWalletBinding(db, authSubject);
    let batches = 0;
    const racingDb = {
      prepare: db.prepare.bind(db),
      async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        batches += 1;
        assert.equal(batches, 1);
        if (operation === 'create') {
          await db.prepare(`INSERT INTO auth_wallet_bindings (auth_subject, wallet, updated_at_ms, revision)
            VALUES (?, ?, 1000, 1)`).bind(authSubject, otherWallet).run();
        } else {
          await db.prepare('UPDATE auth_wallet_bindings SET wallet = ?, revision = revision + 1 WHERE auth_subject = ?')
            .bind(otherWallet, authSubject).run();
        }
        const results = await db.batch<T>(statements);
        assert.deepEqual(results[0].results, []);
        assert.equal(await loadD1Profile(db, wallet), null);
        return results;
      },
    } as D1Database;
    await assert.rejects(establishD1AuthWalletBinding({
      baseline, db: racingDb, authSubject, nowMs: 2000, wallet,
    }), AuthWalletBindingD1SupersededError);
    assert.equal(batches, 1);
  }
  const created = await establishD1AuthWalletBinding({
    baseline: null, db, authSubject: 'atomic-success', nowMs: 3000, wallet,
  });
  assert.equal(created.revision, 1);
  assert.deepEqual(await loadD1Profile(db, wallet), { wallet, createdAtMs: 3000, updatedAtMs: 3000 });
  await db.prepare('UPDATE profiles SET email = ?, updated_at_ms = ? WHERE wallet = ?')
    .bind('atomic@example.com', 3500, wallet).run();
  const renewed = await establishD1AuthWalletBinding({
    baseline: created, db, authSubject: 'atomic-success', nowMs: 4000, wallet,
  });
  assert.equal(renewed.revision, 2);
  assert.deepEqual(await loadD1Profile(db, wallet), {
    wallet, email: 'atomic@example.com', createdAtMs: 3000, updatedAtMs: 3500,
  });
}

test('ops D1 migrations preserve historical controls and receipt-transfer limits', async () => {
  const productionConfig = await readApiHarnessConfig();
  const runtimeConfig = {
    ...productionConfig,
    main: resolve('cloud/workers/api/src/index.ts'),
    routes: undefined,
  };
  delete runtimeConfig.secrets;
  delete runtimeConfig.services;
  const server = createTestHarness({
    root: resolve('.'),
    workers: [{ config: runtimeConfig }],
  });
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('OPS_DB');
    const env = await worker.getEnv();
    const migrations = await env.OPS_DB.prepare(
      'SELECT name FROM d1_migrations ORDER BY name',
    ).all<{ name: string }>();
    assert.deepEqual(migrations.results.map((row) => row.name), [
      '0001_current_schema.sql',
      '0002_reveal_submission_write_fence.sql',
      '0003_remove_ready_notification_pause.sql',
      '0004_repair_ready_notification_cursor.sql',
      '0005_remove_redundant_anonymous_auth_subject_index.sql',
      '0006_cover_expiry_cleanup_indexes.sql',
      '0007_mi_note_auth.sql',
      '0008_ethereum_profiles.sql',
      '0009_ethereum_reveal_deployments.sql',
      '0010_ethereum_profile_address_guards.sql',
      '0011_ethereum_reveal_retirement.sql',
      '0012_ethereum_reveal_catalog_updates.sql',
      '0013_mixed_allocation_revisions.sql',
      '0014_tarot_claim_codes.sql',
      '0015_dmx_mainnet_claim_staging.sql',
      '0016_dmx_mainnet_bound_claim_codes.sql',
      '0017_dmx_sepolia_retirement.sql',
      '0018_dmx_paid_claim_activations.sql',
      '0019_dmx_guest_sessions.sql',
      '0020_dmx_mainnet_paid_claim_activations.sql',
      '0021_ethereum_dmx_auth.sql',
      '0022_ethereum_profile_networks.sql',
      '0023_dmx_mainnet_storefront.sql',
      '0024_passkey_wallets.sql',
      '0025_passkey_wallet_claim_inventory.sql',
      '0026_passkey_recovery.sql',
      '0027_passkey_v1_cutover.sql',
      '0028_passkey_nfc_mint_intents.sql',
      '0029_recheck_passkey_transfer_failures.sql',
      '0030_passkey_private_preflight.sql',
      '0031_passkey_historical_refusals.sql',
      '0032_keep_historical_passkey_authorization.sql',
      '0033_passkey_historical_admission.sql',
      '0034_passkey_operation_indexes.sql',
      '0035_track_legacy_mint_writes.sql',
      '0036_passkey_challenge_network.sql',
      '0037_passkey_mainnet_mint_observer.sql',
      '0038_dmx_discount_proofs.sql',
      '0039_dmx_checkout_admission.sql',
      '0040_passkey_transfer_reconciliation_network.sql',
    ]);
    await assert.rejects(env.OPS_DB.prepare(`INSERT INTO passkey_transfer_intents
      (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms)
      VALUES ('stale','retired','eip155:11155111','collection',6,'recipient','0','hash',0)`).run(), /Refresh the wallet/);
    await assertDmxSepoliaRetirementPersistence(env.OPS_DB);
    await assertDmxMainnetActivationPersistence(env.OPS_DB);
    await assertEthereumProfilePersistence(env.OPS_DB);
    assert.equal((await env.OPS_DB.prepare(`SELECT COUNT(*) AS count
      FROM sqlite_schema
      WHERE name = 'anonymous_auth_sessions_auth_subject'`).first<{ count: number }>())?.count, 0);
    const anonymousAuthSubjectPlan = await env.OPS_DB.prepare(`EXPLAIN QUERY PLAN
      SELECT session_id
      FROM anonymous_auth_sessions
      WHERE auth_subject = ?`)
      .bind('anon:10000000-0000-4000-8000-000000000001')
      .all<{ detail: string }>();
    assert.ok(anonymousAuthSubjectPlan.results.some((row) =>
      /^SEARCH anonymous_auth_sessions USING INDEX sqlite_autoindex_anonymous_auth_sessions_\d+ \(auth_subject=\?\)$/.test(row.detail)));
    for (const chainId of [1, 11155111] as const) {
      const plan = await env.OPS_DB.prepare(`EXPLAIN QUERY PLAN ${DUE_PASSKEY_TRANSFERS_SQL}`)
        .bind(passkeyNetwork(chainId), 1_000).all<{ detail: string }>();
      const details = plan.results.map(row => row.detail).join('\n');
      assert.match(details, /USING INDEX passkey_transfer_reconciliation \(network=\? AND reconcile_at_ms</);
      assert.doesNotMatch(details, /USE TEMP B-TREE/);
    }
    const expiryProbe = await env.OPS_DB.prepare(`EXPLAIN QUERY PLAN ${DUE_OPS_EXPIRY_SQL}`)
      .bind(720_000, 600_000).all<{ detail: string }>();
    for (const query of Object.values(OPS_EXPIRY_CLEANUP_STATEMENTS)) {
      assert.ok(expiryProbe.results.some(row =>
        row.detail.includes(`SEARCH ${query.tableName} USING COVERING INDEX ${query.indexName} (expires_at_ms<`)));
      const plan = await env.OPS_DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .bind(1_000, query.limit)
        .all<{ detail: string }>();
      assert.ok(plan.results.some((row) =>
        row.detail.includes(`USING COVERING INDEX ${query.indexName}`)));
      assert.ok(plan.results.every((row) => !row.detail.includes('USE TEMP B-TREE')));
    }
    const anonymousExpiry = 30 * 24 * 60 * 60 * 1000;
    await env.OPS_DB.batch([
      env.OPS_DB.prepare(`INSERT INTO anonymous_auth_sessions VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          '10000000-0000-4000-8000-000000000001',
          'a'.repeat(64),
          'anon:10000000-0000-4000-8000-000000000001',
          'mons.shop',
          0,
          0,
          anonymousExpiry,
        ),
      env.OPS_DB.prepare(`INSERT INTO anonymous_auth_sessions VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          '20000000-0000-4000-8000-000000000002',
          'b'.repeat(64),
          'anon:20000000-0000-4000-8000-000000000002',
          'mons.shop',
          anonymousExpiry,
          anonymousExpiry,
          anonymousExpiry * 2,
        ),
    ]);
    const due = await dueOpsExpiryTables(env.OPS_DB, anonymousExpiry, 0);
    assert.deepEqual([...due], ['anonymousAuthSessions']);
    assert.deepEqual(await cleanupExpiredAnonymousAuthSessions(env.OPS_DB, anonymousExpiry, due), {
      deletedCount: 1,
      limitReached: false,
      hasMore: false,
    });
    assert.equal(
      Number((await env.OPS_DB.prepare('SELECT COUNT(*) AS count FROM anonymous_auth_sessions').first<{ count: number }>())?.count),
      1,
    );
    const revealStorageControl = await loadRevealSubmissionStorageControl(env.OPS_DB);
    assert.equal(revealStorageControl.paused, false);
    assert.equal(revealStorageControl.revision, 1);
    assert.equal(revealStorageControl.updatedAtMs, 0);
    const statusPlan = await env.OPS_DB.prepare(`EXPLAIN QUERY PLAN
      SELECT box_asset_id
      FROM reveal_submissions
      WHERE status = 'confirmed'
      ORDER BY created_at_ms`)
      .all<{ detail: string }>();
    assert.ok(statusPlan.results.some((row) =>
      row.detail.includes('reveal_submissions_status_created_at_ms')));
    const initialReveal: RevealSubmissionRecord = {
      owner: REVEAL_OWNER,
      signature: REVEAL_SIGNATURE,
      recentBlockhash: REVEAL_BLOCKHASH,
      blockhashContextSlot: 42,
      dudeIds: [9],
      reservationId: '123e4567-e89b-42d3-a456-426614174000',
      status: 'pending',
    };
    assert.deepEqual(await reserveD1RevealSubmission({
      boxAssetId: REVEAL_BOX_ASSET_ID,
      candidate: initialReveal,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 1_000,
    }), { submission: initialReveal, owned: true });
    assert.deepEqual(await reserveD1RevealSubmission({
      boxAssetId: REVEAL_BOX_ASSET_ID,
      candidate: {
        ...initialReveal,
        signature: '4'.repeat(88),
        reservationId: '123e4567-e89b-42d3-b456-426614174001',
      },
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 1_001,
    }), { submission: initialReveal, owned: false });
    assert.equal(await setD1RevealSubmissionStatus({
      boxAssetId: REVEAL_BOX_ASSET_ID,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 2_000,
      status: 'failed',
      submission: initialReveal,
    }), 'failed');
    const replacement = {
      ...initialReveal,
      signature: '5'.repeat(88),
      reservationId: '123e4567-e89b-42d3-8456-426614174002',
    };
    assert.deepEqual(await reserveD1RevealSubmission({
      boxAssetId: REVEAL_BOX_ASSET_ID,
      candidate: replacement,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 3_000,
      replaceSubmission: { ...initialReveal, status: 'failed' },
    }), { submission: replacement, owned: true });
    assert.equal(await setD1RevealSubmissionStatus({
      boxAssetId: REVEAL_BOX_ASSET_ID,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 4_000,
      status: 'confirmed',
      submission: replacement,
    }), 'confirmed');
    assert.equal(await setD1RevealSubmissionStatus({
      boxAssetId: REVEAL_BOX_ASSET_ID,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 5_000,
      status: 'failed',
      submission: replacement,
    }), 'confirmed');
    assert.equal((await loadD1RevealSubmission(
      env.OPS_DB,
      REVEAL_DROP_ID,
      REVEAL_BOX_ASSET_ID,
      normalizeRuntimeRevealSubmission,
    ))?.status, 'confirmed');
    const replaceBoxAssetId = '4'.repeat(44);
    const terminalBoxAssetId = '5'.repeat(44);
    const insertBoxAssetId = '6'.repeat(44);
    const replaceExisting: RevealSubmissionRecord = {
      ...initialReveal,
      signature: '6'.repeat(88),
      reservationId: '123e4567-e89b-42d3-8456-426614174003',
    };
    const terminalExisting: RevealSubmissionRecord = {
      ...initialReveal,
      signature: '7'.repeat(88),
      reservationId: '123e4567-e89b-42d3-8456-426614174004',
    };
    await reserveD1RevealSubmission({
      boxAssetId: replaceBoxAssetId,
      candidate: replaceExisting,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 5_100,
    });
    assert.equal(await setD1RevealSubmissionStatus({
      boxAssetId: replaceBoxAssetId,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 5_200,
      status: 'failed',
      submission: replaceExisting,
    }), 'failed');
    await reserveD1RevealSubmission({
      boxAssetId: terminalBoxAssetId,
      candidate: terminalExisting,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 5_300,
    });
    await env.OPS_DB.prepare(`UPDATE reveal_submission_storage_control
      SET paused = 1, revision = revision + 1, updated_at_ms = 6_000
      WHERE singleton = 1`).run();
    const insertedAfterResume: RevealSubmissionRecord = {
      ...initialReveal,
      signature: '8'.repeat(88),
      reservationId: '123e4567-e89b-42d3-8456-426614174005',
    };
    const replacementAfterResume: RevealSubmissionRecord = {
      ...replaceExisting,
      signature: '9'.repeat(88),
      reservationId: '123e4567-e89b-42d3-8456-426614174006',
    };
    await assert.rejects(
      reserveD1RevealSubmission({
        boxAssetId: insertBoxAssetId,
        candidate: insertedAfterResume,
        db: env.OPS_DB,
        dropId: REVEAL_DROP_ID,
        normalize: normalizeRuntimeRevealSubmission,
        nowMs: 6_100,
      }),
      RevealSubmissionStoragePausedError,
    );
    await assert.rejects(
      reserveD1RevealSubmission({
        boxAssetId: replaceBoxAssetId,
        candidate: replacementAfterResume,
        db: env.OPS_DB,
        dropId: REVEAL_DROP_ID,
        normalize: normalizeRuntimeRevealSubmission,
        nowMs: 6_200,
        replaceSubmission: { ...replaceExisting, status: 'failed' },
      }),
      RevealSubmissionStoragePausedError,
    );
    await assert.rejects(
      setD1RevealSubmissionStatus({
        boxAssetId: terminalBoxAssetId,
        db: env.OPS_DB,
        dropId: REVEAL_DROP_ID,
        normalize: normalizeRuntimeRevealSubmission,
        nowMs: 6_300,
        status: 'confirmed',
        submission: terminalExisting,
      }),
      RevealSubmissionStoragePausedError,
    );
    assert.equal((await loadD1RevealSubmission(
      env.OPS_DB,
      REVEAL_DROP_ID,
      insertBoxAssetId,
      normalizeRuntimeRevealSubmission,
    )), null);
    assert.equal((await loadD1RevealSubmission(
      env.OPS_DB,
      REVEAL_DROP_ID,
      replaceBoxAssetId,
      normalizeRuntimeRevealSubmission,
    ))?.status, 'failed');
    assert.equal((await loadD1RevealSubmission(
      env.OPS_DB,
      REVEAL_DROP_ID,
      terminalBoxAssetId,
      normalizeRuntimeRevealSubmission,
    ))?.status, 'pending');
    const deletedWhilePaused = await env.OPS_DB.prepare(`DELETE FROM reveal_submissions
      WHERE drop_id = ? AND box_asset_id = ?`)
      .bind(REVEAL_DROP_ID, REVEAL_BOX_ASSET_ID)
      .run();
    assert.equal(Number(deletedWhilePaused.meta.changes), 1);
    await env.OPS_DB.prepare(`UPDATE reveal_submission_storage_control
      SET paused = 0, revision = revision + 1, updated_at_ms = 7_000
      WHERE singleton = 1`).run();
    assert.deepEqual(await reserveD1RevealSubmission({
      boxAssetId: insertBoxAssetId,
      candidate: insertedAfterResume,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 7_100,
    }), { submission: insertedAfterResume, owned: true });
    assert.deepEqual(await reserveD1RevealSubmission({
      boxAssetId: replaceBoxAssetId,
      candidate: replacementAfterResume,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 7_200,
      replaceSubmission: { ...replaceExisting, status: 'failed' },
    }), { submission: replacementAfterResume, owned: true });
    assert.equal(await setD1RevealSubmissionStatus({
      boxAssetId: terminalBoxAssetId,
      db: env.OPS_DB,
      dropId: REVEAL_DROP_ID,
      normalize: normalizeRuntimeRevealSubmission,
      nowMs: 7_300,
      status: 'confirmed',
      submission: terminalExisting,
    }), 'confirmed');
    const pauseGuardSchema = await env.OPS_DB.prepare(`SELECT name
      FROM sqlite_schema
      WHERE name IN (
        'reveal_submission_insert_pause_guard',
        'reveal_submission_update_pause_guard'
      )
      ORDER BY name`).all<{ name: string }>();
    assert.deepEqual(pauseGuardSchema.results.map((row) => row.name), [
      'reveal_submission_insert_pause_guard',
      'reveal_submission_update_pause_guard',
    ]);
    await assert.rejects(env.OPS_DB.prepare(`INSERT INTO reveal_submissions (
      drop_id, box_asset_id, schema_version, owner_wallet, signature,
      recent_blockhash, blockhash_context_slot, dude_ids_json,
      reservation_id, status, revision, created_at_ms, updated_at_ms, confirmed_at_ms
    ) VALUES ('invalid', ?, 1, ?, ?, ?, 1, 'not-json', ?, 'pending', 1, 0, 0, NULL)`)
      .bind(
        '1'.repeat(32),
        REVEAL_OWNER,
        REVEAL_SIGNATURE,
        REVEAL_BLOCKHASH,
        '123e4567-e89b-42d3-a456-426614174000',
      ).run());
    await assert.rejects(env.OPS_DB.prepare(`UPDATE reveal_submission_storage_control
      SET
        revision = revision + 1,
        updated_at_ms = updated_at_ms + 1,
        created_at_ms = created_at_ms + 1
      WHERE singleton = 1`).run());
    assert.equal((await env.OPS_DB.prepare(`SELECT COUNT(*) AS count FROM sqlite_schema
      WHERE name IN ('profile_storage_control', 'wallet_session_storage_control')`).first<{ count: number }>())?.count, 0);
    assert.deepEqual(await resolveD1AuthWalletBinding(env.OPS_DB, 'missing-auth-subject'), {
      wallet: null,
      reason: 'missing-binding',
    });
    assert.deepEqual(await resolveD1AuthWalletBinding(env.OPS_DB, RACE_WALLET), {
      wallet: null,
      reason: 'missing-binding',
    });
    await assert.rejects(establishD1AuthWalletBinding({
      baseline: null,
      db: env.OPS_DB,
      authSubject: 'invalid-wallet-session-uid',
      nowMs: 1_000,
      wallet: '1'.repeat(45),
    }), /Auth-wallet binding data is invalid/);
    assert.equal((await env.OPS_DB.prepare(
      'SELECT COUNT(*) AS count FROM auth_wallet_bindings WHERE auth_subject = ?',
    ).bind('invalid-wallet-session-uid').first<{ count: number }>())?.count, 0);
    const sessionUid = 'runtime-wallet-session-uid';
    const initialSession = await establishD1AuthWalletBinding({
      baseline: null,
      db: env.OPS_DB,
      authSubject: sessionUid,
      nowMs: 1_000,
      wallet: PROFILE_WALLET,
    });
    assert.deepEqual(initialSession, {
      authSubject: sessionUid,
      wallet: PROFILE_WALLET,
      updatedAtMs: 1_000,
      revision: 1,
      reconcileLeaseId: null,
      reconcileLeaseExpiresAtMs: null,
    });
    const reboundSession = await establishD1AuthWalletBinding({
      baseline: initialSession,
      db: env.OPS_DB,
      authSubject: sessionUid,
      nowMs: 2_000,
      wallet: RACE_WALLET,
    });
    assert.deepEqual(reboundSession, {
      ...initialSession,
      wallet: RACE_WALLET,
      updatedAtMs: 2_000,
      revision: 2,
    });
    await assert.rejects(
      establishD1AuthWalletBinding({
        baseline: initialSession,
        db: env.OPS_DB,
        authSubject: sessionUid,
        nowMs: 3_000,
        wallet: PROFILE_WALLET,
      }),
      AuthWalletBindingD1SupersededError,
    );
    const lease = await acquireAuthWalletBindingReconcileLease({
      db: env.OPS_DB,
      authSubject: sessionUid,
      leaseId: '00000000-0000-4000-8000-000000000001',
      nowMs: 4_000,
    });
    assert.equal(lease?.wallet, RACE_WALLET);
    const renewedDuringLease = await establishD1AuthWalletBinding({
      baseline: reboundSession,
      db: env.OPS_DB,
      authSubject: sessionUid,
      nowMs: 5_000,
      wallet: RACE_WALLET,
    });
    assert.deepEqual(renewedDuringLease, {
      ...reboundSession,
      updatedAtMs: 5_000,
      revision: 3,
      reconcileLeaseId: lease!.id,
      reconcileLeaseExpiresAtMs: lease!.expiresAtMs,
    });
    await assert.rejects(
      establishD1AuthWalletBinding({
        baseline: reboundSession,
        db: env.OPS_DB,
        authSubject: sessionUid,
        nowMs: 5_500,
        wallet: PROFILE_WALLET,
      }),
      AuthWalletBindingD1SupersededError,
    );
    await assert.rejects(
      establishD1AuthWalletBinding({
        baseline: renewedDuringLease,
        db: env.OPS_DB,
        authSubject: sessionUid,
        nowMs: 6_000,
        wallet: PROFILE_WALLET,
      }),
      AuthWalletBindingD1BusyError,
    );
    await releaseAuthWalletBindingReconcileLease(env.OPS_DB, sessionUid, lease!.id);
    const releasedSession = await loadD1AuthWalletBinding(env.OPS_DB, sessionUid);
    assert.equal(releasedSession?.reconcileLeaseId, null);
    const reboundAfterRelease = await establishD1AuthWalletBinding({
      baseline: releasedSession,
      db: env.OPS_DB,
      authSubject: sessionUid,
      nowMs: 7_000,
      wallet: PROFILE_WALLET,
    });
    assert.equal(reboundAfterRelease.wallet, PROFILE_WALLET);
    const expiringLease = await acquireAuthWalletBindingReconcileLease({
      db: env.OPS_DB,
      authSubject: sessionUid,
      leaseId: '00000000-0000-4000-8000-000000000002',
      nowMs: 20_000,
    });
    await releaseAuthWalletBindingReconcileLease(
      env.OPS_DB,
      sessionUid,
      '00000000-0000-4000-8000-000000000099',
    );
    await assert.rejects(acquireAuthWalletBindingReconcileLease({
      db: env.OPS_DB,
      authSubject: sessionUid,
      leaseId: '00000000-0000-4000-8000-000000000003',
      nowMs: 21_000,
    }), AuthWalletBindingD1BusyError);
    const reclaimedLease = await acquireAuthWalletBindingReconcileLease({
      db: env.OPS_DB,
      authSubject: sessionUid,
      leaseId: '00000000-0000-4000-8000-000000000004',
      nowMs: expiringLease!.expiresAtMs + 1,
    });
    assert.equal(reclaimedLease?.id, '00000000-0000-4000-8000-000000000004');
    await releaseAuthWalletBindingReconcileLease(env.OPS_DB, sessionUid, reclaimedLease!.id);
    await establishD1AuthWalletBinding({
      baseline: null,
      db: env.OPS_DB,
      authSubject: 'duplicate-wallet-session-uid',
      nowMs: 8_000,
      wallet: PROFILE_WALLET,
    });
    assert.equal((await env.OPS_DB.prepare(
      'SELECT COUNT(*) AS count FROM auth_wallet_bindings WHERE wallet = ?',
    ).bind(PROFILE_WALLET).first<{ count: number }>())?.count, 2);
    assert.deepEqual(await resolveD1AuthWalletBinding(env.OPS_DB, sessionUid), {
      wallet: PROFILE_WALLET,
      source: 'binding',
    });
    assert.deepEqual(await saveD1ProfileAddress(env.OPS_DB, {
      wallet: PROFILE_WALLET,
      id: 'AbCdEfGhIjKlMnOpQrSt',
      country: 'United States',
      countryCode: 'US',
      encrypted: 'cipher-text',
      hint: '100…01',
      email: 'owner@example.com',
      createdAtMs: 1_000,
      updatedAtMs: 1_000,
    }), {
      id: 'AbCdEfGhIjKlMnOpQrSt',
      country: 'United States',
      countryCode: 'US',
      encrypted: 'cipher-text',
      hint: '100…01',
      email: 'owner@example.com',
    });
    assert.deepEqual(await saveD1ProfileAddress(env.OPS_DB, {
      wallet: PROFILE_WALLET,
      id: 'AbCdEfGhIjKlMnOpQrSt',
      country: 'United States',
      countryCode: 'US',
      encrypted: 'cipher-text',
      hint: '100…01',
      email: 'owner@example.com',
      createdAtMs: 1_500,
      updatedAtMs: 1_500,
    }), {
      id: 'AbCdEfGhIjKlMnOpQrSt',
      country: 'United States',
      countryCode: 'US',
      encrypted: 'cipher-text',
      hint: '100…01',
      email: 'owner@example.com',
    });
    assert.equal((await loadD1ProfileAddress(
      env.OPS_DB,
      PROFILE_WALLET,
      'AbCdEfGhIjKlMnOpQrSt',
    ))?.createdAtMs, 1_000);
    await saveD1ProfileAddress(env.OPS_DB, {
      wallet: PROFILE_WALLET,
      id: 'ZbCdEfGhIjKlMnOpQrSt',
      country: 'Türkiye',
      countryCode: 'TR',
      encrypted: 'cipher-two',
      hint: '340…TR',
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    });
    assert.deepEqual(await loadD1Profile(env.OPS_DB, PROFILE_WALLET), {
      wallet: PROFILE_WALLET,
      email: 'owner@example.com',
      createdAtMs: 1_000,
      updatedAtMs: 1_500,
    });
    assert.equal((await loadD1ProfileAddress(env.OPS_DB, PROFILE_WALLET, 'ZbCdEfGhIjKlMnOpQrSt'))?.countryCode, 'TR');
    await assert.rejects(saveD1ProfileAddress(env.OPS_DB, {
      wallet: PROFILE_WALLET,
      id: 'AbCdEfGhIjKlMnOpQrSt',
      country: 'Canada',
      encrypted: 'collision',
      hint: 'collision',
      email: 'replacement@example.com',
      createdAtMs: 3_000,
      updatedAtMs: 3_000,
    }));
    assert.equal((await loadD1Profile(env.OPS_DB, PROFILE_WALLET))?.email, 'owner@example.com');
    await saveD1ProfileAddress(env.OPS_DB, {
      wallet: PROFILE_WALLET,
      id: 'YbCdEfGhIjKlMnOpQrSt',
      country: 'United States',
      encrypted: 'legacy-cipher',
      hint: 'legacy',
      email: 'owner@example.com',
      label: 'Home',
      createdAtMs: 500,
      updatedAtMs: 500,
    });
    assert.equal((await loadD1ProfileAddress(
      env.OPS_DB,
      PROFILE_WALLET,
      'YbCdEfGhIjKlMnOpQrSt',
    ))?.label, 'Home');
    await assert.rejects(env.OPS_DB.prepare(
      "UPDATE profile_addresses SET encrypted = 'changed' WHERE wallet = ? AND address_id = 'AbCdEfGhIjKlMnOpQrSt'",
    ).bind(PROFILE_WALLET).run());
    await assert.rejects(env.OPS_DB.prepare(
      "DELETE FROM profile_addresses WHERE wallet = ? AND address_id = 'AbCdEfGhIjKlMnOpQrSt'",
    ).bind(PROFILE_WALLET).run());
    await assert.rejects(env.OPS_DB.prepare(
      'DELETE FROM profiles WHERE wallet = ?',
    ).bind(PROFILE_WALLET).run());
    assert.equal(await loadProfileEmail({
      db: env.OPS_DB,
      nowMs: 4_000,
      ownerWallet: PROFILE_WALLET,
      providerFetch: async () => assert.fail('D1 profile read reached an external provider'),
      signal: new AbortController().signal,
    }), 'owner@example.com');
    const missingWallet = 'So11111111111111111111111111111111111111112';
    assert.equal(await loadProfileEmail({
      db: env.OPS_DB,
      nowMs: 4_000,
      ownerWallet: missingWallet,
      providerFetch: async () => assert.fail('D1-only profile read reached an external provider'),
      signal: new AbortController().signal,
    }), undefined);
    await assert.rejects(deliveryPrepareTestHooks.loadAddress({
      commerceDb: createCommerceD1(),
      nowMs: 4_000,
      signal: new AbortController().signal,
    }, env.OPS_DB, missingWallet, 'XbCdEfGhIjKlMnOpQrSt'), /Address not found/);
    const raceProfileSession = await establishD1AuthWalletBinding({
      baseline: null, db: env.OPS_DB, authSubject: 'race-profile-session',
      wallet: RACE_WALLET, nowMs: 3_000,
    });
    await saveD1ProfileAddress(env.OPS_DB, {
      wallet: RACE_WALLET,
      id: 'RbCdEfGhIjKlMnOpQrSt',
      country: 'Türkiye',
      encrypted: 'race-cipher',
      hint: 'race',
      email: 'race@example.com',
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    });
    assert.deepEqual(await loadD1Profile(env.OPS_DB, RACE_WALLET), {
      wallet: RACE_WALLET,
      email: 'race@example.com',
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    });
    await establishD1AuthWalletBinding({
      baseline: raceProfileSession, db: env.OPS_DB, authSubject: 'race-profile-session',
      wallet: RACE_WALLET, nowMs: 4_000,
    });
    assert.equal((await loadD1Profile(env.OPS_DB, RACE_WALLET))?.updatedAtMs, 2_000);
    await assert.rejects(
      loadD1Profile(env.OPS_DB, PROFILE_WALLET, AbortSignal.abort(new Error('D1 deadline'))),
      /D1 deadline/,
    );
    await assert.rejects(
      env.OPS_DB.prepare(`INSERT INTO profile_addresses (
        wallet, address_id, encrypted, country, country_code,
        hint, email, label, created_at_ms, updated_at_ms
      ) VALUES (?, 'TbCdEfGhIjKlMnOpQrSt', 'cipher', 'US', 'US', 'hint', NULL, NULL, ?, ?)`)
        .bind(PROFILE_WALLET, 253_402_300_800_000, 253_402_300_800_000)
        .run(),
    );
    await assert.rejects(env.OPS_DB.prepare(
      `INSERT INTO profile_addresses (
        wallet, address_id, encrypted, country, country_code,
        hint, email, label, created_at_ms, updated_at_ms
      ) VALUES (?, 'QbCdEfGhIjKlMnOpQrSt', 'cipher', 'US', 'US', 'hint', NULL, NULL, 0, 0)`,
    ).bind('So11111111111111111111111111111111111111112').run());
    assert.deepEqual(await env.OPS_DB.prepare(
      "SELECT * FROM worker_controls WHERE control_key = 'ready_notifications'",
    ).first(), {
      control_key: 'ready_notifications',
      cursor_path: null,
      revision: 1,
      created_at_ms: 0,
      updated_at_ms: 0,
      cursor_updated_at_ms: null,
    });
    assert.equal(
      (await env.OPS_DB.prepare(`SELECT COUNT(*) AS count
        FROM pragma_table_info('worker_controls')
        WHERE name = 'paused'`).first<{ count: number }>())?.count,
      0,
    );
    await assert.rejects(
      env.OPS_DB.prepare(
        `INSERT INTO worker_controls (
          control_key, cursor_path, revision,
          created_at_ms, updated_at_ms, cursor_updated_at_ms
        ) VALUES ('other', NULL, 1, 0, 0, NULL)`,
      ).run(),
    );

    const callerBucket = receiptTransferCallerRateLimitBucket('runtime-auth-subject');
    const concurrent = await Promise.all(Array.from(
      { length: RECEIPT_TRANSFER_CALLER_RATE_LIMIT + 5 },
      () => consumeReceiptTransferRateLimit(env.OPS_DB, callerBucket, 10_000),
    ));
    assert.equal(concurrent.filter((decision) => decision.allowed).length, RECEIPT_TRANSFER_CALLER_RATE_LIMIT);
    assert.equal(concurrent.filter((decision) => !decision.allowed).length, 5);
    const limitedRow = await env.OPS_DB.prepare(
      `SELECT request_count, updated_at_ms
      FROM rate_limit_buckets
      WHERE scope = ? AND subject_hash = ?`,
    ).bind(callerBucket.scope, callerBucket.subjectHash).first<{
      request_count: number;
      updated_at_ms: number;
    }>();
    assert.deepEqual(limitedRow, {
      request_count: RECEIPT_TRANSFER_CALLER_RATE_LIMIT,
      updated_at_ms: 10_000,
    });
    const boundary = await consumeReceiptTransferRateLimit(
      env.OPS_DB,
      callerBucket,
      10_000 + RECEIPT_TRANSFER_RATE_LIMIT_WINDOW_MS,
    );
    assert.deepEqual(boundary, {
      allowed: true,
      count: 1,
      windowStartedAtMs: 10_000 + RECEIPT_TRANSFER_RATE_LIMIT_WINDOW_MS,
    });

    const reversedBucket = receiptTransferCallerRateLimitBucket('reversed-runtime-auth-subject');
    const newerStartedAtMs = 2_000_000;
    const olderSampledAtMs = newerStartedAtMs - 1_000;
    assert.deepEqual(
      await consumeReceiptTransferRateLimit(env.OPS_DB, reversedBucket, newerStartedAtMs),
      {
        allowed: true,
        count: 1,
        windowStartedAtMs: newerStartedAtMs,
      },
    );
    assert.deepEqual(
      await consumeReceiptTransferRateLimit(env.OPS_DB, reversedBucket, olderSampledAtMs),
      {
        allowed: true,
        count: 2,
        windowStartedAtMs: newerStartedAtMs,
      },
    );
    const reversedRow = await env.OPS_DB.prepare(
      `SELECT request_count, window_started_at_ms, updated_at_ms
      FROM rate_limit_buckets
      WHERE scope = ? AND subject_hash = ?`,
    ).bind(reversedBucket.scope, reversedBucket.subjectHash).first<{
      request_count: number;
      window_started_at_ms: number;
      updated_at_ms: number;
    }>();
    assert.deepEqual(reversedRow, {
      request_count: 2,
      window_started_at_ms: newerStartedAtMs,
      updated_at_ms: newerStartedAtMs,
    });
    await env.OPS_DB.prepare(
      `UPDATE rate_limit_buckets
      SET request_count = ?
      WHERE scope = ? AND subject_hash = ?`,
    ).bind(
      RECEIPT_TRANSFER_CALLER_RATE_LIMIT,
      reversedBucket.scope,
      reversedBucket.subjectHash,
    ).run();
    assert.deepEqual(
      await consumeReceiptTransferRateLimit(env.OPS_DB, reversedBucket, olderSampledAtMs),
      {
        allowed: false,
        count: RECEIPT_TRANSFER_CALLER_RATE_LIMIT,
        retryAfterMs: RECEIPT_TRANSFER_RATE_LIMIT_WINDOW_MS,
        windowStartedAtMs: newerStartedAtMs,
      },
    );

    const assetBucket = receiptTransferAssetRateLimitBucket({
      uid: 'runtime-auth-subject',
      cluster: 'mainnet-beta',
      ownerWallet: 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx',
      receiptAssetId: 'EAzEpagtyeRAx9npnpVMpygoA8ouX7DRpLTghhPvYTiu',
    });
    assert.deepEqual(await consumeReceiptTransferRateLimit(env.OPS_DB, assetBucket, 20_000), {
      allowed: true,
      count: 1,
      windowStartedAtMs: 20_000,
    });
    await env.OPS_DB.prepare(
      `UPDATE rate_limit_buckets
      SET schema_version = 1, owner_wallet = 'mismatched-wallet'
      WHERE scope = ? AND subject_hash = ?`,
    ).bind(assetBucket.scope, assetBucket.subjectHash).run();
    assert.deepEqual(await consumeReceiptTransferRateLimit(env.OPS_DB, assetBucket, 21_000), {
      allowed: true,
      count: 1,
      windowStartedAtMs: 21_000,
    });

    await env.OPS_DB.prepare('DELETE FROM rate_limit_buckets').run();
    await env.OPS_DB.prepare(
      `WITH RECURSIVE sequence(value) AS (
        SELECT 1
        UNION ALL
        SELECT value + 1 FROM sequence WHERE value < 1001
      )
      INSERT INTO rate_limit_buckets (
        scope, subject_hash, schema_version, cluster, owner_wallet,
        receipt_asset_id, window_started_at_ms, expires_at_ms,
        request_count, updated_at_ms
      )
      SELECT
        'caller', printf('%064x', value), 2, NULL, NULL,
        NULL, 0, 600000, 1, 0
      FROM sequence`,
    ).run();
    assert.deepEqual(await cleanupExpiredReceiptTransferRateLimitBuckets(env.OPS_DB, 719_999), {
      deletedCount: 0,
      limitReached: false,
      hasMore: false,
    });
    assert.deepEqual(await cleanupExpiredReceiptTransferRateLimitBuckets(env.OPS_DB, 720_000), {
      deletedCount: 1_000,
      limitReached: true,
      hasMore: true,
    });
    assert.deepEqual(await cleanupExpiredReceiptTransferRateLimitBuckets(env.OPS_DB, 720_000), {
      deletedCount: 1,
      limitReached: false,
      hasMore: false,
    });
    await assertAtomicWalletSessionPersistence(env.OPS_DB);
    const quickCheck = await env.OPS_DB.prepare('PRAGMA quick_check').first<Record<string, unknown>>();
    assert.equal(quickCheck?.quick_check, 'ok');
  } finally {
    await server.close();
  }
});
