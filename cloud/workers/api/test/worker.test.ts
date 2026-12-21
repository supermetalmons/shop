import { readApiWorkerConfig } from '../../../../scripts/shared/workerConfig.ts';
import { emptyReconciliationResult } from '../src/reconciliationResult.ts';
import test from 'node:test';
import { unusedEthereumRevealBindings } from './unusedEthereumRevealBindings.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../src/sessionSecrets.ts';
import { MI_NOTE_SESSION_HEADER } from '../../../../shared/miNoteAuth.ts';
import bs58 from 'bs58';
import {
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  listShopInventoryCollectionScopes,
  listShopPendingOpenProgramScopes,
} from '../../../../shared/shopDomain.ts';
import { PENDING_OPEN_BOX_DISCRIMINATOR } from '../../../../shared/pendingOpenCodec.ts';
import { BOX_MINTER_MAX_ITEMS_PER_BOX, BOX_MINTER_MIN_OPENABLE_ITEMS_PER_BOX } from '../../../../shared/boxMinterProtocol.ts';
import { SHOP_API_MAX_RESPONSE_ITEMS, SHOP_EXPECTED_ASSET_IDS_MAX, SHOP_INVENTORY_STREAM_TYPE, type ShopInventoryResponse, type ShopPendingOpenBox } from '../../../../shared/shopApi.ts';
import { DEPLOYMENT_DROPS } from '../../../../shared/deploymentRegistry.ts';
import { dropPathsFromBase } from '../../../../shared/deploymentCore.ts';
import { getPreorderConfig, preorderImageUrl, preorderMetadataUri } from '../../../../shared/preorders.ts';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../../../shared/solanaProgramAddresses.ts';
import { isExactShopRpcRequest } from '../../../../shared/solanaRpcProxy.ts';
import { createNotificationEmailJobV1 } from '../../../../shared/notificationEmailJob.ts';
import {
  ADMIN_IRL_REDEEM_FINALIZE_RECOVERY,
  ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH,
  STRIPE_CHECKOUT_RETRY_HEADER,
  STRIPE_CHECKOUT_RETRY_SAME_OPERATION,
} from '../../../../shared/contracts.ts';
import { STRIPE_RECEIPT_CLAIM_START_PATH, STRIPE_RECEIPT_CLAIM_STATUS_PATH } from '../../../../shared/stripeReceiptClaimWorkflow.ts';
import {
  NOTIFICATION_ENQUEUE_PATH,
  NOTIFICATION_ENQUEUE_SIGNATURE_HEADER,
  NOTIFICATION_ENQUEUE_TIMESTAMP_HEADER,
  notificationEnqueueTimestamp,
  signNotificationEnqueueRequest,
} from '../../../../shared/notificationEnqueueAuth.ts';
import type { ProviderFetch } from '../src/publicRouteSupport.ts';
import { isStaffOnlyApiPath } from '../src/requestIdentity.ts';
import { loadApiWorkerIndex } from './cloudflareWorkersTestLoader.ts';
import { createDeferredWorkCollector } from './deferredWork.ts';
import { createCommerceD1Harness, d1Database as sqliteD1Database } from './commerceD1Harness.ts';
import { PreorderStore, type StoredPreorder } from '../src/preorderStore.ts';
import { sleepWithSignal } from '../src/boundedRequest.ts';
import { runScheduledReconciliations } from '../src/workerScheduled.ts';

const { handleRequest: rawHandleRequest } = await loadApiWorkerIndex();

type RequestDependencies = Parameters<typeof rawHandleRequest>[3];

async function handleRequest(
  request: Request,
  requestEnv: Env,
  dependencies: RequestDependencies = {},
): Promise<Response> {
  const deferred = createDeferredWorkCollector();
  const response = await rawHandleRequest(request, requestEnv, deferred.defer, dependencies);
  await deferred.drain();
  return response;
}

const OWNER = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
const CARD_COLLECTION = 'EAzEpagtyeRAx9npnpVMpygoA8ouX7DRpLTghhPvYTiu';
const SIGNATURE = bs58.encode(new Uint8Array(64).fill(1));
const TRANSACTION = Buffer.from([1, 2, 3]).toString('base64');
const allowRateLimit = { limit: async () => ({ success: true }) } satisfies RateLimit;
const workflow = {} as Env['ADMIN_IRL_REDEEM_FINALIZE_WORKFLOW'];

function rateLimiter(limit: RateLimit['limit']): RateLimit {
  return { limit };
}

function d1Database(prepare: D1Database['prepare']): D1Database {
  const database = {} as D1Database;
  database.prepare = prepare;
  return database;
}

function env(options: {
  alchemyApiKey?: string;
  apiKey?: string;
  commerceDb?: D1Database;
  commerceState?: 'paused' | 'd1';
  dataDb?: D1Database;
  opsDb?: D1Database;
  resendContactsApiKey?: string;
  resendDropSegmentIds?: Env['RESEND_DROP_SEGMENT_IDS'];
  notificationEnqueueSecret?: string;
  notificationQueue?: Queue;
  publicNotificationRateLimiter?: RateLimit;
  publicRpcReadRateLimiter?: RateLimit;
  publicRpcWriteRateLimiter?: RateLimit;
  publicShopRateLimiter?: RateLimit;
  workflow?: Env['ADMIN_IRL_REDEEM_FINALIZE_WORKFLOW'];
} = {}): Env {
  const notificationQueue: Queue = options.notificationQueue || {
    send: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
    sendBatch: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
  };
  return {
    DATA_DB: options.dataDb || {} as D1Database,
    ...unusedEthereumRevealBindings(),
    OPS_DB: options.opsDb || {} as D1Database,
    COMMERCE_DB: options.commerceDb || d1Database(function prepare(sql) {
      if (sql.includes('commerce_preorder')) {
        const statement = {} as D1PreparedStatement;
        statement.bind = () => statement;
        statement.all = async <T>() => ({ success: true, results: [] as T[], meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0 } });
        return statement;
      }
      return {
        bind() { return this; },
        first: async () => ({
          authority_state: options.commerceState || 'd1',
          revision: 1,
          documents_revision: 0,
        }),
      } as D1PreparedStatement;
    }),
    ADMIN_IRL_REDEEM_FINALIZE_WORKFLOW: options.workflow || workflow,
    STRIPE_RECEIPT_CLAIM_WORKFLOW: {} as Env['STRIPE_RECEIPT_CLAIM_WORKFLOW'],
    STRIPE_RECEIPT_CLAIM_ADMISSION_ENABLED: 'false',
    ETHEREUM_111K_CHAIN_ID: '11155111', ETHEREUM_111K_CONTRACT_ADDRESS: '',
    ETHEREUM_111K_DEPLOYMENT_BLOCK: '0',
    ETHEREUM_111K_METADATA_BASE_URI: 'https://cdn.mons.shop/111k-sepolia/',
    ETHEREUM_111K_RPC_URL: '', ETHEREUM_111K_SIGNER_SECRET: '', ETHEREUM_111K_DELIVERY_CONFIG_ID: '1',
    ETHEREUM_111K_REDEMPTION_SIGNING_ENABLED: 'false',
    ETHEREUM_PRE111K_MAINNET_PRICE_WEI: '2300000000000000000', ETHEREUM_PRE111K_SEPOLIA_PRICE_WEI: '2300000000000000',
    ETHEREUM_PRE111K_MAINNET_CONTRACT_ADDRESS: '', ETHEREUM_PRE111K_MAINNET_DEPLOYMENT_BLOCK: '0', ETHEREUM_PRE111K_MAINNET_ENABLED: 'false',
    ETHEREUM_PRE111K_SEPOLIA_CONTRACT_ADDRESS: '', ETHEREUM_PRE111K_SEPOLIA_DEPLOYMENT_BLOCK: '0', ETHEREUM_PRE111K_SEPOLIA_ENABLED: 'false',
    ETHEREUM_PRE111K_MAINNET_SIGNER_SECRET: '', ETHEREUM_PRE111K_SEPOLIA_SIGNER_SECRET: '',
    ETHEREUM_PRE111K_ACCESS_CODES: '["TESTACCESS"]',
    ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: '', ETHEREUM_TAROT_MAINNET_DEPLOYMENT_BLOCK: '0', ETHEREUM_TAROT_MAINNET_ENABLED: 'false',
    ETHEREUM_TAROT_MAINNET_SIGNER_SECRET: '',
    ETHEREUM_DMX_MAINNET_SALE_ADDRESS: '', ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH: '', ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS: '', ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: '', ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK: '0',
    ETHEREUM_SEPOLIA_PASSKEYS_ENABLED: 'false', PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET: '',
    ETHEREUM_MAINNET_PASSKEYS_ENABLED: 'false', ETHEREUM_MAINNET_PASSKEY_MAX_FEE_WEI: '2000000000000000', ETHEREUM_MAINNET_PASSKEY_DAILY_BUDGET_WEI: '20000000000000000',
    PASSKEY_SAFE_SPONSOR: {} as Env['PASSKEY_SAFE_SPONSOR'],
    ETHEREUM_TAROT_SEPOLIA_ENABLED: 'false', ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: '',
    TAROT_ACCESS_IP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    TAROT_PREPARE_RATE_LIMITER: { limit: async () => ({ success: true }) },
    TAROT_CONFIRM_IP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    STAFF_AUTH_CHALLENGE_RATE_LIMITER: allowRateLimit,
    STAFF_AUTH_SESSION_RATE_LIMITER: allowRateLimit,
    ANONYMOUS_AUTH_SESSION_RATE_LIMITER: allowRateLimit,
    PUBLIC_RPC_READ_RATE_LIMITER: options.publicRpcReadRateLimiter || allowRateLimit,
    PUBLIC_RPC_WRITE_RATE_LIMITER: options.publicRpcWriteRateLimiter || allowRateLimit,
    PUBLIC_SHOP_RATE_LIMITER: options.publicShopRateLimiter || allowRateLimit,
    PREORDER_PREPARE_RATE_LIMITER: allowRateLimit,
    PREORDER_PREPARE_IP_RATE_LIMITER: allowRateLimit,
    PUBLIC_NOTIFICATION_RATE_LIMITER: options.publicNotificationRateLimiter || allowRateLimit,
    NOTIFICATION_EMAIL_QUEUE: notificationQueue,
    REVEAL_BACKGROUND_QUEUE: notificationQueue,
    STRIPE_FULFILLMENT_QUEUE: notificationQueue,
    HELIUS_API_KEY: options.apiKey === undefined ? 'test-key' : options.apiKey,
    ALCHEMY_MI_NOTE_API_KEY: options.alchemyApiKey ?? '',
    OPENSEA_API_KEY: '',
    RESEND_API_KEY: '',
    RESEND_CONTACTS_API_KEY: options.resendContactsApiKey === undefined
      ? 'resend-test-key'
      : options.resendContactsApiKey,
    RESEND_DROP_SEGMENT_IDS: options.resendDropSegmentIds ?? {},
    NOTIFICATION_ENQUEUE_SECRET: options.notificationEnqueueSecret === undefined
      ? 'notification-enqueue-test-secret'
      : options.notificationEnqueueSecret,
    ADDRESS_DECRYPTION_SECRET: '',
    COSIGNER_SECRET: '',
    SHIPSTATION_API_KEY: '',
    SHIPSTATION_SHIP_FROM: '',
    STRIPE_SECRET_KEY: '',
    STRIPE_RESTRICTED_KEY: '',
    STRIPE_SECRET_KEY_LIVE: '',
    STRIPE_RESTRICTED_KEY_LIVE: '',
    STRIPE_WEBHOOK_SECRET_DEVNET: 'whsec_test_devnet',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_mainnet',
  };
}

function packStatusD1(row: Record<string, unknown> | null): D1Database {
  return d1Database(() => ({
    bind() { return this; },
    first: async () => row,
  } as D1PreparedStatement));
}

test('scheduled reconciliation isolates all subsystems and reports failures after settlement', async () => {
  const calls: string[] = [];
  const failure = new Error('ops cleanup failed');
  await assert.rejects(
    runScheduledReconciliations(env(), new AbortController().signal, {
      notifications: async () => {
        calls.push('notifications');
        return emptyReconciliationResult();
      },
      ops: async () => {
        calls.push('ops');
        throw failure;
      },
      packStatus: async () => {
        calls.push('packStatus');
        return emptyReconciliationResult();
      },
      stripe: async () => {
        calls.push('stripe');
        return emptyReconciliationResult();
      },
      stripeNotifications: async () => {
        calls.push('stripeNotifications');
        return emptyReconciliationResult();
      },
      shippedNotifications: async () => { calls.push('shippedNotifications'); return emptyReconciliationResult(); },
      receiptClaims: async () => { calls.push('receiptClaims'); return emptyReconciliationResult(); },
      receiptClaimNotifications: async () => { calls.push('receiptClaimNotifications'); return emptyReconciliationResult(); },
      ethereum: async () => { calls.push('ethereum'); return emptyReconciliationResult(); },
      dmxRedemptions: async () => { calls.push('dmxRedemptions'); return emptyReconciliationResult(); },
      passkeyMints: async () => { calls.push('passkeyMints'); return emptyReconciliationResult(); },
      ethereumReveal: async () => { calls.push('ethereumReveal'); return emptyReconciliationResult(); },
    }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [failure]);
      return true;
    },
  );
  assert.deepEqual(calls.sort(), ['dmxRedemptions', 'ethereum', 'ethereumReveal', 'notifications', 'ops', 'packStatus', 'passkeyMints', 'receiptClaimNotifications', 'receiptClaims', 'shippedNotifications', 'stripe', 'stripeNotifications']);
});

test('relic preorder preparation honors commerce maintenance while status and confirmation remain accessible', async () => {
  const paused = env({ commerceState: 'paused' });
  const wallet = `0x${'22'.repeat(20)}`;
  const headers = { Origin: 'https://mons.shop', 'CF-Connecting-IP': '192.0.2.1', 'Content-Type': 'application/json', 'X-Mons-CSRF': '1' };
  const dependencies = quietDependencies(async () => { throw new Error('No RPC should be requested'); });
  const prepare = await handleRequest(new Request('https://api.mons.shop/ethereum/pre111k/prepare', {
    method: 'POST', headers, body: JSON.stringify({ network: 'devnet', wallet }),
  }), paused, dependencies);
  assert.equal(prepare.status, 503);
  assert.deepEqual(await prepare.json(), { ok: false, error: 'commerce-maintenance' });
  assert.equal(prepare.headers.get('Access-Control-Allow-Origin'), 'https://mons.shop');
  const access = await handleRequest(new Request('https://api.mons.shop/ethereum/pre111k/access', {
    method: 'POST', headers, body: JSON.stringify({ code: 'TESTACCESS' }),
  }), paused, dependencies);
  assert.equal(access.status, 200);
  assert.deepEqual(await access.json(), { ok: true });
  assert.equal(access.headers.get('Access-Control-Allow-Origin'), 'https://mons.shop');
  const status = await handleRequest(new Request(`https://api.mons.shop/ethereum/pre111k/status?network=devnet&wallet=${wallet}`, {
    headers,
  }), paused, dependencies);
  assert.equal(status.status, 200);
  assert.equal((await status.json() as { config: { enabled: boolean } }).config.enabled, false);
  const confirm = await handleRequest(new Request('https://api.mons.shop/ethereum/pre111k/confirm', {
    method: 'POST', headers, body: JSON.stringify({ network: 'devnet', wallet, transactionHash: `0x${'11'.repeat(32)}` }),
  }), paused, dependencies);
  assert.equal(confirm.status, 503);
  assert.deepEqual(await confirm.json(), { ok: false, error: { code: 'unavailable', message: 'Relic reservations are temporarily unavailable.' } });
});

test('commerce maintenance blocks HTTP mutations and skips commerce cron work', async () => {
  const requestLogs: Record<string, unknown>[] = [];
  const response = await handleRequest(
    new Request('https://api.mons.shop/checkout/session', { method: 'POST' }),
    env({ commerceState: 'paused' }),
    { ...quietDependencies(fetch), log: (entry) => requestLogs.push(entry) },
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.match(response.headers.get('Server-Timing') || '', /total;dur=/);
  assert.deepEqual(await response.json(), { ok: false, error: 'commerce-maintenance' });
  assert.equal(requestLogs.filter((entry) => entry.event === 'shop_api_request').length, 1);

  const calls: string[] = [];
  await runScheduledReconciliations(env({ commerceState: 'paused' }), new AbortController().signal, {
    notifications: async () => { calls.push('notifications'); return emptyReconciliationResult(); },
    ops: async () => { calls.push('ops'); return emptyReconciliationResult(); },
    packStatus: async () => { calls.push('packStatus'); return emptyReconciliationResult(); },
    stripe: async () => { calls.push('stripe'); return emptyReconciliationResult(); },
    stripeNotifications: async () => { calls.push('stripeNotifications'); return emptyReconciliationResult(); },
    ethereumReveal: async () => { calls.push('ethereumReveal'); return emptyReconciliationResult(); },
  });
  assert.deepEqual(calls, ['ops', 'ethereumReveal']);
});

test('early maintenance and staff responses retain the profile CORS override', async () => {
  const token = `mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${'A'.repeat(43)}`;
  for (const [path, staff] of [
    ['/preorders/prepare', false],
    ['/ethereum/111k/delivery/prepare', false],
    ['/webhooks/stripe', false],
    ['/mi-note-cards', true],
    ['/admin/future', true],
  ] as const) {
    for (const origin of ['https://mons.shop', 'https://evil.example', undefined]) {
      const response = await handleRequest(new Request(`https://api.mons.shop${path}`, {
        method: 'POST',
        headers: {
          ...(origin ? { Origin: origin } : {}),
          ...(staff ? { Authorization: `Bearer ${token}` } : {}),
        },
      }), env({
        commerceState: 'paused',
        opsDb: d1Database(function prepare() {
          return { bind() { return this; }, first: async () => null } as D1PreparedStatement;
        }),
      }), quietDependencies(async () => { throw new Error('Unexpected provider call'); }));
      const label = `${path} ${origin ?? 'no origin'}`;
      assert.equal(response.status, origin === 'https://evil.example' ? 403 : staff ? 401 : 503, label);
      if (origin === 'https://evil.example') {
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), null, label);
        assert.equal((await response.json() as { error: { code: string } }).error.code, 'permission-denied', label);
      } else {
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin ?? '*', label);
        assert.equal(response.headers.get('Access-Control-Allow-Methods'), origin ? 'POST, OPTIONS' : 'GET, POST, OPTIONS', label);
        const allowedHeaders = response.headers.get('Access-Control-Allow-Headers') || '';
        assert.equal(/X-Mi-Note-Session|X-Mons-Ethereum-Session/.test(allowedHeaders), false, label);
        assert.equal(response.headers.get('Retry-After'), staff ? null : '60', label);
        assert.deepEqual(await response.json(), staff
          ? { ok: false, error: { code: 'unauthenticated', message: 'Authentication is required.' } }
          : { ok: false, error: 'commerce-maintenance' }, label);
      }
    }
  }
});

test('request boundary distinguishes staff rejection from authentication infrastructure failure', async () => {
  const token = `mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${'A'.repeat(43)}`;
  const requestFor = () => request('/admin/profile', { wallet: OWNER }, {
    Authorization: `Bearer ${token}`,
    Origin: 'https://mons.shop',
  });
  const rejectedLogs: Record<string, unknown>[] = [];
  const rejected = await handleRequest(requestFor(), env({
    opsDb: d1Database(function prepare() {
      return { bind() { return this; }, first: async () => null } as D1PreparedStatement;
    }),
  }), { ...quietDependencies(fetch), log: (entry) => rejectedLogs.push(entry) });
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.match(rejected.headers.get('Server-Timing') || '', /total;dur=/);
  assert.equal(rejectedLogs.filter((entry) => entry.event === 'shop_api_request').length, 1);

  const unavailableLogs: Record<string, unknown>[] = [];
  const unavailable = await handleRequest(requestFor(), env({
    opsDb: d1Database(function prepare() {
      throw new Error('D1 unavailable');
    }),
  }), { ...quietDependencies(fetch), log: (entry) => unavailableLogs.push(entry) });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {
    ok: false,
    error: {
      code: 'unavailable',
      message: 'Staff authentication is temporarily unavailable.',
    },
  });
  assert.equal(unavailable.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.match(unavailable.headers.get('Server-Timing') || '', /total;dur=/);
  assert.equal(unavailableLogs.filter((entry) => entry.event === 'shop_api_request').length, 1);

  for (const pathname of ['/admin/irl-redeem/finalize', ADMIN_IRL_REDEEM_FINALIZE_STATUS_PATH]) {
    const finalizeUnavailable = await handleRequest(request(pathname, {}, {
      Authorization: `Bearer ${token}`,
      Origin: 'https://mons.shop',
    }), env({
      opsDb: d1Database(function prepare() {
        throw new Error('D1 unavailable');
      }),
    }), quietDependencies(fetch));
    assert.equal(finalizeUnavailable.status, 503);
    assert.deepEqual(await finalizeUnavailable.json(), {
      ok: false,
      error: {
        code: 'unavailable',
        message: 'Staff authentication is temporarily unavailable.',
        recovery: ADMIN_IRL_REDEEM_FINALIZE_RECOVERY,
      },
    });
  }
});

test('receipt claim boundaries distinguish retryable staff outages from invalid credentials', async () => {
  const token = `mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${'A'.repeat(43)}`;
  for (const pathname of [STRIPE_RECEIPT_CLAIM_START_PATH, STRIPE_RECEIPT_CLAIM_STATUS_PATH]) {
    for (const unavailable of [true, false]) {
      const response = await handleRequest(request(pathname, {}, {
        Authorization: `Bearer ${token}`, Origin: 'https://mons.shop',
      }), env({
        opsDb: d1Database(function prepare() {
          if (unavailable) throw new Error('D1 unavailable');
          return { bind() { return this; }, first: async () => null } as D1PreparedStatement;
        }),
      }), quietDependencies(fetch));
      assert.equal(response.status, unavailable ? 503 : 401);
      assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), unavailable ? STRIPE_CHECKOUT_RETRY_SAME_OPERATION : null);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://mons.shop');
      assert.ok(response.headers.get('Access-Control-Expose-Headers')?.includes(STRIPE_CHECKOUT_RETRY_HEADER));
      assert.equal((await response.json() as { error: { code: string } }).error.code, unavailable ? 'unavailable' : 'unauthenticated');
    }
  }
});

test('receipt start retries a commerce authority outage before the handler runs', async () => {
  const response = await handleRequest(request(STRIPE_RECEIPT_CLAIM_START_PATH, {}, {
    Origin: 'https://mons.shop',
  }), env({ commerceDb: d1Database(function prepare() { throw new Error('D1 unavailable'); }) }), quietDependencies(fetch));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), STRIPE_CHECKOUT_RETRY_SAME_OPERATION);
  assert.equal((await response.json() as { error: { code: string } }).error.code, 'unavailable');
});

test('request boundary cancels a stalled staff verification before dispatching the route', async (context) => {
  const errors: unknown[] = [];
  context.mock.method(console, 'error', (entry: unknown) => { errors.push(entry); });
  const controller = new AbortController();
  const logs: Record<string, unknown>[] = [];
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const pendingLookup = new Promise<void>((resolve) => { release = resolve; });
  const opsDb = d1Database(function prepare(query) {
    assert.match(query, /FROM staff_auth_sessions/);
    return {
      bind() { return this; },
      async first() {
        markStarted();
        await pendingLookup;
        return null;
      },
    } as D1PreparedStatement;
  });
  const incoming = new Request('https://api.mons.shop/admin/irl-redeem/finalize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${'A'.repeat(43)}`,
      Origin: 'https://mons.shop',
    },
    signal: controller.signal,
  });
  const responsePromise = handleRequest(incoming, env({
    opsDb,
    commerceDb: d1Database(() => assert.fail('Cancelled request reached commerce')),
  }), { ...quietDependencies(fetch), log: (entry) => logs.push(entry) });
  try {
    await started;
    controller.abort(new Error('client disconnected during staff verification'));
    const response = await responsePromise;
    assert.equal(response.status, 499);
    assert.equal(await response.text(), '');
    assert.equal(logs.find((entry) => entry.event === 'shop_api_request')?.requestCancelled, true);
    assert.deepEqual(errors, []);
  } finally {
    release();
  }
});

test('request boundary sanitizes unexpected failures and survives terminal log failures', async () => {
  let logAttempts = 0;
  const response = await handleRequest(request('/checkout/session', {
    dropId: 'card_nft_binder_devnet',
  }, { Origin: 'https://mons.shop' }), env({
    commerceDb: d1Database(function prepare() {
      throw new Error('sensitive database failure');
    }),
  }), {
    ...quietDependencies(fetch),
    log: () => {
      logAttempts += 1;
      throw new Error('logger failed');
    },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: { code: 'unavailable', message: 'Service is temporarily unavailable.' },
  });
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.match(response.headers.get('Server-Timing') || '', /total;dur=/);
  assert.equal(logAttempts, 1);
});

test('request boundary preserves the Stripe webhook failure envelope', async () => {
  const response = await handleRequest(new Request('https://api.mons.shop/webhooks/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }), env({
    commerceDb: d1Database(function prepare() {
      throw new Error('D1 unavailable');
    }),
  }), quietDependencies(fetch));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    received: true,
    error: 'Stripe webhook processing failed',
  });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.match(response.headers.get('Server-Timing') || '', /total;dur=/);
});

test('request boundary classifies abort-first dependency results as cancellation', async (context) => {
  const consoleErrors: Record<string, unknown>[] = [];
  context.mock.method(console, 'error', (entry: unknown) => {
    consoleErrors.push(entry as Record<string, unknown>);
  });

  for (const outcome of ['normalized', 'thrown'] as const) {
    const controller = new AbortController();
    const logs: Record<string, unknown>[] = [];
    let releaseDependency: (() => void) | undefined;
    let markDependencyStarted: (() => void) | undefined;
    const dependencyStarted = new Promise<void>((resolve) => {
      markDependencyStarted = resolve;
    });
    const dependencyGate = new Promise<void>((resolve) => {
      releaseDependency = resolve;
    });
    const commerceDb = d1Database(function prepare() {
      return {
        async first() {
          markDependencyStarted?.();
          await dependencyGate;
          if (outcome === 'thrown') throw new Error('dependency failed after disconnect');
          return { authority_state: 'paused', revision: 1, documents_revision: 0 };
        },
      } as D1PreparedStatement;
    });
    const incoming = new Request('https://api.mons.shop/checkout/session', {
      method: 'POST',
      signal: controller.signal,
    });
    const responsePromise = handleRequest(
      incoming,
      env({ commerceDb }),
      { ...quietDependencies(fetch), log: (entry) => logs.push(entry) },
    );
    await dependencyStarted;
    controller.abort(new Error('client disconnected'));
    releaseDependency?.();
    const response = await responsePromise;

    assert.equal(response.status, 499);
    assert.equal(await response.text(), '');
    assert.match(response.headers.get('server-timing') || '', /total;dur=/);
    const requestLog = logs.find((entry) => entry.event === 'shop_api_request');
    assert.equal(requestLog?.status, 499);
    assert.equal(requestLog?.requestCancelled, true);
  }

  assert.equal(
    consoleErrors.filter((entry) => entry.event === 'shop_api_unhandled_error').length,
    0,
  );
});

test('request boundary races the complete route and preserves its winner', async (context) => {
  const consoleErrors: Record<string, unknown>[] = [];
  context.mock.method(console, 'error', (entry: unknown) => {
    consoleErrors.push(entry as Record<string, unknown>);
  });

  const abortFirst = new AbortController();
  const abortReason = new Error('client disconnected before route completion');
  let markProviderStarted!: () => void;
  const providerStarted = new Promise<void>((resolve) => { markProviderStarted = resolve; });
  let releaseProvider!: () => void;
  const abortedResponse = handleRequest(
    new Request(request('/notifications/subscribe', { email: 'buyer@example.com' }), {
      signal: abortFirst.signal,
    }),
    env(),
    {
      ...quietDependencies(fetch),
      resendFetch: async () => new Promise<Response>((resolve) => {
        releaseProvider = () => resolve(Response.json({ error: 'late provider failure' }, { status: 422 }));
        markProviderStarted();
      }),
    },
  );
  await providerStarted;
  abortFirst.abort(abortReason);
  releaseProvider();
  const cancelled = await abortedResponse;
  assert.equal(cancelled.status, 499);
  assert.equal(await cancelled.text(), '');
  assert.equal(
    consoleErrors.some((entry) => entry.event === 'shop_api_unhandled_error'),
    false,
  );

  const dispatchFirst = new AbortController();
  const preserved = await handleRequest(
    new Request(request('/notifications/subscribe', { email: 'buyer@example.com' }), {
      signal: dispatchFirst.signal,
    }),
    env(),
    {
      ...quietDependencies(fetch),
      resendFetch: async () => {
        setTimeout(() => dispatchFirst.abort(new Error('late client disconnect')), 0);
        return Response.json({ error: 'provider failure' }, { status: 422 });
      },
    },
  );
  assert.equal(preserved.status, 502);
  assert.deepEqual(await preserved.json(), { ok: false, error: 'provider-unavailable' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(dispatchFirst.signal.aborted, true);
});

test('request boundary keeps an aborted route alive for its cleanup', async () => {
  const controller = new AbortController();
  const deferred = createDeferredWorkCollector();
  let markProviderStarted!: () => void;
  const providerStarted = new Promise<void>((resolve) => { markProviderStarted = resolve; });
  let releaseProvider!: () => void;
  const responsePromise = rawHandleRequest(
    new Request(request('/notifications/subscribe', { email: 'buyer@example.com' }), {
      signal: controller.signal,
    }),
    env(),
    deferred.defer,
    {
      ...quietDependencies(fetch),
      resendFetch: async () => new Promise<Response>((resolve) => {
        releaseProvider = () => resolve(Response.json({ id: 'contact-1' }));
        markProviderStarted();
      }),
    },
  );

  await providerStarted;
  controller.abort(new Error('client disconnected'));
  const response = await responsePromise;
  assert.equal(response.status, 499);
  assert.equal(deferred.promises.length, 1);

  releaseProvider();
  await deferred.drain();
});

test('request boundary converts a successful resolved result after disconnect to 499', async () => {
  const controller = new AbortController();
  const reason = new Error('client disconnected');
  const logs: Record<string, unknown>[] = [];
  controller.abort(reason);
  const response = await handleRequest(
    new Request('https://api.mons.shop/health', { signal: controller.signal }),
    env(),
    { ...quietDependencies(fetch), log: (entry) => logs.push(entry) },
  );

  assert.equal(response.status, 499);
  assert.equal(await response.text(), '');
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  const requestLog = logs.find((entry) => entry.event === 'shop_api_request');
  assert.equal(requestLog?.status, 499);
  assert.equal(requestLog?.requestCancelled, true);
});

test('client cancellation aborts stalled inventory providers and returns 499', async (context) => {
  const controller = new AbortController();
  const reason = new Error('client disconnected');
  const logs: Record<string, unknown>[] = [];
  const consoleErrors: Record<string, unknown>[] = [];
  const providerSignals: AbortSignal[] = [];
  let markProviderStarted: (() => void) | undefined;
  const providerStarted = new Promise<void>((resolve) => {
    markProviderStarted = resolve;
  });
  context.mock.method(console, 'error', (entry: unknown) => {
    consoleErrors.push(entry as Record<string, unknown>);
  });
  const stalledProvider: ProviderFetch = async (_input, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    providerSignals.push(signal);
    markProviderStarted?.();
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  };
  const incoming = new Request(request('/inventory'), { signal: controller.signal });
  const responsePromise = handleRequest(incoming, env(), {
    ...quietDependencies(stalledProvider),
    log: (entry) => logs.push(entry),
    providerAttemptTimeoutMs: 250,
    providerTimeoutMs: 250,
  });

  await providerStarted;
  controller.abort(reason);
  const response = await responsePromise;

  assert.ok(providerSignals.length > 0);
  assert.equal(providerSignals.every((signal) => signal.aborted), true);
  assert.equal(providerSignals.every((signal) => signal.reason === reason), true);
  assert.equal(response.status, 499);
  assert.equal(await response.text(), '');
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  const requestLog = logs.find((entry) => entry.event === 'shop_api_request');
  assert.equal(requestLog?.status, 499);
  assert.equal(requestLog?.requestCancelled, true);
  assert.equal(
    consoleErrors.some((entry) => entry.event === 'shop_api_unhandled_error'),
    false,
  );
});

test('client abort wins when it precedes an RPC transport failure', async () => {
  const controller = new AbortController();
  const reason = new Error('client disconnected');
  const providerFailure = new Error('provider failed first');
  const provider: ProviderFetch = async () => {
    controller.abort(reason);
    throw providerFailure;
  };
  const response = await handleRequest(
    new Request(rpcRequest(
      '/rpc/mainnet-beta',
      rpcBody('sendTransaction', [TRANSACTION, {
        encoding: 'base64',
        preflightCommitment: 'confirmed',
        maxRetries: 3,
      }], 'race'),
    ), { signal: controller.signal }),
    env(),
    quietDependencies(provider),
  );

  assert.equal(response.status, 499);
  assert.equal(await response.text(), '');
});

test('a settled Helius HTTP failure remains definitive after a later client abort', async () => {
  const controller = new AbortController();
  const reason = new Error('late client disconnect');
  let cancelledBodies = 0;
  const provider: ProviderFetch = async () => new Response(new ReadableStream<Uint8Array>({
    cancel() {
      cancelledBodies += 1;
    },
  }), { status: 400 });
  const response = await handleRequest(
    new Request(request('/inventory'), { signal: controller.signal }),
    env(),
    quietDependencies(provider),
  );

  assert.ok(cancelledBodies > 0);
  controller.abort(reason);
  assert.equal(controller.signal.reason, reason);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
});

test('a server deadline that wins before a client abort remains 504', async () => {
  const controller = new AbortController();
  const provider: ProviderFetch = async (_input, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => {
        const reason = signal.reason;
        reject(reason);
        setTimeout(() => controller.abort(new Error('late client disconnect')), 0);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  };
  const response = await handleRequest(
    new Request(request('/inventory'), { signal: controller.signal }),
    env(),
    {
      ...quietDependencies(provider),
      providerAttemptTimeoutMs: 250,
      providerTimeoutMs: 5,
    },
  );
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { ok: false, error: 'provider-timeout' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.signal.aborted, true);
});

const NOTIFICATION_JOB = createNotificationEmailJobV1({
  jobId: '123e4567-e89b-42d3-a456-426614174000',
  kind: 'buyer_order_received',
  idempotencyKey: 'card_nft_2:123:order_received',
  recipients: ['buyer@example.com'],
  subject: 'Subject',
  text: 'Text',
  html: '<p>HTML</p>',
  context: { dropId: 'card_nft_2', deliveryId: 123 },
});

async function notificationEnqueueRequest(
  body: unknown = NOTIFICATION_JOB,
  secret = 'notification-enqueue-test-secret',
  timestamp = notificationEnqueueTimestamp(),
): Promise<Request> {
  const requestBody = JSON.stringify(body);
  return new Request(`https://api.mons.shop${NOTIFICATION_ENQUEUE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [NOTIFICATION_ENQUEUE_TIMESTAMP_HEADER]: timestamp,
      [NOTIFICATION_ENQUEUE_SIGNATURE_HEADER]: await signNotificationEnqueueRequest({
        secret,
        timestamp,
        body: requestBody,
      }),
    },
    body: requestBody,
  });
}

function request(pathname: string, body: unknown = { owner: OWNER }, headers: Record<string, string> = {}): Request {
  const publicOrigin: Record<string, string> = pathname === '/inventory' ||
    pathname === '/pending-open-boxes' ||
    pathname === '/notifications/subscribe'
    ? { Origin: 'https://mons.shop' }
    : {};
  return new Request(`https://api.mons.shop${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.8',
      ...publicOrigin,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function rpcRequest(
  pathname: '/rpc/mainnet-beta' | '/rpc/devnet',
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return request(pathname, body, { Origin: 'https://mons.shop', ...headers });
}

function rpcBody(method: string, params: unknown[], id: string | number = 1) {
  return { jsonrpc: '2.0', id, method, params };
}

function rpcResult(id: string | number, result: unknown, init?: ResponseInit): Response {
  return Response.json({ jsonrpc: '2.0', id, result }, init);
}

function rpcError(id: string | number, code: number, message: string, init?: ResponseInit): Response {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, init);
}

function rpcCursorSearchResult(
  body: any,
  items: unknown[],
  pagination: { cursor?: string; limit?: number; total?: number; grandTotal?: number } = {},
): Response {
  const requestedCursor = body.params?.cursor;
  const pageItems = requestedCursor ? [] : items;
  const cursor = pageItems.length
    ? pagination.cursor ?? `cursor-${body.params?.grouping?.[1] || 'wallet'}`
    : undefined;
  return rpcResult(body.id, {
    limit: pagination.limit ?? body.params?.limit ?? 250,
    total: pagination.total ?? items.length,
    ...(pagination.grandTotal === undefined ? {} : { grand_total: pagination.grandTotal }),
    ...(cursor ? { cursor } : {}),
    items: pageItems,
  });
}

function quietDependencies(providerFetch: ProviderFetch) {
  return {
    providerFetch,
    randomUint32: () => 0,
    sleep: async () => undefined,
    log: () => undefined,
  };
}

function cardAsset(id: string, packId: number) {
  return {
    id: assetId(id),
    interface: 'MplCoreAsset',
    burnt: false,
    grouping: [{ group_key: 'collection', group_value: CARD_COLLECTION }],
    content: {
      json_uri: `https://cdn.lil.org/nft/card_nft_2/json/b${packId}.json`,
      metadata: {
        name: `pack ${packId}`,
        attributes: [{ trait_type: 'serial', value: packId }],
      },
      links: { image: `https://cdn.lil.org/nft/card_nft_2/images/b${packId}.webp` },
    },
  };
}

function unknownAsset(id: string, collection: string) {
  return {
    id: assetId(id),
    interface: 'MplCoreAsset',
    burnt: false,
    grouping: [{ group_key: 'collection', group_value: collection }],
    content: { metadata: { name: id } },
  };
}

function fullWalletPage(body: { id: string; params: { limit: number } }, first?: unknown) {
  return rpcResult(body.id, {
    limit: body.params.limit, cursor: 'wallet-next',
    items: Array.from({ length: body.params.limit }, (_, index) =>
      index === 0 && first ? first : unknownAsset(`wallet-unrelated-${index}`, OWNER)),
  });
}

function assetId(label: string): string {
  try {
    if (bs58.decode(label).length === 32) return label;
  } catch {}
  const bytes = new Uint8Array(32);
  for (let index = 0; index < label.length; index += 1) {
    bytes[index % bytes.length] = (bytes[index % bytes.length] + label.charCodeAt(index) + index) & 0xff;
  }
  bytes[31] ||= 1;
  return bs58.encode(bytes);
}

test('health, routing, methods, CORS, and no-store headers are stable', async () => {
  const health = await handleRequest(new Request('https://api.mons.shop/health'), env(), quietDependencies(fetch));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.match(health.headers.get('cache-control') || '', /no-store/);
  assert.match(health.headers.get('server-timing') || '', /total;dur=/);

  const cors = await handleRequest(new Request('https://api.mons.shop/inventory', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(cors.headers.get('vary'), 'Origin');
  assert.match(cors.headers.get('cache-control') || '', /no-store/);

  const notificationCors = await handleRequest(new Request('https://api.mons.shop/notifications/subscribe', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(notificationCors.status, 204);
  assert.equal(notificationCors.headers.get('access-control-allow-origin'), 'https://mons.shop');

  const notificationMethod = await handleRequest(new Request('https://api.mons.shop/notifications/subscribe', {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(notificationMethod.status, 405);
  assert.equal(notificationMethod.headers.get('allow'), 'POST, OPTIONS');

  const method = await handleRequest(new Request('https://api.mons.shop/inventory', {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(method.status, 405);
  assert.deepEqual(await method.json(), { ok: false, error: 'method-not-allowed' });

  const missing = await handleRequest(new Request('https://api.mons.shop/missing'), env(), quietDependencies(fetch));
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { ok: false, error: 'not-found' });

  const logs: Record<string, unknown>[] = [];
  await handleRequest(new Request(`https://api.mons.shop/${OWNER}`), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(logs[0]?.route, 'not-found');
  assert.equal(JSON.stringify(logs).includes(OWNER), false);
});

test('profile routes enforce restricted CORS, bearer authentication, and stable route logs', async () => {
  const allowedPreflight = await handleRequest(new Request('https://api.mons.shop/profile/state', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(allowedPreflight.status, 204);
  assert.equal(allowedPreflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(allowedPreflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');
  assert.equal(allowedPreflight.headers.get('access-control-expose-headers'), `${STRIPE_CHECKOUT_RETRY_HEADER}, Retry-After`);
  assert.equal(allowedPreflight.headers.get('vary'), 'Origin');

  const deniedPreflight = await handleRequest(new Request('https://api.mons.shop/admin/profile', {
    method: 'OPTIONS',
    headers: { Origin: 'https://untrusted.example' },
  }), env(), quietDependencies(fetch));
  assert.equal(deniedPreflight.status, 403);
  assert.equal((await deniedPreflight.json() as { error: { code: string } }).error.code, 'permission-denied');

  for (const pathname of ['/admin/profile', '/fulfillment/orders']) {
    const staffPreflight = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://mons.shop' },
    }), env(), quietDependencies(fetch));
    assert.equal(staffPreflight.status, 204);
    assert.equal(staffPreflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  }

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request('/profile/state', {}, {
    Origin: 'https://mons.shop',
  }), env(), { ...quietDependencies(fetch), log: (entry) => logs.push(entry) });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, '/profile/state');
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(JSON.stringify(logs).includes('anonymous'), false);

  const authPreflight = await handleRequest(new Request('https://api.mons.shop/auth/solana', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(authPreflight.status, 204);
  assert.equal(authPreflight.headers.get('access-control-allow-origin'), 'https://mons.shop');

  const missingAuthOrigin = await handleRequest(request('/auth/solana', {
    wallet: OWNER,
    message: 'message',
    signature: Array(64).fill(0),
  }), env(), quietDependencies(fetch));
  assert.equal(missingAuthOrigin.status, 403);

  const lifecycleLogs: Record<string, unknown>[] = [];
  const unauthenticatedReconcile = await handleRequest(request('/profile/reconcile', {}, {
    Origin: 'https://mons.shop',
  }), env(), { ...quietDependencies(fetch), log: (entry) => lifecycleLogs.push(entry) });
  assert.equal(unauthenticatedReconcile.status, 401);
  assert.equal((await unauthenticatedReconcile.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(lifecycleLogs[0]?.route, '/profile/reconcile');
  assert.equal(lifecycleLogs[0]?.profileAuthOutcome, 'rejected');

  let upstreamCalls = 0;
  const deniedOrigin = await handleRequest(request('/profile/shipments', { ownerWallet: OWNER }, {
    Authorization: 'Bearer private-token',
    Origin: 'https://untrusted.example',
  }), env(), {
    ...quietDependencies(async () => {
      upstreamCalls += 1;
      return Response.json({});
    }),
  });
  assert.equal(deniedOrigin.status, 403);
  assert.equal(upstreamCalls, 0);
  assert.equal(JSON.stringify(await deniedOrigin.json()).includes('private-token'), false);
});

test('staff-only path policy covers current and future admin and fulfillment routes', async () => {
  for (const pathname of [
    '/admin/profile',
    '/admin/irl-redeem/prepare',
    '/admin/future',
    '/fulfillment/orders',
    '/fulfillment/order-status',
    '/fulfillment/future',
  ]) assert.equal(isStaffOnlyApiPath(pathname), true, pathname);
  for (const pathname of ['/admin', '/fulfillment', '/profile/state', '/staff/auth/session']) {
    assert.equal(isStaffOnlyApiPath(pathname), false, pathname);
  }
  const future = await handleRequest(request('/admin/future', {}, {
    Authorization: 'Bearer auth-token',
    Origin: 'https://mons.shop',
  }), env(), quietDependencies(fetch));
  assert.equal(future.status, 401);
  assert.equal((await future.json() as { error: { code: string } }).error.code, 'unauthenticated');
});

test('staff auth preflight accepts only dedicated staff origins', async () => {
  const denied = await handleRequest(new Request('https://api.mons.shop/staff/auth/challenge', {
    method: 'OPTIONS',
    headers: { Origin: 'https://deadbeef-mons-shop.lil-org.workers.dev' },
  }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const candidateOrigin = 'https://candidate-mons-shop.lil-org.workers.dev';
  const allowed = await handleRequest(new Request('https://api.mons.shop/staff/auth/challenge', {
    method: 'OPTIONS',
    headers: { Origin: candidateOrigin },
  }), env(), quietDependencies(fetch));
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), candidateOrigin);
});

test('checkout route enforces restricted CORS, bearer authentication, methods, and stable logging', async () => {
  const logs: Record<string, unknown>[] = [];
  const allowedPreflight = await handleRequest(new Request('https://api.mons.shop/checkout/session', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(allowedPreflight.status, 204);
  assert.equal(allowedPreflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(allowedPreflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request, X-Mons-DMX-Unit-Amount-Cents, X-Mons-DMX-Guest-Subject');
  assert.equal(allowedPreflight.headers.get('access-control-expose-headers'), `${STRIPE_CHECKOUT_RETRY_HEADER}, Retry-After`);

  const deniedPreflight = await handleRequest(new Request('https://api.mons.shop/checkout/session', {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example' },
  }), env(), quietDependencies(fetch));
  assert.equal(deniedPreflight.status, 403);

  const unauthenticated = await handleRequest(request('/checkout/session', {
    dropId: 'card_nft_binder_devnet',
  }, { Origin: 'https://mons.shop' }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), {
    ok: false,
    error: { code: 'unauthenticated', message: 'Authentication is required.' },
  });
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');

  const wrongMethod = await handleRequest(new Request('https://api.mons.shop/checkout/session', {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
  assert.ok(logs.some((entry) =>
    entry.event === 'shop_api_request' &&
    entry.route === '/checkout/session' &&
    entry.profileAuthOutcome === 'rejected'));
});

test('IRL claim route enforces restricted CORS, bearer authentication, methods, and stable logging', async () => {
  const preflight = await handleRequest(new Request('https://api.mons.shop/claims/irl/prepare', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request('/claims/irl/prepare', {
    owner: OWNER,
    code: '0000000000',
  }, { Origin: 'https://mons.shop' }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, '/claims/irl/prepare');
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(JSON.stringify(logs).includes('0000000000'), false);

  const denied = await handleRequest(request('/claims/irl/prepare', {
    owner: OWNER,
    code: '0000000000',
  }, { Origin: 'https://evil.example' }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const wrongMethod = await handleRequest(new Request('https://api.mons.shop/claims/irl/prepare', {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
});

test('retired synchronous receipt claim route returns not found without provider work', async () => {
  const response = await handleRequest(request('/receipts/stripe/claim', {
    code: 'ABCDEF-1234567890', recipient: OWNER,
  }, { Origin: 'https://mons.shop' }), env(), quietDependencies(async () => {
    assert.fail('Retired receipt claims must not call providers');
  }));
  assert.equal(response.status, 404);
});

test('Stripe receipt claim route enforces restricted CORS, bearer authentication, methods, and safe logging', async () => {
  const pathname = '/receipts/stripe/claim/start';
  const code = 'ABCDEF-1234567890';
  const preflight = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request(pathname, {
    code,
    recipient: OWNER,
  }, { Origin: 'https://mons.shop' }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, pathname);
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(logs[0]?.stripeReceiptClaimOutcome, 'unauthenticated');
  assert.equal(JSON.stringify(logs).includes(code), false);
  assert.equal(JSON.stringify(logs).includes(OWNER), false);

  const denied = await handleRequest(request(pathname, {
    code,
    recipient: OWNER,
  }, { Origin: 'https://evil.example' }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const wrongMethod = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
});

test('receipt transfer route enforces restricted CORS, bearer authentication, methods, and stable logging', async () => {
  const preflight = await handleRequest(new Request('https://api.mons.shop/receipts/transfer/prepare', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request('/receipts/transfer/prepare', {
    owner: OWNER,
    dropId: 'card_nft_2',
    receiptAssetId: OWNER,
    destination: '11111111111111111111111111111112',
  }, { Origin: 'https://mons.shop' }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, '/receipts/transfer/prepare');
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(JSON.stringify(logs).includes(OWNER), false);

  const denied = await handleRequest(request('/receipts/transfer/prepare', {
    owner: OWNER,
    dropId: 'card_nft_2',
    receiptAssetId: OWNER,
    destination: '11111111111111111111111111111112',
  }, { Origin: 'https://evil.example' }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const wrongMethod = await handleRequest(new Request('https://api.mons.shop/receipts/transfer/prepare', {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
});

test('delivery preparation route enforces restricted CORS, bearer authentication, methods, and stable logging', async () => {
  const pathname = '/delivery/prepare';
  const body = {
    owner: OWNER,
    dropId: 'card_nft_2',
    itemIds: [CARD_COLLECTION],
    addressId: 'AbCdEfGhIjKlMnOpQrSt',
  };
  const preflight = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request(pathname, body, {
    Origin: 'https://mons.shop',
  }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, pathname);
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(JSON.stringify(logs).includes(OWNER), false);
  assert.equal(JSON.stringify(logs).includes(CARD_COLLECTION), false);

  const denied = await handleRequest(request(pathname, body, {
    Origin: 'https://evil.example',
  }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const wrongMethod = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
});

test('Admin IRL preparation route enforces restricted CORS, bearer authentication, methods, and stable logging', async () => {
  const pathname = '/admin/irl-redeem/prepare';
  const body = {
    owner: OWNER,
    dropId: 'card_nft_2',
    itemIds: [CARD_COLLECTION],
  };
  const preflight = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request(pathname, body, {
    Origin: 'https://mons.shop',
  }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, pathname);
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(logs[0]?.adminIrlRedeemPrepareDropId, undefined);
  assert.equal(logs[0]?.adminIrlRedeemPrepareItemCount, undefined);
  assert.equal(JSON.stringify(logs).includes(OWNER), false);
  assert.equal(JSON.stringify(logs).includes(CARD_COLLECTION), false);

  const denied = await handleRequest(request(pathname, body, {
    Origin: 'https://evil.example',
  }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const wrongMethod = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 401);
  assert.equal(wrongMethod.headers.get('allow'), null);
});

test('Admin IRL finalization route enforces restricted CORS, bearer authentication, methods, and safe logging', async () => {
  const pathname = '/admin/irl-redeem/finalize';
  const body = {
    requestId: 'AbCdEfGhIjKlMnOpQrSt',
    dropId: 'card_nft_2',
    transferSignature: '1'.repeat(64),
  };
  const preflight = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request(pathname, body, {
    Origin: 'https://mons.shop',
  }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, pathname);
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(logs[0]?.adminIrlRedeemFinalizeDropId, undefined);
  assert.equal(logs[0]?.adminIrlRedeemFinalizeOutcome, undefined);
  assert.equal(JSON.stringify(logs).includes(body.requestId), false);
  assert.equal(JSON.stringify(logs).includes(body.transferSignature), false);

  const denied = await handleRequest(request(pathname, body, {
    Origin: 'https://evil.example',
  }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const wrongMethod = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 401);
  assert.equal(wrongMethod.headers.get('allow'), null);
});

test('reveal route enforces restricted CORS, bearer authentication, methods, and stable logging', async () => {
  const pathname = '/boxes/reveal';
  const body = {
    owner: OWNER,
    boxAssetId: CARD_COLLECTION,
    dropId: 'clear_cards_devnet_v2',
  };
  const preflight = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request(pathname, body, {
    Origin: 'https://mons.shop',
  }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, pathname);
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');
  assert.equal(logs[0]?.revealDropId, 'clear_cards_devnet_v2');
  assert.equal(logs[0]?.revealBoxAssetId, CARD_COLLECTION);
  assert.equal(JSON.stringify(logs).includes('auth-token'), false);

  const denied = await handleRequest(request(pathname, body, {
    Origin: 'https://evil.example',
  }), env(), quietDependencies(fetch));
  assert.equal(denied.status, 403);

  const wrongMethod = await handleRequest(new Request(`https://api.mons.shop${pathname}`, {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
});

test('profile write routes use restricted CORS, bearer authentication, and stable route logs', async () => {
  const preflight = await handleRequest(new Request('https://api.mons.shop/profile/addresses', {
    method: 'OPTIONS',
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(fetch));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Mons-CSRF, X-Mons-Checkout-Operation-Id, X-Mons-Receipt-Claim-Request');

  const logs: Record<string, unknown>[] = [];
  const unauthenticated = await handleRequest(request('/profile/addresses', {
    encrypted: 'cipher',
    country: 'US',
    hint: 'hint',
  }, { Origin: 'https://mons.shop' }), env(), {
    ...quietDependencies(fetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json() as { error: { code: string } }).error.code, 'unauthenticated');
  assert.equal(unauthenticated.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal(logs[0]?.route, '/profile/addresses');
  assert.equal(logs[0]?.profileAuthOutcome, 'rejected');

  for (const [pathname, body] of [
    ['/fulfillment/order-address', { dropId: 'card_nft_2', deliveryId: 7, full: 'address' }],
    ['/fulfillment/shipstation-label', { dropId: 'card_nft_2', deliveryId: 7 }],
    ['/fulfillment/shipstation-label-purchase', {
      dropId: 'card_nft_2',
      deliveryId: 7,
      rateId: 'rate-1',
      expectedTotal: { currency: 'usd', amount: 12 },
      requestId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    }],
    ['/fulfillment/shipstation-label-void', {
      dropId: 'card_nft_2',
      deliveryId: 7,
      labelId: 'se-label',
    }],
    ['/fulfillment/shipstation-rates', { dropId: 'card_nft_2', deliveryId: 7 }],
    ['/fulfillment/shipstation-shipment', { dropId: 'card_nft_2', deliveryId: 7 }],
  ] as const) {
    const routeLogs: Record<string, unknown>[] = [];
    const response = await handleRequest(request(pathname, body, { Origin: 'https://mons.shop' }), env(), {
      ...quietDependencies(fetch),
      log: (entry) => routeLogs.push(entry),
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://mons.shop');
    assert.equal(routeLogs[0]?.route, pathname);
    assert.equal(routeLogs[0]?.profileAuthOutcome, 'rejected');
  }

  const method = await handleRequest(new Request('https://api.mons.shop/fulfillment/order-status'), env(), quietDependencies(fetch));
  assert.equal(method.status, 401);
  assert.equal(method.headers.get('allow'), null);
  assert.equal((await method.json() as { error: { code: string } }).error.code, 'unauthenticated');
});

test('pack-status route reads every supported drop from D1 only', async () => {
  for (const [dropId, cardsPerPack] of [
    ['card_nft_2', 3],
    ['poncho_drifella', 1],
    ['little_swag_boxes', 3],
  ] as const) {
    const logs: Record<string, unknown>[] = [];
    let providerCalls = 0;
    const response = await handleRequest(
      new Request(`https://api.mons.shop/pack-status/${dropId}`),
      env({ dataDb: packStatusD1({
        drop_id: dropId,
        version: 1,
        total_initial_supply: 10,
        total_cards: 10 * cardsPerPack,
        cards_per_pack: cardsPerPack,
        unsealed_online: 2,
        redeemed_irl_normal: 1,
        redeemed_irl_stripe: 2,
        redeemed_unsealed_cards: 1,
        rebuilt_at_ms: 100,
        updated_at_ms: 200,
      }) }),
      {
        ...quietDependencies(async () => {
          providerCalls += 1;
          throw new Error('pack-status must not call a provider');
        }),
        log: (entry) => logs.push(entry),
      },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-mons-pack-status-source'), null);
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    assert.match(response.headers.get('server-timing') || '', /provider;dur=/);
    const payload = await response.json() as { ok: boolean; packStatus: { dropId: string; cardsPerPack: number } };
    assert.equal(payload.ok, true);
    assert.equal(payload.packStatus.dropId, dropId);
    assert.equal(payload.packStatus.cardsPerPack, cardsPerPack);
    assert.equal(providerCalls, 0);
    assert.equal(logs[0]?.route, '/pack-status/:dropId');
    assert.equal(logs[0]?.dropId, dropId);
    assert.equal(logs[0]?.providerCacheStatus, undefined);
    assert.equal(logs[0]?.upstreamCalls, 0);
  }
});

test('pack-status reads the current summary in one D1 query per request without using the cache', async (context) => {
  const database = new DatabaseSync(':memory:');
  context.after(() => database.close());
  database.exec(readFileSync(new URL('../migrations/0001_current_schema.sql', import.meta.url), 'utf8'));
  database.exec(`INSERT INTO pack_status (
    drop_id, version, total_initial_supply, total_cards, cards_per_pack, unsealed_online,
    redeemed_irl_normal, redeemed_irl_stripe, redeemed_unsealed_cards, updated_at_ms
  ) VALUES ('card_nft_2', 1, 10, 30, 3, 2, 1, 2, 1, 200)`);
  let reads = 0;
  const requestEnv = env({ dataDb: sqliteD1Database(database, () => { reads += 1; }) });
  const cache = { match: context.mock.fn(async () => undefined), put: context.mock.fn(async () => undefined) };
  const read = () => handleRequest(
    new Request('https://api.mons.shop/pack-status/card_nft_2'),
    requestEnv,
    { ...quietDependencies(fetch), cache },
  );
  const first = await read();
  assert.equal(reads, 1);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-mons-pack-status-source'), null);
  assert.deepEqual(await first.json(), {
    ok: true,
    packStatus: {
      dropId: 'card_nft_2',
      total: 30,
      totalInitialSupply: 10,
      totalCards: 30,
      cardsPerPack: 3,
      unsealedOnline: 2,
      unsealedCards: 6,
      redeemedIrl: 3,
      redeemedIrlNormal: 1,
      redeemedIrlStripe: 2,
      redeemedUnsealedCards: 1,
      redeemedCards: 10,
      items: [
        { key: 'unsealed', label: 'Unpacked', amount: 6, percentage: 20 },
        { key: 'redeemed', label: 'Redeemed', amount: 10, percentage: 33.33 },
        { key: 'total', label: 'Total', amount: 30, percentage: 100 },
      ],
    },
  });
  database.exec("UPDATE pack_status SET unsealed_online = 3 WHERE drop_id = 'card_nft_2'");
  const second = await read();
  assert.equal(second.status, 200);
  assert.equal((await second.json() as { packStatus: { unsealedCards: number } }).packStatus.unsealedCards, 9);
  assert.equal(reads, 2);
  assert.equal(cache.match.mock.callCount(), 0);
  assert.equal(cache.put.mock.callCount(), 0);
});

test('early route exits retain matched-route log fields', async () => {
  for (const request of [
    new Request('https://api.mons.shop/inventory', {
      method: 'OPTIONS',
      headers: { Origin: 'https://mons.shop' },
    }),
    new Request('https://api.mons.shop/inventory', {
      headers: { Origin: 'https://mons.shop' },
    }),
  ]) {
    const logs: Record<string, unknown>[] = [];
    await handleRequest(request, env(), {
      ...quietDependencies(fetch),
      log: (entry) => logs.push(entry),
    });
    assert.deepEqual({
      expectedAssetIds: logs[0]?.expectedAssetIds,
      expectedAssetRecoveryFailures: logs[0]?.expectedAssetRecoveryFailures,
      expectedAssetResolved: logs[0]?.expectedAssetResolved,
    }, {
      expectedAssetIds: 0,
      expectedAssetRecoveryFailures: 0,
      expectedAssetResolved: 0,
    });
  }

  for (const request of [
    new Request('https://api.mons.shop/pack-status/card_nft_2', { method: 'OPTIONS' }),
    new Request('https://api.mons.shop/pack-status/card_nft_2', { method: 'POST' }),
  ]) {
    const logs: Record<string, unknown>[] = [];
    await handleRequest(request, env(), {
      ...quietDependencies(fetch),
      log: (entry) => logs.push(entry),
    });
    assert.equal(logs[0]?.dropId, 'card_nft_2');
  }
});

test('pack-status route fails closed on missing or invalid D1 state', async () => {
  const cases: Array<{ label: string; dataDb: D1Database }> = [
    { label: 'missing binding', dataDb: {} as D1Database },
    { label: 'missing summary', dataDb: packStatusD1(null) },
    { label: 'malformed summary', dataDb: packStatusD1({ drop_id: 'card_nft_2', version: 1 }) },
    { label: 'query failure', dataDb: d1Database(() => { throw new Error('d1 unavailable'); }) },
  ];
  for (const { label, dataDb } of cases) {
    const logs: Record<string, unknown>[] = [];
    const response = await handleRequest(
      new Request('https://api.mons.shop/pack-status/card_nft_2'),
      env({ dataDb }),
      { ...quietDependencies(fetch), log: (entry) => logs.push(entry) },
    );
    assert.equal(response.status, 502, label);
    assert.equal(response.headers.get('x-mons-pack-status-source'), null, label);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' }, label);
    assert.equal(logs.some((entry) => entry.event === 'pack_status_d1_unavailable'), true, label);
    assert.equal(Object.hasOwn(logs.at(-1) || {}, 'packStatusSource'), false, label);
    assert.equal(logs.at(-1)?.upstreamCalls, 0, label);
  }
});

test('pack-status route enforces allowlisted paths, methods, and CORS', async () => {
  const dependencies = quietDependencies(fetch);
  for (const pathname of [
    '/pack-status',
    '/pack-status/unknown',
    '/pack-status/card_nft_2/extra',
    '/pack-status/%63ard_nft_2',
  ]) {
    const response = await handleRequest(new Request(`https://api.mons.shop${pathname}`), env(), dependencies);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid-request' });
  }
  const method = await handleRequest(new Request('https://api.mons.shop/pack-status/card_nft_2', {
    method: 'POST',
  }), env(), dependencies);
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'GET, OPTIONS');
  const cors = await handleRequest(new Request('https://api.mons.shop/pack-status/card_nft_2', {
    method: 'OPTIONS',
  }), env(), dependencies);
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get('access-control-allow-origin'), '*');
  assert.match(cors.headers.get('cache-control') || '', /no-store/);
});

test('notification subscription normalizes email and calls Resend without exposing credentials', async () => {
  const calls: Array<{ input: string; init?: RequestInit }> = [];
  const logs: Record<string, unknown>[] = [];
  const response = await handleRequest(
    request('/notifications/subscribe', { email: ' Buyer@Example.COM ' }),
    env({ resendContactsApiKey: 'resend-secret-value' }),
    {
      ...quietDependencies(fetch),
      log: (entry) => logs.push(entry),
      resendFetch: async (input, init) => {
        calls.push({ input: String(input), init });
        return Response.json({ object: 'contact', id: 'contact-1' });
      },
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { subscribed: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.input, 'https://api.resend.com/contacts');
  assert.equal(calls[0]?.init?.method, 'POST');
  assert.equal(new Headers(calls[0]?.init?.headers).get('authorization'), 'Bearer resend-secret-value');
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    email: 'buyer@example.com',
    unsubscribed: false,
  });
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes('buyer@example.com'), false);
  assert.equal(serializedLogs.includes('resend-secret-value'), false);
  assert.equal(logs[0]?.route, '/notifications/subscribe');
  assert.equal(logs[0]?.upstreamCalls, 1);
});

test('notification subscription validates exact bounded JSON before calling Resend', async () => {
  let calls = 0;
  const dependencies = {
    ...quietDependencies(fetch),
    resendFetch: async () => {
      calls += 1;
      return Response.json({ id: 'unexpected' });
    },
  };
  for (const invalidRequest of [
    new Request('https://api.mons.shop/notifications/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'CF-Connecting-IP': '203.0.113.8',
        Origin: 'https://mons.shop',
      },
      body: JSON.stringify({ email: 'buyer@example.com' }),
    }),
    request('/notifications/subscribe', { email: 'buyer@example.com', extra: true }),
    request('/notifications/subscribe', { email: 42 }),
    new Request('https://api.mons.shop/notifications/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.8',
        Origin: 'https://mons.shop',
      },
      body: '{',
    }),
    new Request('https://api.mons.shop/notifications/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.8',
        Origin: 'https://mons.shop',
      },
      body: JSON.stringify({ email: `${'a'.repeat(1024)}@example.com` }),
    }),
  ]) {
    const response = await handleRequest(invalidRequest, env(), dependencies);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid-request' });
  }
  const invalidEmail = await handleRequest(
    request('/notifications/subscribe', { email: 'not an email' }),
    env(),
    dependencies,
  );
  assert.equal(invalidEmail.status, 400);
  assert.deepEqual(await invalidEmail.json(), { ok: false, error: 'invalid-email' });
  assert.equal(calls, 0);
});

test('notification subscription treats Resend conflicts as idempotent success', async () => {
  for (const providerResponse of [
    Response.json({ name: 'contact_already_exists' }, { status: 409 }),
    Response.json({ name: 'duplicate_contact' }, { status: 400 }),
  ]) {
    const response = await handleRequest(
      request('/notifications/subscribe', { email: 'buyer@example.com' }),
      env(),
      {
        ...quietDependencies(fetch),
        resendFetch: async () => providerResponse,
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { subscribed: true });
  }
});

test('drop notification signups add the normalized contact to the configured segment', async () => {
  for (const contactResponse of [
    () => Response.json({ object: 'contact', id: 'contact-1' }),
    () => Response.json({ name: 'contact_already_exists' }, { status: 409 }),
    () => Response.json({ name: 'duplicate_contact' }, { status: 400 }),
  ]) {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const logs: Record<string, unknown>[] = [];
    const response = await handleRequest(
      request('/notifications/subscribe', { email: ' Buyer+111k@Example.COM ', dropFamily: '111k' }),
      env({ resendDropSegmentIds: { '111k': 'segment-111k' } }),
      {
        ...quietDependencies(fetch),
        log: (entry) => logs.push(entry),
        resendFetch: async (input, init) => {
          calls.push({ input: String(input), init });
          return calls.length === 1 ? contactResponse() : Response.json({ id: 'segment-111k' });
        },
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { subscribed: true });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.input, 'https://api.resend.com/contacts');
    assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
      email: 'buyer+111k@example.com', unsubscribed: false,
    });
    assert.equal(calls[1]?.input, 'https://api.resend.com/contacts/buyer%2B111k%40example.com/segments/segment-111k');
    assert.equal(calls[1]?.init?.method, 'POST');
    assert.equal(calls[1]?.init?.body, undefined);
    assert.equal(calls[1]?.init?.signal, calls[0]?.init?.signal);
    assert.equal(logs.at(-1)?.upstreamCalls, 2);
    assert.doesNotMatch(JSON.stringify(logs), /buyer|resend-test-key|segment-111k/);
  }
});

test('drop notification signups can repeat and join another family after a partial failure', async () => {
  let contactExists = false;
  let failSegment = true;
  const memberships = new Set<string>();
  const dependencies = {
    ...quietDependencies(fetch),
    resendFetch: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://api.resend.com/contacts') {
        const response = contactExists
          ? Response.json({ name: 'duplicate_contact' }, { status: 400 })
          : Response.json({ id: 'contact-1' });
        contactExists = true;
        return response;
      }
      if (failSegment) {
        failSegment = false;
        return Response.json({ message: 'temporary private failure' }, { status: 503 });
      }
      const id = url.split('/').at(-1)!;
      memberships.add(id);
      return Response.json({ id });
    },
  };
  const configuredEnv = env({ resendDropSegmentIds: { '111k': 'segment-111k', clear_cards: 'segment-clear-cards' } });
  for (const [dropFamily, expectedStatus] of [['111k', 502], ['111k', 200], ['111k', 200], ['clear_cards', 200]] as const) {
    const response = await handleRequest(
      request('/notifications/subscribe', { email: 'buyer@example.com', dropFamily }),
      configuredEnv,
      dependencies,
    );
    assert.equal(response.status, expectedStatus);
  }
  assert.deepEqual([...memberships], ['segment-111k', 'segment-clear-cards']);
});

test('notification signup rejects invalid families and missing segment configuration before contacting Resend', async () => {
  const dependencies = {
    ...quietDependencies(fetch),
    resendFetch: async () => assert.fail('Invalid signup must not call Resend'),
  };
  for (const dropFamily of ['unknown', 'default', '', '111K', ' 111k ', '111k_devnet', null, 42, {}]) {
    const response = await handleRequest(
      request('/notifications/subscribe', { email: 'buyer@example.com', dropFamily }), env(), dependencies,
    );
    assert.equal(response.status, 400);
  }
  for (const segmentId of [undefined, '', '  ', 42]) {
    const configuredEnv = env();
    Reflect.set(configuredEnv.RESEND_DROP_SEGMENT_IDS, '111k', segmentId);
    const response = await handleRequest(
      request('/notifications/subscribe', { email: 'buyer@example.com', dropFamily: '111k' }),
      configuredEnv, dependencies,
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
  }
});

test('notification segment assignment validates bounded successful responses and hides provider failures', async () => {
  for (const segmentResponse of [
    () => Response.json({ message: 'private failure' }, { status: 503 }),
    () => Response.json({ name: 'duplicate_contact' }, { status: 409 }),
    () => Response.json({}),
    () => Response.json({ id: 'wrong-segment' }),
    () => new Response(null, { status: 204 }),
    () => new Response('{'),
    () => Response.json({ id: 'segment-111k', padding: 'x'.repeat(8 * 1024) }),
    () => { throw new Error('private transport failure'); },
  ]) {
    let calls = 0;
    const logs: Record<string, unknown>[] = [];
    const response = await handleRequest(
      request('/notifications/subscribe', { email: 'buyer@example.com', dropFamily: '111k' }),
      env({ resendDropSegmentIds: { '111k': 'segment-111k' } }),
      {
        ...quietDependencies(fetch),
        log: (entry) => logs.push(entry),
        resendFetch: async () => ++calls === 1 ? Response.json({ id: 'contact-1' }) : segmentResponse(),
      },
    );
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
    assert.equal(calls, 2);
    assert.equal(logs.at(-1)?.upstreamCalls, 2);
    assert.doesNotMatch(JSON.stringify(logs), /buyer|resend-test-key|private|segment-111k/);
  }
});

test('notification segment assignment shares the request deadline and cancellation signal', async () => {
  for (const segmentFetch of [
    async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return reject(new Error('missing signal'));
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    async () => new Response(new ReadableStream<Uint8Array>({ start() {} })),
  ]) {
    let calls = 0;
    const response = await handleRequest(
      request('/notifications/subscribe', { email: 'buyer@example.com', dropFamily: '111k' }),
      env({ resendDropSegmentIds: { '111k': 'segment-111k' } }),
      {
        ...quietDependencies(fetch),
        resendTimeoutMs: 10,
        resendFetch: async (input, init) => ++calls === 1 ? Response.json({ id: 'contact-1' }) : segmentFetch(input, init),
      },
    );
    assert.equal(calls, 2);
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-timeout' });
  }
});

test('client cancellation aborts notification segment fetches and response bodies', async () => {
  for (const responseStarted of [false, true]) {
    const controller = new AbortController();
    const reason = new Error('client disconnected during segment assignment');
    let started!: () => void;
    const segmentStarted = new Promise<void>((resolve) => { started = resolve; });
    let cancelled = false;
    let calls = 0;
    const pending = handleRequest(
      new Request(request('/notifications/subscribe', { email: 'buyer@example.com', dropFamily: '111k' }), {
        signal: controller.signal,
      }),
      env({ resendDropSegmentIds: { '111k': 'segment-111k' } }),
      {
        ...quietDependencies(fetch),
        resendFetch: async (_input, init) => {
          if (++calls === 1) return Response.json({ id: 'contact-1' });
          if (responseStarted) {
            return new Response(new ReadableStream<Uint8Array>({
              pull() { started(); },
              cancel() { cancelled = true; },
            }, { highWaterMark: 0 }));
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              cancelled = true;
              reject(init.signal?.reason);
            }, { once: true });
            started();
          });
        },
      },
    );
    await segmentStarted;
    controller.abort(reason);
    const response = await pending;
    assert.equal(response.status, 499);
    assert.equal(cancelled, true);
    assert.equal(calls, 2);
  }
});

test('notification subscription hides missing configuration and provider failures', async () => {
  const missing = await handleRequest(
    request('/notifications/subscribe', { email: 'buyer@example.com' }),
    env({ resendContactsApiKey: '' }),
    quietDependencies(fetch),
  );
  assert.equal(missing.status, 502);
  assert.deepEqual(await missing.json(), { ok: false, error: 'provider-unavailable' });

  const logs: Record<string, unknown>[] = [];
  const failed = await handleRequest(
    request('/notifications/subscribe', { email: 'private@example.com' }),
    env({ resendContactsApiKey: 'private-secret' }),
    {
      ...quietDependencies(fetch),
      log: (entry) => logs.push(entry),
      resendFetch: async () => Response.json({ message: 'provider-private-detail' }, { status: 422 }),
    },
  );
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { ok: false, error: 'provider-unavailable' });
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes('private@example.com'), false);
  assert.equal(serialized.includes('private-secret'), false);
  assert.equal(serialized.includes('provider-private-detail'), false);

  const malformed = await handleRequest(
    request('/notifications/subscribe', { email: 'buyer@example.com' }),
    env(),
    {
      ...quietDependencies(fetch),
      resendFetch: async () => Response.json({ object: 'contact' }),
    },
  );
  assert.equal(malformed.status, 502);
  assert.deepEqual(await malformed.json(), { ok: false, error: 'provider-unavailable' });

  const oversized = await handleRequest(
    request('/notifications/subscribe', { email: 'buyer@example.com' }),
    env(),
    {
      ...quietDependencies(fetch),
      resendFetch: async () => new Response(JSON.stringify({
        id: 'contact-1',
        padding: 'x'.repeat(8 * 1024),
      })),
    },
  );
  assert.equal(oversized.status, 502);
  assert.deepEqual(await oversized.json(), { ok: false, error: 'provider-unavailable' });

  const transportFailure = await handleRequest(
    request('/notifications/subscribe', { email: 'buyer@example.com' }),
    env(),
    {
      ...quietDependencies(fetch),
      resendFetch: async () => {
        throw new Error('provider transport detail');
      },
    },
  );
  assert.equal(transportFailure.status, 502);
  assert.deepEqual(await transportFailure.json(), { ok: false, error: 'provider-unavailable' });
});

test('a settled Resend failure remains definitive after a later client abort', async () => {
  const controller = new AbortController();
  const reason = new Error('late client disconnect');
  const response = await handleRequest(
    new Request(request('/notifications/subscribe', { email: 'buyer@example.com' }), {
      signal: controller.signal,
    }),
    env(),
    {
      ...quietDependencies(fetch),
      resendFetch: async () => Response.json({ error: 'provider failure' }, { status: 500 }),
    },
  );

  controller.abort(reason);
  assert.equal(controller.signal.reason, reason);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
});

test('notification subscription converts a bounded provider deadline into a generic timeout', async () => {
  for (const resendFetch of [
    async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return reject(new Error('missing signal'));
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    async () => new Response(new ReadableStream<Uint8Array>({ start() {} })),
  ]) {
    const response = await handleRequest(
      request('/notifications/subscribe', { email: 'buyer@example.com' }),
      env(),
      {
        ...quietDependencies(fetch),
        resendTimeoutMs: 1,
        resendFetch,
      },
    );
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-timeout' });
  }
});

test('internal notification enqueue requires a valid signature and exposes no CORS', async () => {
  let sends = 0;
  const notificationQueue: Queue = {
    send: async () => {
      sends += 1;
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    },
    sendBatch: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
  };
  const unsigned = await handleRequest(new Request(`https://api.mons.shop${NOTIFICATION_ENQUEUE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(NOTIFICATION_JOB),
  }), env({ notificationQueue }), quietDependencies(fetch));
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.headers.get('access-control-allow-origin'), null);
  assert.equal(sends, 0);

  const preflight = await handleRequest(new Request(`https://api.mons.shop${NOTIFICATION_ENQUEUE_PATH}`, {
    method: 'OPTIONS',
  }), env({ notificationQueue }), quietDependencies(fetch));
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  assert.equal(sends, 0);
});

test('internal notification enqueue sends the exact validated JSON job once', async () => {
  const sent: Array<{ body: unknown; options?: QueueSendOptions }> = [];
  const notificationQueue: Queue = {
    send: async (body, options) => {
      sent.push({ body, options });
      return { metadata: { metrics: { backlogCount: 1, backlogBytes: 100 } } };
    },
    sendBatch: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
  };
  const response = await handleRequest(
    await notificationEnqueueRequest(),
    env({ notificationQueue }),
    quietDependencies(fetch),
  );
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { queued: true });
  assert.deepEqual(sent, [{ body: NOTIFICATION_JOB, options: { contentType: 'json' } }]);
});

test('route logging failures do not alter internal enqueue responses', async (context) => {
  context.mock.method(console, 'error', () => {
    throw new Error('fallback logger unavailable');
  });
  let sends = 0;
  let logAttempts = 0;
  const notificationQueue: Queue = {
    send: async () => {
      sends += 1;
      return { metadata: { metrics: { backlogCount: 1, backlogBytes: 100 } } };
    },
    sendBatch: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
  };
  const response = await handleRequest(
    await notificationEnqueueRequest(),
    env({ notificationQueue }),
    {
      ...quietDependencies(fetch),
      log: () => {
        logAttempts += 1;
        throw new Error('logger unavailable');
      },
    },
  );
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { queued: true });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(sends, 1);
  assert.equal(logAttempts, 2);
});

test('internal notification enqueue rejects signed invalid jobs and surfaces queue failures', async () => {
  const invalid = await handleRequest(
    await notificationEnqueueRequest({ ...NOTIFICATION_JOB, recipients: ['not an email'] }),
    env(),
    quietDependencies(fetch),
  );
  assert.equal(invalid.status, 400);

  const notificationQueue: Queue = {
    send: async () => {
      throw new Error('queue unavailable');
    },
    sendBatch: async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
  };
  const unavailable = await handleRequest(
    await notificationEnqueueRequest(),
    env({ notificationQueue }),
    quietDependencies(fetch),
  );
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { ok: false, error: 'enqueue-unavailable' });
});

test('production config has exact authentication rate limits', async () => {
  const config = await readApiWorkerConfig();
  assert.deepEqual(config.ratelimits, [
    { name: 'TAROT_ACCESS_IP_RATE_LIMITER', namespace_id: '1950264152', simple: { limit: 30, period: 60 } },
    { name: 'TAROT_PREPARE_RATE_LIMITER', namespace_id: '1950264153', simple: { limit: 5, period: 60 } },
    { name: 'TAROT_CONFIRM_IP_RATE_LIMITER', namespace_id: '1950264154', simple: { limit: 60, period: 60 } },
    { name: 'ETHEREUM_REVEAL_READ_RATE_LIMITER', namespace_id: '1950264150', simple: { limit: 120000, period: 60 } },
    { name: 'ETHEREUM_REVEAL_ADMISSION_RATE_LIMITER', namespace_id: '1950264151', simple: { limit: 10000, period: 60 } },
    { name: 'PREORDER_PREPARE_RATE_LIMITER', namespace_id: '2185819631', simple: { limit: 10, period: 60 } },
    { name: 'PREORDER_PREPARE_IP_RATE_LIMITER', namespace_id: '2185819632', simple: { limit: 30, period: 60 } },
    {
      name: 'STAFF_AUTH_CHALLENGE_RATE_LIMITER',
      namespace_id: '1142143110',
      simple: { limit: 10, period: 60 },
    },
    {
      name: 'STAFF_AUTH_SESSION_RATE_LIMITER',
      namespace_id: '1361289553',
      simple: { limit: 30, period: 60 },
    },
    {
      name: 'ANONYMOUS_AUTH_SESSION_RATE_LIMITER',
      namespace_id: '1874210346',
      simple: { limit: 20, period: 60 },
    },
    {
      name: 'PUBLIC_RPC_READ_RATE_LIMITER',
      namespace_id: '798946091',
      simple: { limit: 5000, period: 60 },
    },
    {
      name: 'PUBLIC_RPC_WRITE_RATE_LIMITER',
      namespace_id: '2126420685',
      simple: { limit: 500, period: 60 },
    },
    {
      name: 'PUBLIC_SHOP_RATE_LIMITER',
      namespace_id: '1950264148',
      simple: { limit: 600, period: 60 },
    },
    {
      name: 'PUBLIC_NOTIFICATION_RATE_LIMITER',
      namespace_id: '1844980764',
      simple: { limit: 60, period: 60 },
    },
  ]);
});

test('Ethereum public preflights permit partner browsers while private routes stay closed', async () => {
  for (const origin of ['https://mons.shop', 'https://vvv.so', 'https://www.vvv.so']) {
    for (const path of ['/ethereum/111k/reveal/transaction', '/ethereum/111k/reveal/tokens']) {
      const response = await handleRequest(new Request(`https://api.mons.shop${path}`, {
        method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type,x-mons-csrf' },
      }), env(), quietDependencies(fetch));
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
    }
  }
  for (const path of ['/ethereum/111k/reveal/transaction', '/ethereum/111k/reveal/tokens', '/ethereum/111k/hatching/ready', '/ethereum/111k/hatching/hatch']) {
    const denied = await handleRequest(new Request(`https://api.mons.shop${path}`, {
      method: 'OPTIONS', headers: { Origin: 'https://evil.example' },
    }), env(), quietDependencies(fetch));
    assert.equal(denied.status, 403);
  }
  for (const origin of ['https://vvv.so', 'https://www.vvv.so']) {
    for (const path of ['/ethereum/111k/config', '/ethereum/111k/stats', '/ethereum/111k/inventory', '/ethereum/111k/metadata', '/ethereum/111k/hatching/ready']) {
      const response = await handleRequest(new Request(`https://api.mons.shop${path}`, {
        method: 'OPTIONS', headers: { Origin: origin },
      }), env(), quietDependencies(fetch));
      assert.equal(response.status, 204, path);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'GET, OPTIONS');
      assert.equal(response.headers.get('Access-Control-Allow-Headers'), 'Accept, Content-Type');
    }
    const hatch = await handleRequest(new Request('https://api.mons.shop/ethereum/111k/hatching/hatch', {
      method: 'OPTIONS', headers: { Origin: origin },
    }), env(), quietDependencies(fetch));
    assert.equal(hatch.status, 204);
    assert.equal(hatch.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
    assert.equal(hatch.headers.get('Access-Control-Allow-Headers'), 'Accept, Content-Type, X-Mons-CSRF');
    for (const path of ['/ethereum/profile', '/ethereum/auth/challenge', '/ethereum/111k/delivery/prepare', '/ethereum/111k/checkout/create']) {
      const restricted = await handleRequest(new Request(`https://api.mons.shop${path}`, {
        method: 'OPTIONS', headers: { Origin: origin },
      }), env(), quietDependencies(fetch));
      assert.equal(restricted.status, 403, path);
      assert.equal(restricted.headers.get('Access-Control-Allow-Origin'), null);
    }
  }
});

test('public routes accept only mons.shop and local browser origins', async () => {
  for (const origin of [
    'https://mons.shop',
    'https://www.mons.shop',
    'http://localhost:5173',
    'https://127.0.0.1:8787',
  ]) {
    const response = await handleRequest(new Request('https://api.mons.shop/inventory', {
      method: 'OPTIONS',
      headers: { Origin: origin },
    }), env(), quietDependencies(fetch));
    assert.equal(response.status, 204, origin);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('vary'), 'Origin');
  }
  let opsReads = 0;
  const opsDb = d1Database(function prepare() {
    opsReads += 1;
    throw new Error('OPS D1 must not run before public origin validation');
  });
  const staffAuthorization = `Bearer mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${'A'.repeat(43)}`;
  for (const origin of [undefined, 'https://candidate-mons-shop.lil-org.workers.dev', 'https://evil.example']) {
    let upstreamCalls = 0;
    const response = await handleRequest(new Request('https://api.mons.shop/inventory', {
      method: 'POST',
      headers: {
        Authorization: staffAuthorization,
        'Content-Type': 'application/json',
        ...(origin ? { Origin: origin } : {}),
      },
      body: JSON.stringify({ owner: OWNER }),
    }), env({ opsDb }), quietDependencies(async () => {
      upstreamCalls += 1;
      return Response.json({});
    }));
    assert.equal(response.status, 403, origin ?? 'missing Origin header');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(upstreamCalls, 0);
  }
  const rpc = await handleRequest(new Request('https://api.mons.shop/rpc/mainnet-beta', {
    method: 'POST',
    headers: {
      Authorization: staffAuthorization,
      'Content-Type': 'application/json',
      Origin: 'https://candidate-mons-shop.lil-org.workers.dev',
    },
    body: JSON.stringify(rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }])),
  }), env({ opsDb }), quietDependencies(fetch));
  assert.equal(rpc.status, 403);
  assert.equal(rpc.headers.get('access-control-allow-origin'), null);
  assert.equal(opsReads, 0);
});

test('public rate limits are observe-only and select the route-specific binding', async () => {
  const calls: string[] = [];
  const keys: Array<[string, string]> = [];
  const logs: Record<string, unknown>[] = [];
  const denied = (name: string) => rateLimiter(async ({ key }) => {
    calls.push(name);
    keys.push([name, key]);
    return { success: false };
  });
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    return rpcResult(body.id, null);
  };
  const read = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }])),
    env({ publicRpcReadRateLimiter: denied('rpc-read') }),
    { ...quietDependencies(providerFetch), log: (entry) => logs.push(entry) },
  );
  assert.equal(read.status, 200);

  const write = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', rpcBody('sendTransaction', [
      TRANSACTION,
      { encoding: 'base64', preflightCommitment: 'confirmed' },
    ])),
    env({ publicRpcWriteRateLimiter: denied('rpc-write') }),
    { ...quietDependencies(providerFetch), log: (entry) => logs.push(entry) },
  );
  assert.equal(write.status, 200);

  const shop = await handleRequest(
    request('/inventory'),
    env({ apiKey: '', publicShopRateLimiter: denied('shop') }),
    { ...quietDependencies(providerFetch), log: (entry) => logs.push(entry) },
  );
  assert.equal(shop.status, 502);

  let resendCalls = 0;
  const notification = await handleRequest(
    request('/notifications/subscribe', { email: 'buyer@example.com' }),
    env({ publicNotificationRateLimiter: rateLimiter(async () => {
      calls.push('notification');
      throw new Error('limiter unavailable');
    }) }),
    {
      ...quietDependencies(fetch),
      log: (entry) => logs.push(entry),
      resendFetch: async () => {
        resendCalls += 1;
        return Response.json({ id: 'contact-1' });
      },
    },
  );
  assert.equal(notification.status, 200);
  assert.equal(resendCalls, 1);
  assert.deepEqual(calls, ['rpc-read', 'rpc-write', 'shop', 'notification']);
  assert.deepEqual(keys, [
    ['rpc-read', '203.0.113.8'],
    ['rpc-write', '203.0.113.8'],
    ['shop', '/inventory:203.0.113.8'],
  ]);
  assert.equal(logs.filter((entry) => entry.event === 'public_rate_limit_would_block').length, 3);
  assert.equal(logs.some((entry) => entry.event === 'public_rate_limit_check_failed'), true);
  assert.equal(JSON.stringify(logs).includes('203.0.113.8'), false);
});

test('RPC routing applies its restricted CORS policy and HTTP-only contract', async () => {
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    return rpcResult(body.id, { blockhash: OWNER, lastValidBlockHeight: 1 });
  };
  const allowed = await handleRequest(new Request('https://api.mons.shop/rpc/mainnet-beta', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://www.mons.shop',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,solana-client',
    },
  }), env(), quietDependencies(providerFetch));
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://www.mons.shop');
  assert.equal(allowed.headers.get('access-control-allow-headers'), 'Content-Type, Solana-Client');
  assert.equal(allowed.headers.get('vary'), 'Origin');

  const local = await handleRequest(new Request('https://api.mons.shop/rpc/devnet', {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:5173' },
  }), env(), quietDependencies(providerFetch));
  assert.equal(local.status, 204);

  const versionPreview = await handleRequest(new Request('https://api.mons.shop/rpc/devnet', {
    method: 'OPTIONS',
    headers: { Origin: 'https://deadbeef-mons-shop.lil-org.workers.dev' },
  }), env(), quietDependencies(providerFetch));
  assert.equal(versionPreview.status, 403);

  const denied = await handleRequest(new Request('https://api.mons.shop/rpc/mainnet-beta', {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example' },
  }), env(), quietDependencies(providerFetch));
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal((await denied.json() as any).error.code, -32096);

  const wrongMethod = await handleRequest(new Request('https://api.mons.shop/rpc/mainnet-beta', {
    headers: { Origin: 'https://mons.shop' },
  }), env(), quietDependencies(providerFetch));
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('access-control-allow-origin'), 'https://mons.shop');
  assert.equal((await wrongMethod.json() as any).error.code, -32600);
});

test('RPC proxy accepts only the exact browser method surface and selects the requested cluster', async () => {
  const bodies = [
    rpcBody('getAccountInfo', [OWNER, { commitment: 'confirmed', encoding: 'base64' }], 'account'),
    rpcBody('getMultipleAccounts', [[OWNER], { commitment: 'confirmed', encoding: 'base64' }], 'multiple'),
    rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'blockhash'),
    rpcBody('getSignatureStatuses', [[SIGNATURE], { searchTransactionHistory: true }], 'status'),
    rpcBody('isBlockhashValid', [OWNER, { commitment: 'confirmed' }], 'validity'),
    rpcBody('simulateTransaction', [TRANSACTION, { commitment: 'confirmed', encoding: 'base64', sigVerify: false }], 'simulate'),
    rpcBody('sendTransaction', [TRANSACTION, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 }], 'send'),
  ];
  const calls: Array<{ host: string; body: any }> = [];
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ host: new URL(String(input)).hostname, body });
    return rpcResult(body.id, null);
  };
  for (const body of bodies) {
    const response = await handleRequest(rpcRequest('/rpc/mainnet-beta', body), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: body.id, result: null });
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://mons.shop');
    assert.match(response.headers.get('cache-control') || '', /no-store/);
  }
  const devnet = rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'devnet');
  assert.equal((await handleRequest(rpcRequest('/rpc/devnet', devnet), env(), quietDependencies(providerFetch))).status, 200);
  assert.equal(calls.slice(0, -1).every((call) => call.host === 'mainnet.helius-rpc.com'), true);
  assert.equal(calls.at(-1)?.host, 'devnet.helius-rpc.com');
  assert.deepEqual(calls.slice(0, bodies.length).map((call) => call.body), bodies);

  const noOrigin = new Request('https://api.mons.shop/rpc/mainnet-beta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.8' },
    body: JSON.stringify(rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'cli')),
  });
  assert.equal((await handleRequest(noOrigin, env(), quietDependencies(providerFetch))).status, 403);
});

test('@solana/web3.js emits request shapes accepted by the exact RPC contract', async () => {
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    let result: unknown;
    if (body.method === 'getAccountInfo') result = { context: { slot: 1 }, value: null };
    if (body.method === 'getMultipleAccounts') result = { context: { slot: 1 }, value: [null] };
    if (body.method === 'getLatestBlockhash') result = { context: { slot: 1 }, value: { blockhash: OWNER, lastValidBlockHeight: 1 } };
    if (body.method === 'getSignatureStatuses') result = { context: { slot: 1 }, value: [null] };
    if (body.method === 'isBlockhashValid') result = { context: { slot: 1 }, value: true };
    if (body.method === 'simulateTransaction') result = { context: { slot: 1 }, value: { err: null, logs: [] } };
    if (body.method === 'sendTransaction') result = SIGNATURE;
    return rpcResult(body.id, result);
  };
  const connection = new Connection('https://api.mons.shop/rpc/mainnet-beta', {
    commitment: 'confirmed',
    disableRetryOnRateLimit: true,
    fetch: fetchImpl,
  });
  const owner = new PublicKey(OWNER);
  await connection.getAccountInfo(owner, 'confirmed');
  await connection.getMultipleAccountsInfo([owner], { commitment: 'confirmed' });
  await connection.getLatestBlockhash('confirmed');
  await connection.getSignatureStatus(SIGNATURE, { searchTransactionHistory: true });
  await connection.isBlockhashValid(OWNER, { commitment: 'confirmed' });
  const transaction = new VersionedTransaction(new TransactionMessage({
    payerKey: owner,
    recentBlockhash: OWNER,
    instructions: [],
  }).compileToV0Message());
  await connection.simulateTransaction(transaction, { commitment: 'confirmed', sigVerify: false });
  await connection.sendRawTransaction(new Uint8Array([1, 2, 3]), {
    maxRetries: 3,
    preflightCommitment: 'confirmed',
    skipPreflight: false,
  });
  assert.deepEqual(bodies.map((body) => body.method), [
    'getAccountInfo',
    'getMultipleAccounts',
    'getLatestBlockhash',
    'getSignatureStatuses',
    'isBlockhashValid',
    'simulateTransaction',
    'sendTransaction',
  ]);
  assert.equal(bodies.every(isExactShopRpcRequest), true);
});

test('RPC proxy rejects batches, unlisted methods, malformed params, and oversized bodies before Helius', async () => {
  let calls = 0;
  const providerFetch: ProviderFetch = async () => {
    calls += 1;
    return rpcResult(1, null);
  };
  const invalidRequests: Array<{ body: unknown; code: number }> = [
    { body: [rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }])], code: -32600 },
    { body: rpcBody('getBalance', [OWNER]), code: -32601 },
    { body: rpcBody('getAccountInfo', ['invalid', { commitment: 'confirmed', encoding: 'base64' }]), code: -32600 },
    { body: rpcBody('getMultipleAccounts', [Array.from({ length: 33 }, () => OWNER), { commitment: 'confirmed', encoding: 'base64' }]), code: -32600 },
    { body: rpcBody('getSignatureStatuses', [['invalid']]), code: -32600 },
    { body: rpcBody('simulateTransaction', [Buffer.alloc(1233).toString('base64'), { commitment: 'confirmed', encoding: 'base64', sigVerify: false }]), code: -32600 },
    { body: rpcBody('simulateTransaction', ['not-base64%', { commitment: 'confirmed', encoding: 'base64', sigVerify: false }]), code: -32600 },
    { body: rpcBody('sendTransaction', [TRANSACTION, { encoding: 'base64', preflightCommitment: 'confirmed', skipPreflight: true }]), code: -32600 },
    { body: rpcBody('getLatestBlockhash', [{ commitment: 'confirmed', unexpected: true }]), code: -32600 },
  ];
  for (const entry of invalidRequests) {
    const response = await handleRequest(rpcRequest('/rpc/mainnet-beta', entry.body), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 400);
    assert.equal((await response.json() as any).error.code, entry.code);
  }
  const oversized = new Request('https://api.mons.shop/rpc/mainnet-beta', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(33 * 1024),
      'CF-Connecting-IP': '203.0.113.8',
      Origin: 'https://mons.shop',
    },
    body: JSON.stringify(rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }])),
  });
  assert.equal((await handleRequest(oversized, env(), quietDependencies(providerFetch))).status, 400);
  const streamedOversized = rpcRequest('/rpc/mainnet-beta', {
    ...rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }]),
    padding: 'x'.repeat(33 * 1024),
  });
  assert.equal((await handleRequest(streamedOversized, env(), quietDependencies(providerFetch))).status, 400);
  const wrongContentType = new Request('https://api.mons.shop/rpc/mainnet-beta', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/jsonp',
      'CF-Connecting-IP': '203.0.113.8',
      Origin: 'https://mons.shop',
    },
    body: JSON.stringify(rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }])),
  });
  assert.equal((await handleRequest(wrongContentType, env(), quietDependencies(providerFetch))).status, 400);
  assert.equal(calls, 0);
});

test('RPC permits one 2 MiB account slice but rejects aggregate slices above 2.9 MB', async () => {
  let calls = 0;
  const encodedAccount = Buffer.alloc(2 * 1024 * 1024).toString('base64');
  const providerFetch: ProviderFetch = async (_input, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body));
    return rpcResult(body.id, { context: { slot: 1 }, value: { data: [encodedAccount, 'base64'] } });
  };
  const single = rpcBody('getAccountInfo', [
    OWNER,
    {
      commitment: 'confirmed',
      encoding: 'base64',
      dataSlice: { offset: 0, length: 2 * 1024 * 1024 },
    },
  ]);
  const singleResponse = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', single),
    env(),
    quietDependencies(providerFetch),
  );
  assert.equal(singleResponse.status, 200);
  assert.equal((await singleResponse.json() as any).result.value.data[0].length, encodedAccount.length);

  const aggregate = rpcBody('getMultipleAccounts', [
    [OWNER, OWNER],
    {
      commitment: 'confirmed',
      encoding: 'base64',
      dataSlice: { offset: 0, length: 2 * 1024 * 1024 },
    },
  ]);
  const aggregateResponse = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', aggregate),
    env(),
    quietDependencies(providerFetch),
  );
  assert.equal(aggregateResponse.status, 400);
  assert.equal((await aggregateResponse.json() as any).error.code, -32600);
  assert.equal(calls, 1);
});

test('RPC requests do not depend on Cloudflare connecting IP metadata', async () => {
  const body = rpcBody('simulateTransaction', [TRANSACTION, { commitment: 'confirmed', encoding: 'base64', sigVerify: false }]);
  const providerFetch: ProviderFetch = async (_input, init) => rpcResult(JSON.parse(String(init?.body)).id, null);
  const noIp = new Request('https://api.mons.shop/rpc/mainnet-beta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' },
    body: JSON.stringify(body),
  });
  const noIpLogs: Record<string, unknown>[] = [];
  assert.equal((await handleRequest(noIp, env(), {
    ...quietDependencies(providerFetch),
    log: (entry) => noIpLogs.push(entry),
  })).status, 200);
  assert.equal(noIpLogs.some((entry) => entry.event === 'public_rate_limit_key_missing'), true);

  let called = false;
  const missingSecret = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', body),
    env({ apiKey: '' }),
    quietDependencies(async () => {
      called = true;
      return rpcResult(1, null);
    }),
  );
  assert.equal(missingSecret.status, 502);
  assert.equal(called, false);
  assert.equal((await missingSecret.json() as any).error.code, -32099);
});

test('RPC reads retry once, submissions never retry, and deterministic JSON-RPC errors pass through', async () => {
  let reads = 0;
  const readRetryDelays: number[] = [];
  const readBody = rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'read');
  const readResponse = await handleRequest(rpcRequest('/rpc/mainnet-beta', readBody), env(), {
    ...quietDependencies(async (_input, init) => {
      reads += 1;
      if (reads === 1) return new Response('unavailable', { status: 503 });
      return rpcResult(JSON.parse(String(init?.body)).id, { blockhash: OWNER, lastValidBlockHeight: 1 });
    }),
    randomUint32: () => 17,
    sleep: async (milliseconds) => {
      readRetryDelays.push(milliseconds);
    },
  });
  assert.equal(readResponse.status, 200);
  assert.equal(reads, 2);
  assert.deepEqual(readRetryDelays, [117]);

  let rpcErrors = 0;
  const transientRpcResponse = await handleRequest(rpcRequest('/rpc/mainnet-beta', readBody), env(), quietDependencies(async (_input, init) => {
    rpcErrors += 1;
    const id = JSON.parse(String(init?.body)).id;
    if (rpcErrors === 1) return rpcError(id, -32603, 'temporary internal error', { status: 503 });
    return rpcResult(id, { blockhash: OWNER, lastValidBlockHeight: 1 });
  }));
  assert.equal(transientRpcResponse.status, 200);
  assert.equal(rpcErrors, 2);

  let deterministicReadCalls = 0;
  const deterministicRead = await handleRequest(rpcRequest('/rpc/mainnet-beta', readBody), env(), quietDependencies(async (_input, init) => {
    deterministicReadCalls += 1;
    return rpcError(JSON.parse(String(init?.body)).id, -32002, 'Deterministic provider rejection', { status: 503 });
  }));
  assert.equal(deterministicRead.status, 200);
  assert.equal(deterministicReadCalls, 2);
  assert.deepEqual(await deterministicRead.json(), {
    jsonrpc: '2.0',
    id: 'read',
    error: { code: -32002, message: 'Deterministic provider rejection' },
  });

  let simulations = 0;
  const simulationBody = rpcBody('simulateTransaction', [TRANSACTION, { commitment: 'confirmed', encoding: 'base64', sigVerify: false }], 'simulate-retry');
  const simulationResponse = await handleRequest(rpcRequest('/rpc/mainnet-beta', simulationBody), env(), quietDependencies(async (_input, init) => {
    simulations += 1;
    if (simulations === 1) return new Response('gateway timeout', { status: 504 });
    return rpcResult(JSON.parse(String(init?.body)).id, { value: { err: null } });
  }));
  assert.equal(simulationResponse.status, 200);
  assert.equal(simulations, 2);

  let sends = 0;
  const sendBody = rpcBody('sendTransaction', [TRANSACTION, { encoding: 'base64', preflightCommitment: 'confirmed' }], 'send-once');
  const sendResponse = await handleRequest(rpcRequest('/rpc/mainnet-beta', sendBody), env(), quietDependencies(async () => {
    sends += 1;
    return new Response('unavailable', { status: 503 });
  }));
  assert.equal(sendResponse.status, 502);
  assert.equal(sends, 1);

  for (const status of [408, 504]) {
    let timeoutSends = 0;
    const timeoutSend = await handleRequest(rpcRequest('/rpc/mainnet-beta', sendBody), env(), quietDependencies(async () => {
      timeoutSends += 1;
      return new Response('provider timeout', { status });
    }));
    assert.equal(timeoutSend.status, 504);
    assert.equal((await timeoutSend.json() as any).error.code, -32098);
    assert.equal(timeoutSends, 1);
  }

  let deterministicCalls = 0;
  const deterministic = await handleRequest(rpcRequest('/rpc/mainnet-beta', sendBody), env(), quietDependencies(async () => {
    deterministicCalls += 1;
    return rpcError('send-once', -32002, 'Transaction simulation failed', { status: 503 });
  }));
  assert.equal(deterministic.status, 200);
  assert.equal(deterministicCalls, 1);
  assert.deepEqual(await deterministic.json(), {
    jsonrpc: '2.0',
    id: 'send-once',
    error: { code: -32002, message: 'Transaction simulation failed' },
  });
});

test('RPC retries provider connection failures only for idempotent reads', async () => {
  let readCalls = 0;
  const readResponse = await handleRequest(
    rpcRequest(
      '/rpc/mainnet-beta',
      rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'connection-retry'),
    ),
    env(),
    quietDependencies(async (_input, init) => {
      readCalls += 1;
      if (readCalls === 1) throw new TypeError('fetch failed');
      return rpcResult(JSON.parse(String(init?.body)).id, {
        blockhash: OWNER,
        lastValidBlockHeight: 1,
      });
    }),
  );

  assert.equal(readResponse.status, 200);
  assert.equal(readCalls, 2);

  let sendCalls = 0;
  const sendResponse = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', rpcBody('sendTransaction', [TRANSACTION, {
      encoding: 'base64',
      preflightCommitment: 'confirmed',
    }], 'connection-no-retry')),
    env(),
    quietDependencies(async () => {
      sendCalls += 1;
      throw new TypeError('fetch failed');
    }),
  );

  assert.equal(sendResponse.status, 502);
  assert.equal(sendCalls, 1);
});

test('RPC proxy preserves default provider redirect following', async () => {
  let redirect: RequestRedirect | undefined = 'manual';
  const response = await handleRequest(
    rpcRequest(
      '/rpc/mainnet-beta',
      rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'redirect-follow'),
    ),
    env(),
    quietDependencies(async (_input, init) => {
      redirect = init?.redirect;
      return rpcResult('redirect-follow', {
        blockhash: OWNER,
        lastValidBlockHeight: 1,
      });
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(redirect, undefined);
});

test('retry sleep rejects both already-aborted and subsequently aborted signals', async () => {
  const alreadyAborted = new AbortController();
  const earlyReason = new Error('early abort');
  alreadyAborted.abort(earlyReason);
  await assert.rejects(
    sleepWithSignal(10_000, alreadyAborted.signal),
    (error: unknown) => error === earlyReason,
  );

  const laterAborted = new AbortController();
  const laterReason = new Error('later abort');
  const sleeping = sleepWithSignal(10_000, laterAborted.signal);
  laterAborted.abort(laterReason);
  await assert.rejects(sleeping, (error: unknown) => error === laterReason);
});

test('RPC deadlines, response bounds, and response IDs fail with stable provider errors', async () => {
  const body = rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'bounded');
  const hanging: ProviderFetch = async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const deadline = await handleRequest(rpcRequest('/rpc/mainnet-beta', body), env(), {
    ...quietDependencies(hanging),
    providerTimeoutMs: 5,
  });
  assert.equal(deadline.status, 504);
  assert.equal((await deadline.json() as any).error.code, -32098);

  const hangingBody: ProviderFetch = async (_input, init) => new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener(
        'abort',
        () => controller.error(new DOMException('aborted', 'AbortError')),
        { once: true },
      );
    },
  }));
  const bodyDeadline = await handleRequest(rpcRequest('/rpc/mainnet-beta', body), env(), {
    ...quietDependencies(hangingBody),
    providerTimeoutMs: 5,
  });
  assert.equal(bodyDeadline.status, 504);
  assert.equal((await bodyDeadline.json() as any).error.code, -32098);

  const mismatched = await handleRequest(rpcRequest('/rpc/mainnet-beta', body), env(), quietDependencies(async () => rpcResult('other-id', null)));
  assert.equal(mismatched.status, 502);

  const oversized = await handleRequest(rpcRequest('/rpc/mainnet-beta', body), env(), quietDependencies(async () =>
    new Response('{}', { headers: { 'Content-Type': 'application/json', 'Content-Length': String(4 * 1024 * 1024 + 1) } })));
  assert.equal(oversized.status, 502);

  const streamedOversized = await handleRequest(rpcRequest('/rpc/mainnet-beta', body), env(), quietDependencies(async () =>
    new Response('x'.repeat(4 * 1024 * 1024 + 1), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  assert.equal(streamedOversized.status, 502);

  for (const status of [408, 504]) {
    let providerTimeouts = 0;
    const providerTimeout = await handleRequest(rpcRequest('/rpc/mainnet-beta', body), env(), quietDependencies(async () => {
      providerTimeouts += 1;
      return new Response('timeout', { status });
    }));
    assert.equal(providerTimeout.status, 504);
    assert.equal((await providerTimeout.json() as any).error.code, -32098);
    assert.equal(providerTimeouts, 2);
  }

  const nonSuccessMismatch = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', body),
    env(),
    quietDependencies(async () => rpcError('other-id', -32002, 'Transaction simulation failed', { status: 400 })),
  );
  assert.equal(nonSuccessMismatch.status, 502);
  assert.equal((await nonSuccessMismatch.json() as any).error.code, -32099);

  const echoedCredential = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', body),
    env({ apiKey: 'credential-that-must-not-escape' }),
    quietDependencies(async () => Response.json({
      jsonrpc: '2.0',
      id: 'bounded',
      error: {
        code: -32000,
        message: 'Provider rejected the request',
        data: 'credential-that-must-not-escape',
      },
    })),
  );
  assert.equal(echoedCredential.status, 502);
  assert.equal((await echoedCredential.text()).includes('credential-that-must-not-escape'), false);
});

test('RPC preserves a received non-OK status when its body stalls until cancellation', async () => {
  const sendBody = rpcBody('sendTransaction', [TRANSACTION, {
    encoding: 'base64',
    preflightCommitment: 'confirmed',
  }], 'stalled-error-body');
  let bodyCancelled = false;
  const response = await handleRequest(
    rpcRequest('/rpc/mainnet-beta', sendBody),
    env(),
    {
      ...quietDependencies(async () => new Response(new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          bodyCancelled = true;
        },
      }), { status: 400 })),
      providerAttemptTimeoutMs: 5,
      providerTimeoutMs: 100,
    },
  );

  assert.equal(bodyCancelled, true);
  assert.equal(response.status, 502);
  assert.equal((await response.json() as any).error.code, -32099);
});

test('RPC preserves client cancellation while reading a received non-OK body', async () => {
  const controller = new AbortController();
  let bodyCancelled = false;
  let markBodyRead!: () => void;
  const bodyRead = new Promise<void>((resolve) => {
    markBodyRead = resolve;
  });
  const sendBody = rpcBody('sendTransaction', [TRANSACTION, {
    encoding: 'base64',
    preflightCommitment: 'confirmed',
  }], 'client-aborted-error-body');
  const pending = handleRequest(
    new Request(rpcRequest('/rpc/mainnet-beta', sendBody), { signal: controller.signal }),
    env(),
    quietDependencies(async () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        markBodyRead();
      },
      cancel() {
        bodyCancelled = true;
      },
    }, { highWaterMark: 0 }), { status: 400 })),
  );

  await bodyRead;
  controller.abort(new Error('client disconnected during provider error body'));
  const response = await pending;

  assert.equal(bodyCancelled, true);
  assert.equal(response.status, 499);
});

test('fresh provider attempt deadlines retry idempotent RPCs but never submissions', async () => {
  const readBody = rpcBody('getLatestBlockhash', [{ commitment: 'confirmed' }], 'attempt-timeout');
  let recoveringCalls = 0;
  const recovering = await handleRequest(rpcRequest('/rpc/mainnet-beta', readBody), env(), {
    ...quietDependencies(async (_input, init) => {
      recoveringCalls += 1;
      if (recoveringCalls === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
      return rpcResult('attempt-timeout', { blockhash: OWNER, lastValidBlockHeight: 1 });
    }),
    providerTimeoutMs: 100,
    providerAttemptTimeoutMs: 5,
  });
  assert.equal(recovering.status, 200);
  assert.equal(recoveringCalls, 2);

  let exhaustedCalls = 0;
  const alwaysHanging: ProviderFetch = async (_input, init) => {
    exhaustedCalls += 1;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  };
  const exhausted = await handleRequest(rpcRequest('/rpc/mainnet-beta', readBody), env(), {
    ...quietDependencies(alwaysHanging),
    providerTimeoutMs: 100,
    providerAttemptTimeoutMs: 5,
  });
  assert.equal(exhausted.status, 504);
  assert.equal(exhaustedCalls, 2);

  const sendBody = rpcBody('sendTransaction', [TRANSACTION, { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  exhaustedCalls = 0;
  const send = await handleRequest(rpcRequest('/rpc/mainnet-beta', sendBody), env(), {
    ...quietDependencies(alwaysHanging),
    providerTimeoutMs: 100,
    providerAttemptTimeoutMs: 5,
  });
  assert.equal(send.status, 504);
  assert.equal(exhaustedCalls, 1);

  const lateClient = new AbortController();
  const timeoutThenDisconnect: ProviderFetch = async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      const attemptReason = init?.signal?.reason;
      reject(attemptReason);
      setTimeout(() => lateClient.abort(new Error('late client disconnect')), 0);
    }, { once: true });
  });
  const timeoutFirst = await handleRequest(
    new Request(rpcRequest('/rpc/mainnet-beta', sendBody), { signal: lateClient.signal }),
    env(),
    {
      ...quietDependencies(timeoutThenDisconnect),
      providerTimeoutMs: 100,
      providerAttemptTimeoutMs: 5,
    },
  );
  assert.equal(timeoutFirst.status, 504);
  assert.equal((await timeoutFirst.json() as any).error.code, -32098);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(lateClient.signal.aborted, true);
});

test('requests reject extra keys, invalid addresses, and bodies over 1 KiB', async () => {
  const providerFetch: ProviderFetch = async () => {
    throw new Error('provider should not run');
  };
  for (const body of [
    { owner: OWNER, extra: true },
    { owner: 'not-an-address' },
    { owner: OWNER, includeDevnet: 'yes' },
  ]) {
    const response = await handleRequest(request('/inventory', body), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid-request' });
  }
  const oversized = new Request('https://api.mons.shop/inventory', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': '2048',
      'CF-Connecting-IP': '203.0.113.8',
      Origin: 'https://mons.shop',
    },
    body: JSON.stringify({ owner: OWNER }),
  });
  const response = await handleRequest(oversized, env(), quietDependencies(providerFetch));
  assert.equal(response.status, 400);
  const wrongType = new Request('https://api.mons.shop/inventory', {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      'CF-Connecting-IP': '203.0.113.8',
      Origin: 'https://mons.shop',
    },
    body: JSON.stringify({ owner: OWNER }),
  });
  assert.equal((await handleRequest(wrongType, env(), quietDependencies(providerFetch))).status, 400);
});

test('inventory expected asset IDs use an exact bounded cluster contract', async () => {
  const expectedIds = Array.from(
    { length: SHOP_EXPECTED_ASSET_IDS_MAX },
    (_, index) => assetId(`expected-contract-${index}`),
  );
  const batchCalls: Array<{ hostname: string; ids: string[] }> = [];
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
    assert.equal(body.method, 'getAssetBatch');
    batchCalls.push({ hostname: new URL(String(input)).hostname, ids: body.params.ids });
    return rpcResult(body.id, []);
  };
  const valid = await handleRequest(request('/inventory', {
    owner: OWNER,
    includeDevnet: true,
    expectedAssetIds: {
      'mainnet-beta': expectedIds.slice(0, 8),
      devnet: expectedIds.slice(8),
    },
  }), env(), quietDependencies(providerFetch));
  assert.equal(valid.status, 200);
  assert.deepEqual(batchCalls, [
    { hostname: 'mainnet.helius-rpc.com', ids: expectedIds.slice(0, 8) },
    { hostname: 'devnet.helius-rpc.com', ids: expectedIds.slice(8) },
  ]);

  const invalidBodies = [
    { owner: OWNER, expectedAssetIds: {} },
    { owner: OWNER, expectedAssetIds: { 'mainnet-beta': [] } },
    { owner: OWNER, expectedAssetIds: { testnet: [expectedIds[0]] } },
    { owner: OWNER, expectedAssetIds: { 'mainnet-beta': ['not-an-address'] } },
    { owner: OWNER, expectedAssetIds: { 'mainnet-beta': [expectedIds[0], expectedIds[0]] } },
    {
      owner: OWNER,
      includeDevnet: true,
      expectedAssetIds: { 'mainnet-beta': [expectedIds[0]], devnet: [expectedIds[0]] },
    },
    {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [...expectedIds, assetId('expected-contract-over-limit')] },
    },
    { owner: OWNER, expectedAssetIds: { devnet: [expectedIds[0]] } },
  ];
  for (const body of invalidBodies) {
    const response = await handleRequest(request('/inventory', body), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid-request' });
  }
  const pending = await handleRequest(request('/pending-open-boxes', {
    owner: OWNER,
    expectedAssetIds: { 'mainnet-beta': [expectedIds[0]] },
  }), env(), quietDependencies(providerFetch));
  assert.equal(pending.status, 400);
});

test('missing provider secrets fail before an upstream request', async () => {
  let called = false;
  const providerFetch: ProviderFetch = async () => {
    called = true;
    return rpcResult('unused', []);
  };
  const response = await handleRequest(request('/inventory'), env({ apiKey: '' }), quietDependencies(providerFetch));
  assert.equal(response.status, 502);
  assert.equal(called, false);
  assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
});

test('inventory paginates sequentially, compacts pages, and never exceeds three concurrent requests', async () => {
  const mainnetScopes = listShopInventoryCollectionScopes(false);
  let concurrent = 0;
  let maxConcurrent = 0;
  const calls: Array<{ cluster: string; params: any }> = [];
  const providerFetch: ProviderFetch = async (input, init) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body));
    calls.push({ cluster: url.hostname, params: body.params });
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise((resolve) => setTimeout(resolve, 2));
    concurrent -= 1;
    const collection = body.params?.grouping?.[1];
    if (!collection) return fullWalletPage(body);
    const cursor = body.params?.cursor;
    if (collection === CARD_COLLECTION && cursor === undefined) {
      return rpcResult(body.id, {
        cursor: 'card-page-2',
        limit: 250,
        total: 500,
        items: [cardAsset('pack-one', 184), ...Array.from({ length: 249 }, (_, index) => unknownAsset(`unknown-${index}`, CARD_COLLECTION))],
      });
    }
    if (collection === CARD_COLLECTION && cursor === 'card-page-2') {
      return rpcResult(body.id, {
        cursor: 'card-page-3',
        limit: 250,
        total: 1,
        items: [
          { ...cardAsset('burned-pack', 185), burnt: true },
        ],
      });
    }
    if (collection === CARD_COLLECTION) return rpcResult(body.id, { items: [] });
    return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
  };
  const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const payload = await response.json() as any;
  assert.deepEqual(payload.items.map((item: any) => item.id), [assetId('pack-one')]);
  assert.equal(payload.items[0].rawImage, 'https://cdn.lil.org/nft/card_nft_2/images/b184.webp');
  assert.equal(Object.hasOwn(payload.items[0], 'attributes'), false);
  assert.equal(calls.filter((call) => call.params?.grouping).length, mainnetScopes.length * 2 + 1);
  assert.equal(calls.every((call) => call.params?.options?.showGrandTotal === undefined), true);
  assert.equal(calls.every((call) => call.params?.page === undefined), true);
  assert.equal(calls.every((call) => call.params?.sortBy?.sortBy === 'id'), true);
  assert.ok(calls.some((call) => call.cluster === 'devnet.helius-rpc.com'));
  assert.ok(calls.filter((call) => call.cluster === 'devnet.helius-rpc.com').every((call) => call.params.grouping[1] === '65JF5n29WqB5Z7YsHQXLAPvgsytHRZDixKzqSq2D1RMv'));
  assert.ok(maxConcurrent > 1);
  assert.ok(maxConcurrent <= 3);
});

test('serialized provider body reads do not consume queued attempt time', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  context.mock.method(performance, 'now', () => now);
  const scopes = listShopInventoryCollectionScopes(true);
  const expectedCalls = scopes.length + new Set(scopes.map(scope => scope.solanaCluster)).size;
  const bodyReads = Array.from({ length: expectedCalls }, () => Promise.withResolvers<() => void>());
  let calls = 0;
  let reads = 0;
  let longestQueueWait = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    calls += 1;
    assert.ok(calls <= expectedCalls, 'Queued body reads must not trigger a retry');
    const headersAt = now;
    const body = JSON.parse(String(init?.body));
    const text = await (body.params.grouping ? rpcCursorSearchResult(body, []) : fullWalletPage(body)).text();
    let pulled = false;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      },
      pull(controller) {
        if (pulled) return;
        pulled = true;
        longestQueueWait = Math.max(longestQueueWait, now - headersAt);
        bodyReads[reads++].resolve(() => {
          assert.equal(init?.signal?.aborted, false);
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        });
      },
    }, { highWaterMark: 0 }));
  };
  const pending = handleRequest(request('/inventory', { owner: OWNER, includeDevnet: true }), env(), {
    ...quietDependencies(providerFetch),
    providerAttemptTimeoutMs: 15,
    providerTimeoutMs: 250,
  });
  for (const bodyRead of bodyReads) {
    const finishRead = await Promise.race([
      bodyRead.promise,
      pending.then(() => { throw new Error('Inventory finished before all provider bodies were read'); }),
    ]);
    now += 10;
    context.mock.timers.tick(10);
    finishRead();
    await new Promise((resolve) => setImmediate(resolve));
  }
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(calls, expectedCalls);
  assert.equal(reads, expectedCalls);
  assert.ok(longestQueueWait >= 20);
});

test('inventory downsizes oversized cursor pages and keeps the smaller limit', async (context) => {
  await context.test('250 to 125 to 64 succeeds on the same cursor', async () => {
    const cardCalls: Array<{ cursor?: string; limit: number }> = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const collection = body.params?.grouping?.[1];
      if (collection) return rpcCursorSearchResult(body, []);
      cardCalls.push({ cursor: body.params.cursor, limit: body.params.limit });
      if (body.params.limit > 64) {
        return new Response('{}', { headers: { 'Content-Length': String(2 * 1024 * 1024 + 1) } });
      }
      if (!body.params.cursor) {
        return rpcResult(body.id, {
          cursor: 'downsized-next',
          limit: 64,
          items: [cardAsset('downsized-pack', 184)],
        });
      }
      return rpcResult(body.id, { limit: 64, items: [] });
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    assert.deepEqual(cardCalls, [
      { cursor: undefined, limit: 250 },
      { cursor: undefined, limit: 125 },
      { cursor: undefined, limit: 64 },
      { cursor: 'downsized-next', limit: 64 },
    ]);
  });

  await context.test('a page still oversized at 64 fails after fallback downsizing', async () => {
    const groupedLimits: number[] = [];
    const fallbackLimits: number[] = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const collection = body.params?.grouping?.[1];
      if (body.params?.grouping && collection !== CARD_COLLECTION) return rpcCursorSearchResult(body, []);
      (body.params?.grouping ? groupedLimits : fallbackLimits).push(body.params.limit);
      return new Response('{}', { headers: { 'Content-Length': String(2 * 1024 * 1024 + 1) } });
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 502);
    assert.deepEqual(groupedLimits, [250, 125, 64]);
    assert.deepEqual(fallbackLimits, [250, 125, 64]);
  });
});

test('inventory enforces provider-call and serialized output budgets', async (context) => {
  await context.test('provider-call cap', async () => {
    let calls = 0;
    const response = await handleRequest(request('/inventory'), env(), {
      ...quietDependencies(async (_input, init) => {
        calls += 1;
        const body = JSON.parse(String(init?.body));
        return body.params.grouping ? rpcCursorSearchResult(body, []) : fullWalletPage(body);
      }),
      inventoryMaxProviderCalls: 3,
    });
    assert.equal(response.status, 502);
    assert.equal(calls, 3);
  });

  await context.test('per-item compaction preserves name before dropping it', async () => {
    const asset = cardAsset('compact-pack', 184);
    asset.content.metadata.name = '"'.repeat(200);
    asset.content.links.image = '"'.repeat(500);
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      return !body.params.grouping
        ? rpcCursorSearchResult(body, [asset])
        : rpcCursorSearchResult(body, []);
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    const [item] = (await response.json() as any).items;
    assert.equal(item.name, asset.content.metadata.name);
    assert.equal(Object.hasOwn(item, 'rawImage'), false);
  });

  await context.test('final response cap', async () => {
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      return !body.params.grouping
        ? rpcCursorSearchResult(body, [cardAsset('response-cap-pack', 184)])
        : rpcCursorSearchResult(body, []);
    };
    const response = await handleRequest(request('/inventory'), env(), {
      ...quietDependencies(providerFetch),
      inventoryMaxResponseBodyBytes: 64,
    });
    assert.equal(response.status, 502);
  });
});

test('inventory enforces cumulative provider bytes and candidate limits', async (context) => {
  await context.test('cumulative response bytes', async () => {
    let calls = 0;
    const providerFetch: ProviderFetch = async (_input, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body));
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { limit: body.params.limit, cursor: 'more', items: [unknownAsset('bytes', OWNER)] },
        padding: 'x'.repeat(128),
      });
    };
    const response = await handleRequest(request('/inventory'), env(), {
      ...quietDependencies(providerFetch),
      providerMaxResponseBodyBytes: 1024,
      providerMaxTotalResponseBodyBytes: 600,
    });
    assert.equal(response.status, 502);
    assert.ok(calls > 1);
  });

  await context.test('candidate cap rejects the first page beyond the bound', async () => {
    const requestedCursors: Array<string | undefined> = [];
    const walletCursors: Array<string | undefined> = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const collection = body.params?.grouping?.[1];
      if (collection && collection !== CARD_COLLECTION) return rpcCursorSearchResult(body, []);
      (collection ? requestedCursors : walletCursors).push(body.params.cursor);
      if (body.params.cursor) {
        return rpcResult(body.id, {
          cursor: 'candidate-terminal',
          limit: body.params.limit,
          items: [unknownAsset('candidate-three', CARD_COLLECTION)],
        });
      }
      return rpcResult(body.id, {
        cursor: 'candidate-page-2',
        limit: body.params.limit,
        total: 100,
        items: [
          unknownAsset('candidate-one', CARD_COLLECTION),
          unknownAsset('candidate-two', CARD_COLLECTION),
        ],
      });
    };
    const response = await handleRequest(request('/inventory'), env(), {
      ...quietDependencies(providerFetch),
      inventoryMaxCandidates: 2,
    });
    assert.equal(response.status, 502);
    assert.deepEqual(walletCursors, [undefined, 'candidate-page-2']);
    assert.deepEqual(requestedCursors, [undefined, 'candidate-page-2']);
  });
});

test('inventory stops cursor pagination at the configured logical-page bound', async () => {
  const requestedCursors: Array<string | undefined> = [];
  let calls = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body));
    const collection = body.params?.grouping?.[1];
    if (collection) return rpcCursorSearchResult(body, []);
    const cursor = body.params.cursor as string | undefined;
    requestedCursors.push(cursor);
    const page = cursor ? Number(cursor.slice('cursor-'.length)) : 0;
    return rpcResult(body.id, {
      cursor: `cursor-${page + 1}`,
      limit: body.params.limit,
      total: page % 2 === 0 ? 1 : 10_000,
      items: [unknownAsset(`candidate-${page}`, CARD_COLLECTION)],
    });
  };
  const response = await handleRequest(request('/inventory'), env(), {
    ...quietDependencies(providerFetch),
    inventoryMaxCursorPages: 6,
  });
  assert.equal(response.status, 502);
  assert.equal(calls, 6);
  assert.ok(requestedCursors.length > 0);
  assert.ok(requestedCursors.length <= 6);
  assert.deepEqual(requestedCursors.slice(0, 2), [undefined, 'cursor-1']);
});

for (const includeDevnet of [false, true]) {
  test(`empty inventory uses two searches with includeDevnet=${includeDevnet}`, async () => {
    const searches: string[] = [];
    const providerFetch: ProviderFetch = async (input, init) => {
      const { hostname } = new URL(String(input));
      const body = JSON.parse(String(init?.body));
      searches.push(hostname);
      assert.equal(body.method, 'searchAssets');
      assert.equal(body.params.ownerAddress, OWNER);
      assert.equal(body.params.tokenType, 'nonFungible');
      assert.equal(body.params.burnt, false);
      assert.deepEqual(body.params.options, { showUnverifiedCollections: true });
      assert.deepEqual(body.params.grouping, !includeDevnet && hostname === 'devnet.helius-rpc.com'
        ? ['collection', getPreorderConfig('mi_note_cards_devnet')!.collection] : undefined);
      return rpcCursorSearchResult(body, []);
    };
    const response = await handleRequest(request('/inventory', { owner: OWNER, includeDevnet }), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, items: [] });
    assert.deepEqual(searches.sort(), ['devnet.helius-rpc.com', 'mainnet.helius-rpc.com']);
  });
}

test('a small wallet uses one complete cursor chain and preserves collection order and filters', async () => {
  const config = getPreorderConfig('mi_note_cards')!;
  const preorder = { id: assetId('wallet-preorder'), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: config.collection }],
    content: { json_uri: preorderMetadataUri(config, 1) } };
  const card = cardAsset('wallet-pack', 1);
  const unrelated = { ...cardAsset('unrelated', 2), grouping: [{ group_key: 'collection', group_value: OWNER }] };
  const calls: (string | undefined)[] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.params.cursor);
    return rpcCursorSearchResult(body, body.params.grouping ? [] : [
      preorder, unrelated, card, { ...cardAsset('burnt', 3), burnt: true },
      { ...cardAsset('ambiguous', 4), grouping: [...card.grouping, ...unrelated.grouping] },
      { ...preorder, id: assetId('other-owner'), ownership: { owner: CARD_COLLECTION } },
    ]);
  };
  const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [undefined, 'cursor-wallet', undefined]);
  assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), [card.id, preorder.id]);
});

test('an unavailable first wallet lookup falls back to collection searches once', async () => {
  let probes = 0;
  const grouped = new Set<string>();
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const collection = body.params.grouping?.[1];
    if (!collection) {
      probes++;
      return new Response(null, { status: 503 });
    }
    grouped.add(collection);
    return rpcCursorSearchResult(body, collection === CARD_COLLECTION ? [cardAsset('grouped', 1)] : []);
  };
  const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.equal(probes, 2);
  assert.deepEqual(grouped, new Set(listShopInventoryCollectionScopes().map(scope => scope.collectionMint)));
  assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), [assetId('grouped')]);
});

test('transport backoff can outlast an attempt and still reach healthy collections', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let probes = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (!body.params.grouping) {
      probes++;
      t.mock.timers.tick(45);
      throw new Error('connection reset');
    }
    return rpcCursorSearchResult(body, body.params.grouping[1] === CARD_COLLECTION ? [cardAsset('fresh', 2)] : []);
  };
  const response = await handleRequest(request('/inventory'), env(), {
    ...quietDependencies(providerFetch),
    providerAttemptTimeoutMs: 50,
    providerTimeoutMs: 2000,
    sleep: async (delay, signal) => {
      t.mock.timers.tick(delay);
      signal.throwIfAborted();
    },
  });
  assert.equal(response.status, 200);
  assert.equal(probes, 2);
  assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), [assetId('fresh')]);
});

test('a failed wallet continuation discards partial results and searches the collections', async () => {
  const requests: (string | undefined)[] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.params.grouping) return rpcCursorSearchResult(body, body.params.grouping[1] === CARD_COLLECTION
      ? [cardAsset('fresh', 2)] : []);
    requests.push(body.params.cursor);
    if (body.params.cursor) return new Response(null, { status: 503 });
    return rpcCursorSearchResult(body, [cardAsset('partial', 1)]);
  };
  const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.deepEqual(requests, [undefined, 'cursor-wallet', 'cursor-wallet']);
  assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), [assetId('fresh')]);
});

for (const interruptedPage of ['first', 'continuation']) {
  test(`a disconnected ${interruptedPage} wallet response falls back to complete collection results`, async () => {
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.params.grouping) return rpcCursorSearchResult(body, body.params.grouping[1] === CARD_COLLECTION
        ? [cardAsset('recovered', 2)] : []);
      if (interruptedPage === 'continuation' && !body.params.cursor) return rpcCursorSearchResult(body, [cardAsset('partial', 1)]);
      return new Response(new ReadableStream({
        start(controller) { controller.error(new Error('connection reset')); },
      }));
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), [assetId('recovered')]);
  });
}

test('malformed wallet continuations fail without starting collection lookups', async () => {
  for (const failure of ['invalid-json', 'invalid-envelope', 'missing-cursor', 'repeated-cursor', 'invalid-id']) {
    const requests: (string | undefined)[] = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body.params.cursor);
      if (!body.params.cursor) return rpcCursorSearchResult(body, [cardAsset('partial', 1)]);
      if (failure === 'invalid-json') return new Response('{"result":');
      if (failure === 'invalid-envelope') return rpcResult('wrong-id', { items: [] });
      if (failure === 'invalid-id') return rpcResult(body.id, { items: [{ id: 'bad' }], cursor: 'valid' });
      return rpcResult(body.id, { items: [cardAsset('late', 2)],
        ...(failure === 'repeated-cursor' && { cursor: body.params.cursor }) });
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 502);
    assert.deepEqual(requests, [undefined, 'cursor-wallet']);
  }
});

test('malformed RPC errors never trigger retries or alternative inventory searches', async () => {
  for (const invalid of [
    { error: 'invalid' }, { error: {} }, { error: { code: 429 } },
    { error: { code: -32005, message: 123 } }, { error: { code: 1.5, message: 'timeout' } },
    { error: { code: -32603, message: 'internal' }, result: { items: [] } },
    { error: null, result: { items: [] } },
  ]) {
    const requests: (string | undefined)[] = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body.params.cursor);
      if (!body.params.cursor) return rpcCursorSearchResult(body, [cardAsset('partial', 1)]);
      return Response.json({ jsonrpc: '2.0', id: body.id, ...invalid }, { headers: { 'Retry-After': '0' } });
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 502);
    assert.deepEqual(requests, [undefined, 'cursor-wallet']);
  }
});

test('a full wallet page switches to collection searches without retaining partial results', async () => {
  const probes: string[] = [];
  const grouped: string[] = [];
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (!body.params.grouping) {
      probes.push(new URL(String(input)).hostname);
      return fullWalletPage(body, cardAsset('outdated-probe-result', 1));
    }
    grouped.push(body.params.grouping[1]);
    return rpcCursorSearchResult(body, []);
  };
  const response = await handleRequest(request('/inventory', { owner: OWNER, includeDevnet: true }), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, items: [] });
  assert.deepEqual(probes.sort(), ['devnet.helius-rpc.com', 'mainnet.helius-rpc.com']);
  assert.deepEqual(grouped.sort(), listShopInventoryCollectionScopes(true).map(scope => scope.collectionMint).sort());
});

test('resuming the wallet fills only failed collections and preserves empty grouped results', async () => {
  const config = getPreorderConfig('mi_note_cards')!;
  const current = { id: assetId('fallback-preorder'), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: config.collection }],
    content: { json_uri: preorderMetadataUri(config, 1) } };
  const cursors: (string | undefined)[] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.params.grouping) {
      if (body.params.grouping[1] === config.collection) return new Response(null, { status: 503 });
      return rpcCursorSearchResult(body, []);
    }
    cursors.push(body.params.cursor);
    if (!body.params.cursor) return fullWalletPage(body, cardAsset('stale', 1));
    if (body.params.cursor === 'wallet-next') return rpcResult(body.id, { items: [current], cursor: 'wallet-end' });
    return rpcResult(body.id, { items: [] });
  };
  const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.deepEqual(cursors, [undefined, 'wallet-next', 'wallet-end']);
  assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), [current.id]);
});

test('unrelated assets in a discarded wallet probe leave the collection candidate budget intact', async () => {
  let calls = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (!body.params.grouping) {
      calls++;
      return fullWalletPage(body);
    }
    return rpcCursorSearchResult(body, body.params.grouping[1] === CARD_COLLECTION
      ? [cardAsset('first', 1), cardAsset('second', 2)] : []);
  };
  const response = await handleRequest(request('/inventory'), env(), { ...quietDependencies(providerFetch), inventoryMaxCandidates: 2 });
  assert.equal(response.status, 200);
  assert.equal(calls, 1);
  assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), [assetId('first'), assetId('second')]);
});

test('a completed devnet probe charges only shop collections against the shared candidate limit', async () => {
  const cards = [cardAsset('mainnet-one', 1), cardAsset('mainnet-two', 2)];
  const devnetCollection = getPreorderConfig('mi_note_cards_devnet')!.collection;
  for (const collection of [OWNER, devnetCollection]) {
    const providerFetch: ProviderFetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      if (new URL(String(input)).hostname === 'devnet.helius-rpc.com') {
        return rpcCursorSearchResult(body, [unknownAsset('devnet-candidate', collection)]);
      }
      if (!body.params.grouping) return fullWalletPage(body);
      return rpcCursorSearchResult(body, body.params.grouping[1] === CARD_COLLECTION ? cards : []);
    };
    const response = await handleRequest(request('/inventory', { owner: OWNER, includeDevnet: true }), env(),
      { ...quietDependencies(providerFetch), inventoryMaxCandidates: cards.length });
    assert.equal(response.status, collection === OWNER ? 200 : 502);
    if (response.ok) {
      assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map(item => item.id), cards.map(card => card.id));
    }
  }
});

test('resumed devnet searches charge only candidates for failed collections across all pages', async () => {
  const mainnet = [cardAsset('mainnet-first', 1), cardAsset('mainnet-second', 2)];
  const config = getPreorderConfig('mi_note_cards_devnet')!;
  const preorder = (index: number) => ({
    id: assetId(`resumed-preorder-${index}`), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: config.collection }],
    content: { json_uri: preorderMetadataUri(config, index) },
  });
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (new URL(String(input)).hostname !== 'devnet.helius-rpc.com') return rpcCursorSearchResult(body, mainnet);
    if (body.params.grouping) return body.params.grouping[1] === config.collection
      ? new Response(null, { status: 503 }) : rpcCursorSearchResult(body, []);
    if (!body.params.cursor) return fullWalletPage(body, preorder(1));
    if (body.params.cursor === 'wallet-next') return rpcResult(body.id, { cursor: 'end',
      items: [unknownAsset('unrelated', OWNER), unknownAsset('stale', DEPLOYMENT_DROPS.clear_cards_devnet_v3.collectionMint), preorder(2)] });
    return rpcResult(body.id, { items: [] });
  };
  for (const limit of [4, 3]) {
    const response = await handleRequest(request('/inventory', { owner: OWNER, includeDevnet: true }), env(),
      { ...quietDependencies(providerFetch), inventoryMaxCandidates: limit });
    assert.equal(response.status, limit === 4 ? 200 : 502);
    if (response.ok) {
      const { items } = await response.json() as { items: { id: string }[] };
      assert.deepEqual(items.map(item => item.id).sort(), [...mainnet, preorder(1), preorder(2)].map(asset => asset.id).sort());
    }
  }
});

test('the candidate cap counts overlapping wallet and grouped assets once when the wallet resumes', async () => {
  const assets = Array.from(
    { length: 3_001 },
    (_, index) => unknownAsset(`large-grouped-${index}`, CARD_COLLECTION),
  );
  let ungroupedCalls = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const collection = body.params?.grouping?.[1];
    if (collection === DEPLOYMENT_DROPS.clear_cards.collectionMint) return new Response(null, { status: 503 });
    if (body.params?.grouping && collection !== CARD_COLLECTION) return rpcCursorSearchResult(body, []);
    if (!body.params?.grouping) ungroupedCalls += 1;
    const cursor = typeof body.params.cursor === 'string' ? body.params.cursor : '';
    const page = cursor ? Number(cursor.slice(cursor.lastIndexOf('-') + 1)) : 0;
    const items = assets.slice(page * body.params.limit, (page + 1) * body.params.limit);
    return rpcResult(body.id, {
      limit: body.params.limit,
      total: assets.length,
      ...(items.length ? { cursor: `large-grouped-${page + 1}` } : {}),
      items,
    });
  };
  const response = await handleRequest(request('/inventory'), env(), { ...quietDependencies(providerFetch), inventoryMaxCandidates: assets.length });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, items: [] });
  assert.equal(ungroupedCalls, Math.ceil(assets.length / 250) + 1);
});

test('expected asset IDs recover partial index lag after one complete wallet search', async () => {
  const indexedId = assetId('expected-indexed-pack');
  const recoveredId = assetId('expected-recovered-pack');
  const logs: Record<string, unknown>[] = [];
  let batchCalls = 0;
  let ungroupedCalls = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getAssetBatch') {
      batchCalls += 1;
      assert.deepEqual(body.params, {
        ids: [indexedId, recoveredId],
      });
      return rpcResult(body.id, [
        { ...cardAsset(indexedId, 184), ownership: { owner: OWNER } },
        { ...cardAsset(recoveredId, 185), ownership: { owner: OWNER } },
      ]);
    }
    if (!body.params.grouping) ungroupedCalls += 1;
    return !body.params.grouping
      ? rpcCursorSearchResult(body, [cardAsset(indexedId, 184)])
      : rpcCursorSearchResult(body, []);
  };
  const response = await handleRequest(request('/inventory', {
    owner: OWNER,
    expectedAssetIds: { 'mainnet-beta': [indexedId, recoveredId] },
  }), env(), {
    ...quietDependencies(providerFetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await response.json() as any).items.map((item: any) => item.id),
    [indexedId, recoveredId],
  );
  assert.equal(batchCalls, 1);
  assert.equal(ungroupedCalls, 2);
  assert.equal(logs[0]?.expectedAssetIds, 2);
  assert.equal(logs[0]?.expectedAssetResolved, 1);
  assert.equal(logs[0]?.expectedAssetRecoveryFailures, 0);
});

test('one missing expected asset does not discard a valid batch sibling', async () => {
  const missingId = assetId('expected-missing-sibling');
  const recoveredId = assetId('expected-valid-sibling');
  const batchCalls: string[][] = [];
  const logs: Record<string, unknown>[] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
    batchCalls.push(body.params.ids);
    if (body.params.ids.includes(missingId)) {
      return rpcError(body.id, -32004, 'Asset not found');
    }
    return rpcResult(body.id, [
      { ...cardAsset(recoveredId, 184), ownership: { owner: OWNER } },
    ]);
  };
  const response = await handleRequest(request('/inventory', {
    owner: OWNER,
    expectedAssetIds: { 'mainnet-beta': [missingId, recoveredId] },
  }), env(), {
    ...quietDependencies(providerFetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as any).items.map((item: any) => item.id), [recoveredId]);
  assert.deepEqual(batchCalls, [[missingId, recoveredId], [missingId], [recoveredId]]);
  assert.equal(logs[0]?.expectedAssetResolved, 1);
  assert.equal(logs[0]?.expectedAssetRecoveryFailures, 1);
});

test('expected asset recovery validates ownership, burn state, drop, and cluster', async () => {
  const recoveredId = assetId('expected-valid-pack');
  const wrongOwnerId = assetId('expected-wrong-owner-pack');
  const missingOwnerId = assetId('expected-missing-owner-pack');
  const burnedId = assetId('expected-burned-pack');
  const missingBurnStateId = assetId('expected-missing-burn-state-pack');
  const wrongInterfaceId = assetId('expected-wrong-interface-pack');
  const wrongDropId = assetId('expected-wrong-drop-pack');
  const wrongClusterId = assetId('expected-wrong-cluster-pack');
  const otherOwner = assetId('expected-other-owner');
  const logs: Record<string, unknown>[] = [];
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
    assert.equal(Object.hasOwn(body.params, 'options'), false);
    const hostname = new URL(String(input)).hostname;
    if (hostname === 'devnet.helius-rpc.com') {
      return rpcResult(body.id, [
        { ...cardAsset(wrongClusterId, 184), ownership: { owner: OWNER } },
      ]);
    }
    return rpcResult(body.id, [
      { ...cardAsset(recoveredId, 184), ownership: { owner: OWNER } },
      { ...cardAsset(wrongOwnerId, 185), ownership: { owner: otherOwner } },
      cardAsset(missingOwnerId, 186),
      { ...cardAsset(burnedId, 187), burnt: true, ownership: { owner: OWNER } },
      {
        id: missingBurnStateId,
        interface: 'MplCoreAsset',
        grouping: [{ group_key: 'collection', group_value: CARD_COLLECTION }],
        ownership: { owner: OWNER },
        content: { metadata: { name: 'blind box' } },
      },
      { ...cardAsset(wrongInterfaceId, 188), interface: 'V1_NFT', ownership: { owner: OWNER } },
      { ...unknownAsset(wrongDropId, OWNER), ownership: { owner: OWNER } },
    ]);
  };
  const response = await handleRequest(request('/inventory', {
    owner: OWNER,
    includeDevnet: true,
    expectedAssetIds: {
      'mainnet-beta': [
        recoveredId,
        wrongOwnerId,
        missingOwnerId,
        burnedId,
        missingBurnStateId,
        wrongInterfaceId,
        wrongDropId,
      ],
      devnet: [wrongClusterId],
    },
  }), env(), {
    ...quietDependencies(providerFetch),
    log: (entry) => logs.push(entry),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as any).items.map((item: any) => item.id), [recoveredId]);
  assert.equal(logs[0]?.expectedAssetIds, 8);
  assert.equal(logs[0]?.expectedAssetResolved, 1);
  assert.equal(logs[0]?.expectedAssetRecoveryFailures, 0);
});

test('expected asset recovery is single-attempt, optional, and budget bounded', async (context) => {
  const expectedId = assetId('expected-soft-recovery');

  await context.test('provider failure is soft and never retried', async () => {
    let batchCalls = 0;
    const logs: Record<string, unknown>[] = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
      batchCalls += 1;
      return new Response('unavailable', { status: 503 });
    };
    const response = await handleRequest(request('/inventory', {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [expectedId] },
    }), env(), {
      ...quietDependencies(providerFetch),
      log: (entry) => logs.push(entry),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, items: [] });
    assert.equal(batchCalls, 1);
    assert.equal(logs[0]?.expectedAssetRecoveryFailures, 1);
  });

  await context.test('malformed batch output skips the whole cluster result', async () => {
    const logs: Record<string, unknown>[] = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
      return rpcResult(body.id, [
        { ...cardAsset(expectedId, 184), ownership: { owner: OWNER } },
        { ...cardAsset('expected-unrequested-result', 185), ownership: { owner: OWNER } },
      ]);
    };
    const response = await handleRequest(request('/inventory', {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [expectedId] },
    }), env(), {
      ...quietDependencies(providerFetch),
      log: (entry) => logs.push(entry),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, items: [] });
    assert.equal(logs[0]?.expectedAssetRecoveryFailures, 1);
    assert.equal(logs[0]?.expectedAssetResolved, 0);
  });

  await context.test('extra null batch entries skip the whole cluster result', async () => {
    const logs: Record<string, unknown>[] = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
      return rpcResult(body.id, [
        { ...cardAsset(expectedId, 184), ownership: { owner: OWNER } },
        null,
      ]);
    };
    const response = await handleRequest(request('/inventory', {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [expectedId] },
    }), env(), {
      ...quietDependencies(providerFetch),
      log: (entry) => logs.push(entry),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, items: [] });
    assert.equal(logs[0]?.expectedAssetRecoveryFailures, 1);
    assert.equal(logs[0]?.expectedAssetResolved, 0);
  });

  await context.test('attempt timeout is soft and uses one call', async () => {
    let batchCalls = 0;
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
      batchCalls += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        );
      });
    };
    const response = await handleRequest(request('/inventory', {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [expectedId] },
    }), env(), {
      ...quietDependencies(providerFetch),
      expectedAssetRecoveryTimeoutMs: 5,
      providerTimeoutMs: 100,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, items: [] });
    assert.equal(batchCalls, 1);
  });

  await context.test('overall deadline remains fatal during optional recovery', async () => {
    let batchCalls = 0;
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
      batchCalls += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        );
      });
    };
    const response = await handleRequest(request('/inventory', {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [expectedId] },
    }), env(), {
      ...quietDependencies(providerFetch),
      expectedAssetRecoveryTimeoutMs: 100,
      providerTimeoutMs: 10,
    });
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-timeout' });
    assert.equal(batchCalls, 1);
  });

  await context.test('candidate capacity skips the whole cluster result', async () => {
    const logs: Record<string, unknown>[] = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'searchAssets') return rpcCursorSearchResult(body, []);
      return rpcResult(body.id, [
        { ...cardAsset(expectedId, 184), ownership: { owner: OWNER } },
      ]);
    };
    const response = await handleRequest(request('/inventory', {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [expectedId] },
    }), env(), {
      ...quietDependencies(providerFetch),
      inventoryMaxCandidates: 0,
      log: (entry) => logs.push(entry),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, items: [] });
    assert.equal(logs[0]?.expectedAssetRecoveryFailures, 1);
    assert.equal(logs[0]?.expectedAssetResolved, 0);
  });

  await context.test('response capacity preserves the authoritative wallet result', async () => {
    const indexedId = assetId('expected-budget-indexed');
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'getAssetBatch') {
        return rpcResult(body.id, [
          { ...cardAsset(expectedId, 185), ownership: { owner: OWNER } },
        ]);
      }
      return !body.params.grouping
        ? rpcCursorSearchResult(body, [cardAsset(indexedId, 184)])
        : rpcCursorSearchResult(body, []);
    };
    const baseline = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(baseline.status, 200);
    const baselineText = await baseline.text();
    const logs: Record<string, unknown>[] = [];
    const response = await handleRequest(request('/inventory', {
      owner: OWNER,
      expectedAssetIds: { 'mainnet-beta': [expectedId] },
    }), env(), {
      ...quietDependencies(providerFetch),
      inventoryMaxResponseBodyBytes: new TextEncoder().encode(baselineText).byteLength,
      log: (entry) => logs.push(entry),
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), baselineText);
    assert.equal(logs[0]?.expectedAssetRecoveryFailures, 1);
    assert.equal(logs[0]?.expectedAssetResolved, 0);
  });
});

test('failed fallbacks and incomplete grouped pagination fail the whole refresh', async () => {
  const failedFallback: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (!body.params?.grouping) return new Response('unavailable', { status: 503 });
    if (body.params.grouping[1] === CARD_COLLECTION) return new Response('unavailable', { status: 503 });
    return rpcCursorSearchResult(body, []);
  };
  const fallbackResponse = await handleRequest(request('/inventory'), env(), quietDependencies(failedFallback));
  assert.equal(fallbackResponse.status, 502);

  let malformedFallbackCalls = 0;
  const malformedFirstResult: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (!body.params?.grouping) {
      malformedFallbackCalls += 1;
      return fullWalletPage(body);
    }
    if (body.params.grouping[1] === CARD_COLLECTION) return rpcResult(body.id, { items: 'invalid' });
    return rpcCursorSearchResult(body, []);
  };
  const malformedResponse = await handleRequest(request('/inventory'), env(), quietDependencies(malformedFirstResult));
  assert.equal(malformedResponse.status, 502);
  assert.equal(malformedFallbackCalls, 1);

  const laterPageFailure: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const collection = body.params?.grouping?.[1];
    if (!collection) return fullWalletPage(body);
    if (collection !== CARD_COLLECTION) return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
    if (!body.params.cursor) {
      return rpcResult(body.id, {
        cursor: 'later-page',
        limit: body.params.limit,
        total: 1001,
        items: [unknownAsset('unknown-first', CARD_COLLECTION)],
      });
    }
    return rpcError(body.id, -32603, 'permanent provider error');
  };
  const paginationResponse = await handleRequest(request('/inventory'), env(), quietDependencies(laterPageFailure));
  assert.equal(paginationResponse.status, 502);
});

test('inventory follows cursors while treating totals as advisory', async (context) => {
  await context.test('short first page continues via its cursor', async () => {
    const requestedCursors: Array<string | undefined> = [];
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const collection = body.params?.grouping?.[1];
      if (collection) return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
      requestedCursors.push(body.params.cursor);
      if (!body.params.cursor) {
        return rpcResult(body.id, {
          cursor: 'short-page-2',
          limit: body.params.limit,
          total: 2,
          items: [unknownAsset('short-page-unknown', CARD_COLLECTION)],
        });
      }
      if (body.params.cursor === 'short-page-2') {
        return rpcResult(body.id, {
          cursor: 'short-page-3',
          limit: body.params.limit,
          total: 1,
          grand_total: 9_999,
          items: [cardAsset('short-page-pack', 184)],
        });
      }
      return rpcResult(body.id, { items: [], total: 0 });
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    assert.deepEqual(requestedCursors, [undefined, 'short-page-2', 'short-page-3']);
    assert.deepEqual((await response.json() as any).items.map((item: any) => item.id), [assetId('short-page-pack')]);
  });

  await context.test('rejects a nonempty page without a cursor', async () => {
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const collection = body.params?.grouping?.[1];
      if (collection) return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
      return rpcResult(body.id, {
        limit: body.params.limit,
        items: [cardAsset('missing-total-pack', 184)],
      });
    };
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
  });

  for (const scenario of ['empty', 'duplicate', 'changing-total'] as const) {
    await context.test(`${scenario} second page`, async () => {
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        const collection = body.params?.grouping?.[1];
        if (collection) return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
        if (!body.params.cursor) {
          return rpcResult(body.id, {
            cursor: 'scenario-page-2',
            limit: body.params.limit,
            total: 2,
            items: [unknownAsset('page-one', CARD_COLLECTION)],
          });
        }
        if (scenario === 'empty') return rpcResult(body.id, { items: [], total: 2 });
        if (scenario === 'duplicate') return rpcResult(body.id, { cursor: 'scenario-page-3', items: [unknownAsset('page-one', CARD_COLLECTION)] });
        if (body.params.cursor === 'scenario-page-2') {
          return rpcResult(body.id, { cursor: 'scenario-page-3', total: 3, items: [unknownAsset('page-two', CARD_COLLECTION)] });
        }
        return rpcResult(body.id, { total: 1, items: [] });
      };
      const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
      assert.equal(response.status, scenario === 'duplicate' ? 502 : 200);
    });
  }
});

test('whole-wallet fallback cursor-paginates through more than 1,000 unrelated assets', async () => {
  const fallbackCursors: Array<string | undefined> = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.params?.grouping) {
      return body.params.grouping[1] === CARD_COLLECTION
        ? new Response('unavailable', { status: 503 })
        : rpcCursorSearchResult(body, []);
    }
    fallbackCursors.push(body.params.cursor);
    const page = body.params.cursor ? Number(String(body.params.cursor).slice('wallet-'.length)) : 0;
    if (page === 5) return rpcResult(body.id, { items: [] });
    const items = Array.from(
      { length: 250 },
      (_, index) => unknownAsset(`fallback-unrelated-${page}-${index}`, OWNER),
    );
    if (page === 4) items[249] = cardAsset('fallback-whale-pack', 184);
    return rpcResult(body.id, {
      cursor: `wallet-${page + 1}`,
      limit: 250,
      total: page % 2 === 0 ? 1_000 : 1,
      items,
    });
  };
  const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.deepEqual(fallbackCursors, [undefined, 'wallet-1', 'wallet-2', 'wallet-3', 'wallet-4', 'wallet-5']);
  assert.deepEqual((await response.json() as any).items.map((item: any) => item.id), [assetId('fallback-whale-pack')]);
});

test('initial 408 and 504 failures use one required cluster fallback, but an overall deadline does not', async (context) => {
  await context.test('timeouts on both search paths preserve the provider timeout response', async () => {
    const response = await handleRequest(request('/inventory'), env(), quietDependencies(async () =>
      new Response(null, { status: 504 })));
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-timeout' });
  });
  for (const status of [408, 504]) {
    await context.test(`HTTP ${status}`, async () => {
      let groupedAttempts = 0;
      let fallbackCalls = 0;
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        const collection = body.params?.grouping?.[1];
        if (collection === CARD_COLLECTION) {
          groupedAttempts += 1;
          return new Response('provider timeout', { status });
        }
        if (!body.params?.grouping) {
          fallbackCalls += 1;
          return body.params.cursor ? rpcCursorSearchResult(body, []) : fullWalletPage(body, cardAsset(`fallback-${status}`, 184));
        }
        return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
      };
      const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
      assert.equal(response.status, 200);
      assert.equal(groupedAttempts, 2);
      assert.equal(fallbackCalls, 2);
      assert.deepEqual((await response.json() as any).items.map((item: any) => item.id), [assetId(`fallback-${status}`)]);
    });
  }

  await context.test('overall provider deadline', async () => {
    let fallbackCalls = 0;
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const collection = body.params?.grouping?.[1];
      if (!body.params?.grouping) {
        fallbackCalls += 1;
        return fullWalletPage(body);
      }
      if (collection === CARD_COLLECTION) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
      return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
    };
    const response = await handleRequest(request('/inventory'), env(), {
      ...quietDependencies(providerFetch),
      providerTimeoutMs: 5,
    });
    assert.equal(response.status, 504);
    assert.equal(fallbackCalls, 1);
  });
});

test('constructed success bodies are rejected when exact Worker-side validation fails', async () => {
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const collection = body.params?.grouping?.[1];
    return rpcCursorSearchResult(body, [unknownAsset(`sentinel-${collection}`, collection)]);
  };
  const response = await handleRequest(request('/inventory'), env(), {
    ...quietDependencies(providerFetch),
    validateInventoryResponse: (_value: unknown): _value is never => false,
  });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
});

test('transient provider errors retry once and provider deadlines return 504', async () => {
  let attempts = 0;
  const retryDelays: number[] = [];
  const retrying: ProviderFetch = async (_input, init) => {
    attempts += 1;
    const body = JSON.parse(String(init?.body));
    if (attempts === 1) return new Response('temporarily unavailable', { status: 503 });
    return rpcCursorSearchResult(body, []);
  };
  const retried = await handleRequest(request('/inventory'), env(), {
    ...quietDependencies(retrying),
    randomUint32: () => 17,
    sleep: async (milliseconds) => {
      retryDelays.push(milliseconds);
    },
  });
  assert.equal(retried.status, 200);
  assert.equal(attempts, 3);
  assert.deepEqual(retryDelays, [117]);

  const hanging: ProviderFetch = async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const timedOut = await handleRequest(request('/inventory'), env(), {
    ...quietDependencies(hanging),
    providerTimeoutMs: 5,
  });
  assert.equal(timedOut.status, 504);
  assert.deepEqual(await timedOut.json(), { ok: false, error: 'provider-timeout' });
});

test('fresh attempt budgets allow multi-wave inventory work beyond one attempt window', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  context.mock.method(performance, 'now', () => now);
  const attemptStarts: number[] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    attemptStarts.push(now);
    await new Promise((resolve) => setTimeout(resolve, 4));
    const body = JSON.parse(String(init?.body));
    const collection = body.params?.grouping?.[1];
    if (!collection) return fullWalletPage(body);
    return rpcCursorSearchResult(body, [unknownAsset(`fresh-${collection}`, collection)]);
  };
  let completed = false;
  const pending = handleRequest(request('/inventory'), env(), {
    ...quietDependencies(providerFetch),
    providerAttemptTimeoutMs: 10,
    providerTimeoutMs: 100,
  }).finally(() => { completed = true; });
  for (let tick = 0; tick < 30 && !completed; tick++) {
    await new Promise((resolve) => setImmediate(resolve));
    now += 4;
    context.mock.timers.tick(4);
  }
  assert.equal(completed, true, 'Inventory must finish within its simulated overall budget');
  const response = await pending;
  assert.equal(response.status, 200);
  assert.ok(Math.max(...attemptStarts) - Math.min(...attemptStarts) > 10);
});

test('provider deadlines while reading streamed inventory and pending bodies return 504', async () => {
  for (const incoming of [
    request('/inventory'),
    request('/inventory', { owner: OWNER }, { Accept: SHOP_INVENTORY_STREAM_TYPE }),
    request('/pending-open-boxes'),
  ]) {
    const hangingBody: ProviderFetch = async (_input, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener(
          'abort',
          () => controller.error(new DOMException('aborted', 'AbortError')),
          { once: true },
        );
      },
    }));
    const response = await handleRequest(incoming, env(), {
      ...quietDependencies(hangingBody),
      providerTimeoutMs: 5,
    });
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-timeout' });
  }
});

function u32Le(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

function u64Le(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

function buildPendingRecord(
  owner: PublicKey,
  boxAsset: PublicKey,
  dudeAssets: readonly PublicKey[],
  config?: PublicKey,
): string {
  const bytes = new Uint8Array([
    ...PENDING_OPEN_BOX_DISCRIMINATOR,
    ...owner.toBytes(),
    ...boxAsset.toBytes(),
    ...u32Le(dudeAssets.length),
    ...dudeAssets.flatMap((asset) => Array.from(asset.toBytes())),
    ...u64Le(123n),
    9,
    ...(config ? config.toBytes() : []),
  ]);
  return Buffer.from(bytes).toString('base64');
}

function unmatchedPendingDudeCount(drops: readonly { itemsPerBox: number }[]): number {
  const count = Array.from(
    { length: BOX_MINTER_MAX_ITEMS_PER_BOX - BOX_MINTER_MIN_OPENABLE_ITEMS_PER_BOX + 1 },
    (_, index) => index + BOX_MINTER_MIN_OPENABLE_ITEMS_PER_BOX,
  ).find(candidate => drops.every(drop => drop.itemsPerBox !== candidate));
  assert.ok(count, 'The legacy fallback fixture requires an unmatched openable card count');
  return count;
}

function pendingMetadataFixture(dropId: string) {
  const config = DEPLOYMENT_DROPS[dropId];
  const scope = listShopPendingOpenProgramScopes(true).find(scope => scope.drops.some(drop => drop.dropId === dropId))!;
  const drop = scope.drops.find(drop => drop.dropId === dropId)!;
  const box = PublicKey.findProgramAddressSync([Buffer.from(dropId), Buffer.from('metadata-box')], PublicKey.default)[0];
  const pending = PublicKey.findProgramAddressSync([Buffer.from('open'), box.toBuffer()], new PublicKey(scope.boxMinterProgramId))[0];
  const dudes = Array.from({ length: drop.itemsPerBox }, (_, index) =>
    PublicKey.findProgramAddressSync([box.toBuffer(), Buffer.from([index])], PublicKey.default)[0]);
  const paths = dropPathsFromBase(config.metadataBase, config.metadataPathFormat);
  return {
    scope, drop,
    record: { pubkey: pending.toBase58(), account: { data: [buildPendingRecord(new PublicKey(OWNER), box, dudes,
      drop.boxMinterConfigPda ? new PublicKey(drop.boxMinterConfigPda) : undefined), 'base64'] } },
    asset: {
      id: box.toBase58(), interface: 'MplCoreAsset', burnt: false, ownership: { owner: PublicKey.default.toBase58() },
      grouping: [{ group_key: 'collection', group_value: drop.collectionMint }],
      content: { json_uri: `${paths.boxesJsonBase}9.json`, metadata: { name: `${dropId} pack #9` },
        links: { image: `https://images.example/${dropId}/9.webp` } },
    },
  };
}

test('pending box metadata is opt-in and batches both Mi Note networks with ordinary and legacy drops', async () => {
  const fixtures = ['mi_note_cards', 'mi_note_cards_devnet', 'card_nft_2', 'little_swag_boxes'].map(pendingMetadataFixture);
  for (const includeBoxMetadata of [false, true]) {
    const batches: string[][] = [];
    const providerFetch: ProviderFetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      const cluster = new URL(String(input)).hostname === 'devnet.helius-rpc.com' ? 'devnet' : 'mainnet-beta';
      const scoped = fixtures.filter(fixture => fixture.drop.solanaCluster === cluster);
      if (body.method === 'getProgramAccounts') {
        return rpcResult(body.id, scoped.filter(fixture => fixture.scope.boxMinterProgramId === body.params[0]).map(fixture => fixture.record));
      }
      assert.equal(body.method, 'getAssetBatch');
      batches.push(body.params.ids);
      assert.deepEqual(new Set(body.params.ids), new Set(scoped.map(fixture => fixture.asset.id)));
      return rpcResult(body.id, scoped.map(fixture => fixture.asset));
    };
    const response = await handleRequest(request('/pending-open-boxes', {
      owner: OWNER, includeDevnet: true, ...(includeBoxMetadata ? { includeBoxMetadata: true } : {}),
    }), env(), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    const payload = await response.json() as { items: ShopPendingOpenBox[] };
    assert.equal(payload.items.length, fixtures.length);
    assert.equal(batches.length, includeBoxMetadata ? 2 : 0);
    for (const fixture of fixtures) {
      const item = payload.items.find(item => item.boxAssetId === fixture.asset.id)!;
      assert.equal(item.dropId, fixture.drop.dropId);
      if (includeBoxMetadata) {
        assert.equal(item.boxId, '9');
        assert.equal(item.name, fixture.asset.content.metadata.name);
        assert.equal(item.rawImage, fixture.asset.content.links.image);
      } else {
        assert.deepEqual(Object.keys(item).sort(), ['boxAssetId', 'createdSlot', 'dropId', 'dudeAssetIds', 'pendingPda']);
      }
    }
  }
});

test('unavailable or mismatched optional box metadata keeps authoritative pending opens visible', async context => {
  const fixture = pendingMetadataFixture('mi_note_cards');
  for (const scenario of ['missing', 'other-drop', 'other-asset', 'unavailable', 'timeout'] as const) {
    await context.test(scenario, async () => {
      let metadataCalls = 0;
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.method === 'getProgramAccounts') return rpcResult(body.id,
          body.params[0] === fixture.scope.boxMinterProgramId ? [fixture.record] : []);
        assert.equal(body.method, 'getAssetBatch');
        metadataCalls += 1;
        if (scenario === 'unavailable') return new Response('', { status: 503 });
        if (scenario === 'timeout') return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
        const asset = scenario === 'other-drop'
          ? { ...pendingMetadataFixture('card_nft_2').asset, id: fixture.asset.id }
          : scenario === 'other-asset' ? { ...fixture.asset, id: PublicKey.default.toBase58() } : null;
        return rpcResult(body.id, asset ? [asset] : []);
      };
      const response = await handleRequest(request('/pending-open-boxes', { owner: OWNER, includeBoxMetadata: true }), env(), {
        ...quietDependencies(providerFetch), expectedAssetRecoveryTimeoutMs: 5,
      });
      assert.equal(response.status, 200);
      const payload = await response.json() as { items: ShopPendingOpenBox[] };
      assert.equal(payload.items.length, 1);
      assert.equal(payload.items[0].boxAssetId, fixture.asset.id);
      assert.equal(payload.items[0].dropId, fixture.drop.dropId);
      assert.equal(payload.items[0].boxId, undefined);
      assert.equal(payload.items[0].name, undefined);
      assert.equal(metadataCalls, 1);
    });
  }
});

test('pending metadata still respects the overall provider deadline and response size budget', async context => {
  const fixture = pendingMetadataFixture('mi_note_cards');
  for (const scenario of ['deadline', 'response-size'] as const) {
    await context.test(scenario, async () => {
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (scenario === 'deadline') return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
        if (body.method === 'getProgramAccounts') return rpcResult(body.id,
          body.params[0] === fixture.scope.boxMinterProgramId ? [fixture.record] : []);
        assert.equal(body.method, 'getAssetBatch');
        return rpcResult(body.id, [fixture.asset]);
      };
      const response = await handleRequest(request('/pending-open-boxes', { owner: OWNER, includeBoxMetadata: true }), env(), {
        ...quietDependencies(providerFetch),
        ...(scenario === 'deadline' ? { providerTimeoutMs: 5, expectedAssetRecoveryTimeoutMs: 1000 }
          : { inventoryMaxResponseBodyBytes: 200 }),
      });
      assert.equal(response.status, scenario === 'deadline' ? 504 : 502);
      assert.deepEqual(await response.json(), { ok: false, error: scenario === 'deadline' ? 'provider-timeout' : 'provider-unavailable' });
    });
  }
});

test('optional pending metadata yields the remaining request budget to authoritative pending rows', async context => {
  const fixture = pendingMetadataFixture('mi_note_cards');
  for (const scanDelayMs of [0, 125]) {
    await context.test(`scan delay ${scanDelayMs}ms`, async () => {
      let metadataCalls = 0;
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.method === 'getProgramAccounts') {
          await new Promise(resolve => setTimeout(resolve, scanDelayMs));
          return rpcResult(body.id, body.params[0] === fixture.scope.boxMinterProgramId ? [fixture.record] : []);
        }
        assert.equal(body.method, 'getAssetBatch');
        metadataCalls += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      };
      const response = await handleRequest(request('/pending-open-boxes', { owner: OWNER, includeBoxMetadata: true }), env(), {
        ...quietDependencies(providerFetch), providerTimeoutMs: 200, expectedAssetRecoveryTimeoutMs: 1000,
      });
      assert.equal(response.status, 200);
      const payload = await response.json() as { items: ShopPendingOpenBox[] };
      assert.equal(payload.items.length, 1);
      assert.equal(payload.items[0].boxAssetId, fixture.asset.id);
      assert.equal(payload.items[0].boxId, undefined);
      assert.equal(metadataCalls, scanDelayMs === 0 ? 1 : 0);
    });
  }
});

test('optional pending display metadata does not weaken required legacy drop resolution', async () => {
  const fixture = pendingMetadataFixture('card_nft_2');
  const count = unmatchedPendingDudeCount(fixture.scope.drops);
  const dudes = Array.from({ length: count }, (_, index) => new PublicKey(new Uint8Array(32).fill(index + 1)));
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getProgramAccounts') return rpcResult(body.id,
      body.params[0] === fixture.scope.boxMinterProgramId ? [{ ...fixture.record, account: {
        data: [buildPendingRecord(new PublicKey(OWNER), new PublicKey(fixture.asset.id), dudes), 'base64'],
      } }] : []);
    assert.equal(body.method, 'getAssetBatch');
    return new Response('', { status: 503 });
  };
  const response = await handleRequest(request('/pending-open-boxes', { owner: OWNER, includeBoxMetadata: true }), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
});

test('pending opens keep valid legacy rows while omitting count-mismatched and non-openable records', async () => {
  const owner = new PublicKey(OWNER);
  const boxAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-box')], PublicKey.default)[0];
  const mismatchedBoxAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-mismatched-box')], PublicKey.default)[0];
  const nonOpenableBoxAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-non-openable-box')], PublicKey.default)[0];
  const dudeAssets = Array.from({ length: 3 }, (_, index) =>
    PublicKey.findProgramAddressSync([Buffer.from(`shop-api-dude-${index}`)], PublicKey.default)[0]);
  const sharedScope = listShopPendingOpenProgramScopes(false).find((scope) => scope.drops.some(drop => drop.dropId === 'card_nft_2'));
  assert.ok(sharedScope);
  const validLegacyDrop = sharedScope.drops.find((drop) => drop.dropId === 'card_nft_2');
  assert.ok(validLegacyDrop);
  const mismatchedDudeAssets = Array.from({ length: unmatchedPendingDudeCount(sharedScope.drops) }, (_, index) =>
    PublicKey.findProgramAddressSync([Buffer.from(`shop-api-mismatched-dude-${index}`)], PublicKey.default)[0]);
  const nonOpenableDrop = sharedScope.drops.find((drop) => drop.dropId === 'drifella_shirt');
  assert.ok(nonOpenableDrop?.boxMinterConfigPda);
  const nonOpenableConfig = new PublicKey(nonOpenableDrop.boxMinterConfigPda);
  let batchCalls = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getProgramAccounts') {
      assert.equal(body.params[1].commitment, 'confirmed');
      return rpcResult(body.id, body.params[0] === sharedScope.boxMinterProgramId ? [
        {
          pubkey: PublicKey.findProgramAddressSync([Buffer.from('shop-api-pending')], PublicKey.default)[0].toBase58(),
          account: { data: [buildPendingRecord(owner, boxAsset, dudeAssets), 'base64'] },
        },
        {
          pubkey: PublicKey.findProgramAddressSync([Buffer.from('shop-api-mismatched-pending')], PublicKey.default)[0].toBase58(),
          account: { data: [buildPendingRecord(owner, mismatchedBoxAsset, mismatchedDudeAssets), 'base64'] },
        },
        {
          pubkey: PublicKey.findProgramAddressSync([Buffer.from('shop-api-non-openable-pending')], PublicKey.default)[0].toBase58(),
          account: { data: [buildPendingRecord(owner, nonOpenableBoxAsset, [], nonOpenableConfig), 'base64'] },
        },
      ] : []);
    }
    if (body.method === 'getAssetBatch') {
      batchCalls += 1;
      assert.deepEqual(body.params.ids, [boxAsset.toBase58(), mismatchedBoxAsset.toBase58()]);
      assert.deepEqual(body.params.options, { showUnverifiedCollections: true });
      assert.equal(Object.hasOwn(body.params.options, 'showGrandTotal'), false);
      const mismatchedTarget = sharedScope.drops.find((drop) => drop.dropId === 'drifella_shirt');
      assert.ok(mismatchedTarget);
      return rpcResult(body.id, [
        {
          id: boxAsset.toBase58(),
          grouping: [{ group_key: 'collection', group_value: validLegacyDrop.collectionMint }],
          content: { json_uri: `${validLegacyDrop.metadataBase}/b1.json`, metadata: { name: 'pack 1' } },
        },
        {
          id: mismatchedBoxAsset.toBase58(),
          grouping: [{ group_key: 'collection', group_value: mismatchedTarget.collectionMint }],
          content: { json_uri: `${mismatchedTarget.metadataBase}/b1.json`, metadata: { name: 'shirt 1' } },
        },
      ]);
    }
    return rpcResult(body.id, null);
  };
  const response = await handleRequest(request('/pending-open-boxes'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const payload = await response.json() as any;
  assert.equal(batchCalls, 1);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].dropId, 'card_nft_2');
  assert.equal(payload.items[0].createdSlot, 123);
});

test('pending opens fail closed on malformed required program records and candidate identifiers', async (context) => {
  const owner = new PublicKey(OWNER);
  const otherOwner = PublicKey.findProgramAddressSync([Buffer.from('shop-api-other-owner')], PublicKey.default)[0];
  const boxAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-malformed-box')], PublicKey.default)[0];
  const dudeAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-malformed-dude')], PublicKey.default)[0];
  const pendingPda = PublicKey.findProgramAddressSync([Buffer.from('shop-api-malformed-pending')], PublicKey.default)[0].toBase58();
  const sharedScope = listShopPendingOpenProgramScopes(false).find((scope) => scope.drops.length > 1);
  assert.ok(sharedScope);
  const validData = buildPendingRecord(owner, boxAsset, [dudeAsset]);
  const scenarios: Array<{ name: string; entry: unknown }> = [
    {
      name: 'undecodable account data',
      entry: {
        pubkey: pendingPda,
        account: {
          data: [Buffer.from([...PENDING_OPEN_BOX_DISCRIMINATOR, ...owner.toBytes()]).toString('base64'), 'base64'],
        },
      },
    },
    {
      name: 'missing pending PDA',
      entry: { account: { data: [validData, 'base64'] } },
    },
    {
      name: 'invalid pending PDA',
      entry: { pubkey: 'not-a-solana-address', account: { data: [validData, 'base64'] } },
    },
    {
      name: 'owner inconsistent with the filtered query',
      entry: {
        pubkey: pendingPda,
        account: { data: [buildPendingRecord(otherOwner, boxAsset, [dudeAsset]), 'base64'] },
      },
    },
  ];

  for (const scenario of scenarios) {
    await context.test(scenario.name, async () => {
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.method !== 'getProgramAccounts') throw new Error('unexpected provider method');
        return rpcResult(body.id, body.params[0] === sharedScope.boxMinterProgramId ? [scenario.entry] : []);
      };
      const response = await handleRequest(request('/pending-open-boxes'), env(), quietDependencies(providerFetch));
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
    });
  }
});

test('pending opens intentionally filter structurally valid records for unknown shared-program configs', async () => {
  const owner = new PublicKey(OWNER);
  const boxAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-unknown-config-box')], PublicKey.default)[0];
  const dudeAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-unknown-config-dude')], PublicKey.default)[0];
  const pendingPda = PublicKey.findProgramAddressSync([Buffer.from('shop-api-unknown-config-pending')], PublicKey.default)[0].toBase58();
  const unknownConfig = PublicKey.findProgramAddressSync([Buffer.from('shop-api-unknown-config')], PublicKey.default)[0];
  const sharedScope = listShopPendingOpenProgramScopes(false).find((scope) => scope.drops.length > 1);
  assert.ok(sharedScope);
  assert.equal(sharedScope.drops.some((drop) => drop.boxMinterConfigPda === unknownConfig.toBase58()), false);
  let batchCalls = 0;
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getProgramAccounts') {
      return rpcResult(body.id, body.params[0] === sharedScope.boxMinterProgramId ? [{
        pubkey: pendingPda,
        account: { data: [buildPendingRecord(owner, boxAsset, [dudeAsset], unknownConfig), 'base64'] },
      }] : []);
    }
    if (body.method === 'getAssetBatch') batchCalls += 1;
    return rpcResult(body.id, []);
  };
  const response = await handleRequest(request('/pending-open-boxes'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, items: [] });
  assert.equal(batchCalls, 0);
});

test('pending opens omit missing or unresolved assets but reject unexpected and duplicate identifiers', async (context) => {
  const owner = new PublicKey(OWNER);
  const boxAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-ambiguous-box')], PublicKey.default)[0];
  const otherAsset = PublicKey.findProgramAddressSync([Buffer.from('shop-api-other-asset')], PublicKey.default)[0];
  const pendingPda = PublicKey.findProgramAddressSync([Buffer.from('shop-api-ambiguous-pending')], PublicKey.default)[0].toBase58();
  const sharedScope = listShopPendingOpenProgramScopes(false).find((scope) => scope.drops.some(drop => drop.dropId === 'card_nft_2'));
  assert.ok(sharedScope);
  const dudeAssets = Array.from({ length: unmatchedPendingDudeCount(sharedScope.drops) }, (_, index) =>
    PublicKey.findProgramAddressSync([Buffer.from(`shop-api-ambiguous-dude-${index}`)], PublicKey.default)[0]);
  const scenarios: Array<{ name: string; assets: unknown[]; status: 200 | 502 }> = [
    { name: 'missing requested asset', assets: [], status: 200 },
    { name: 'unresolved requested asset', assets: [unknownAsset(boxAsset.toBase58(), OWNER)], status: 200 },
    { name: 'mismatched asset identifier', assets: [unknownAsset(otherAsset.toBase58(), OWNER)], status: 502 },
    {
      name: 'duplicate requested asset identifier',
      assets: [
        unknownAsset(boxAsset.toBase58(), OWNER),
        unknownAsset(boxAsset.toBase58(), OWNER),
      ],
      status: 502,
    },
  ];

  for (const scenario of scenarios) {
    await context.test(scenario.name, async () => {
      let batchCalls = 0;
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.method === 'getProgramAccounts') {
          return rpcResult(body.id, body.params[0] === sharedScope.boxMinterProgramId ? [{
            pubkey: pendingPda,
            account: { data: [buildPendingRecord(owner, boxAsset, dudeAssets), 'base64'] },
          }] : []);
        }
        if (body.method === 'getAssetBatch') {
          batchCalls += 1;
          assert.deepEqual(body.params.ids, [boxAsset.toBase58()]);
          return rpcResult(body.id, scenario.assets);
        }
        throw new Error('unexpected provider method');
      };
      const response = await handleRequest(request('/pending-open-boxes'), env(), quietDependencies(providerFetch));
      assert.equal(response.status, scenario.status);
      assert.deepEqual(
        await response.json(),
        scenario.status === 200
          ? { ok: true, items: [] }
          : { ok: false, error: 'provider-unavailable' },
      );
      assert.equal(batchCalls, 1);
    });
  }
});

test('Mi Note routes require Ethereum verification and preserve private GET CORS', async (context) => {
  const database = new DatabaseSync(':memory:');
  database.exec(readFileSync(new URL('../ops-migrations/0001_current_schema.sql', import.meta.url), 'utf8'));
  database.exec(readFileSync(new URL('../ops-migrations/0007_mi_note_auth.sql', import.meta.url), 'utf8'));
  context.after(() => database.close());
  const commerce = createCommerceD1Harness();
  context.after(() => commerce.database.close());
  const address = '0x000533f50ddd7f2fc4efd06137b0c1a12cfb7bb9';
  const requestEnv = { ...env({ opsDb: sqliteD1Database(database), commerceDb: commerce.db, alchemyApiKey: 'alchemy-test-key' }), OPENSEA_API_KEY: 'opensea-test-key' };
  let providerCalls = 0;
  const dependencies: RequestDependencies = { cache: null, log: () => {}, providerFetch: async (input) => {
    providerCalls += 1;
    return new URL(String(input)).hostname === 'api.opensea.io'
      ? Response.json({ nfts: [], next: null })
      : Response.json({ ownedNfts: [] });
  } };
  for (const origin of ['https://mons.shop', 'http://localhost:5173']) {
    const sessionId = crypto.randomUUID();
    const secret = origin === 'https://mons.shop' ? 'A'.repeat(43) : 'B'.repeat(43);
    const token = `mons_mi_note_v1.${sessionId}.${secret}`;
    const now = Date.now();
    const anonymousId = crypto.randomUUID();
    const anonymousSecret = `${secret.slice(0, -1)}z`;
    database.prepare('INSERT INTO anonymous_auth_sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      anonymousId, await sha256Hex(anonymousSecret), `anon:${anonymousId}`, new URL(origin).hostname, now, now, now + 30 * 24 * 60 * 60 * 1000,
    );
    database.prepare('INSERT INTO auth_wallet_bindings VALUES (?, ?, ?, 1, NULL, NULL)').run(`anon:${anonymousId}`, OWNER, now);
    const cookieName = origin.startsWith('https:') ? '__Host-mons_anon_v1' : 'mons_anon_dev_v1';
    database.prepare('INSERT INTO mi_note_auth_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      sessionId, crypto.randomUUID(), await sha256Hex(secret), address, 'mi_note_cards_devnet', origin, now, now + 3_600_000,
    );
    for (const path of ['/preorders/availability', '/mi-note-cards']) {
      const url = `https://api.mons.shop${path}?preorderId=mi_note_cards_devnet`;
      const before = providerCalls;
      const missing = await handleRequest(new Request(url, { headers: { Origin: origin } }), requestEnv, dependencies);
      assert.equal(missing.status, 401);
      assert.equal(providerCalls, before);
      const response = await handleRequest(new Request(url, { headers: { Origin: origin, [MI_NOTE_SESSION_HEADER]: token } }), requestEnv, dependencies);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
      assert.match(response.headers.get('Access-Control-Allow-Headers') || '', /X-Mi-Note-Session/);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      const body = await response.json() as { items?: unknown[] };
      if (path === '/preorders/availability') assert.deepEqual(body.items, []);
      if (path === '/preorders/availability') {
        const signedInRead = await handleRequest(new Request(`https://api.mons.shop${path}`, {
          method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Mons-CSRF': '1',
            Cookie: `${cookieName}=mons_anon_v1.${anonymousId}.${anonymousSecret}`, [MI_NOTE_SESSION_HEADER]: token },
          body: JSON.stringify({ preorderId: 'mi_note_cards_devnet' }),
        }), requestEnv, dependencies);
        assert.equal(signedInRead.status, 200);
      }
      const forwarded = new Request(`${origin}${path}?preorderId=mi_note_cards_devnet`, {
        headers: { Referer: `${origin}/mi_note_cards_devnet`, [MI_NOTE_SESSION_HEADER]: token },
      });
      assert.equal(forwarded.headers.has('Origin'), false);
      assert.equal((await handleRequest(forwarded, requestEnv, dependencies)).status, 200);
      const wrongDrop = await handleRequest(new Request(url.replace('mi_note_cards_devnet', 'mi_note_cards'), {
        headers: { Origin: origin, [MI_NOTE_SESSION_HEADER]: token },
      }), requestEnv, dependencies);
      assert.equal(wrongDrop.status, 401);
      const preflight = await handleRequest(new Request(url, { method: 'OPTIONS', headers: { Origin: origin } }), requestEnv, dependencies);
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
      assert.match(preflight.headers.get('Access-Control-Allow-Headers') || '', /X-Mi-Note-Session/);
      const invalidOrigin = await handleRequest(new Request(url, { headers: { Origin: 'https://example.com', [MI_NOTE_SESSION_HEADER]: token } }), requestEnv, dependencies);
      assert.equal(invalidOrigin.status, 403);
      assert.equal(invalidOrigin.headers.has('Access-Control-Allow-Origin'), false);
      const unsupported = await handleRequest(new Request(url, { method: 'PUT', headers: { Origin: origin } }), requestEnv, dependencies);
      assert.equal(unsupported.status, 405);
    }
  }
});

test('public inventory includes preorder assets and excludes other devnet collections in fallback queries', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const unrelated = listShopInventoryCollectionScopes(true).find((scope) => scope.solanaCluster === 'devnet' && scope.collectionMint !== preorder.collection)!;
  const source = {
    id: assetId('mi-note-preorder'), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: preorder.collection }],
    content: { json_uri: preorderMetadataUri(preorder, 167), metadata: { name: 'Preorder #167' } },
  };
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    const devnet = new URL(String(input)).hostname === 'devnet.helius-rpc.com';
    if (devnet && body.params?.grouping) return new Response('', { status: 503 });
    if (!devnet) return rpcResult(body.id, { items: [] });
    return rpcCursorSearchResult(body, [source, {
      ...cardAsset('unrelated-devnet', 1), grouping: [{ group_key: 'collection', group_value: unrelated.collectionMint }],
    }, { ...source, id: assetId('another-owner-preorder'), ownership: { owner: unrelated.collectionMint } }]);
  };
  const response = await handleRequest(request('/inventory'), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ id: string; kind: string; preorderId: number }> };
  assert.deepEqual(body.items.map((item) => [item.id, item.kind, item.preorderId]), [[source.id, 'preorder', 167]]);
});

test('devnet failures preserve public mainnet inventory and surface when devnet is explicitly requested', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  for (const includeDevnet of [false, true]) {
    let failedCalls = 0;
    const providerFetch: ProviderFetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      const devnet = new URL(String(input)).hostname === 'devnet.helius-rpc.com';
      if (devnet && (!body.params?.grouping || body.params.grouping[1] === preorder.collection)) {
        failedCalls += 1;
        return new Response('', { status: 503 });
      }
      return rpcCursorSearchResult(body, !body.params.grouping
        ? [cardAsset('mainnet-during-devnet-outage', 1)] : []);
    };
    const response = await handleRequest(request('/inventory', { owner: OWNER, includeDevnet }), env(), quietDependencies(providerFetch));
    if (includeDevnet) {
      assert.equal(response.status, 502);
    } else {
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map((item) => item.id),
        [assetId('mainnet-during-devnet-outage')]);
    }
    assert.equal(failedCalls, 4);
  }
});

test('stalled devnet preorder requests are bounded without losing completed mainnet inventory', async () => {
  for (const overallDeadlineWins of [false, true]) {
    let aborted = false;
    const providerFetch: ProviderFetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      if (new URL(String(input)).hostname === 'devnet.helius-rpc.com') {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(init.signal?.reason);
          }, { once: true });
        });
      }
      return rpcCursorSearchResult(body, !body.params.grouping
        ? [cardAsset('mainnet-during-devnet-stall', 1)] : []);
    };
    const response = await handleRequest(request('/inventory'), env(), {
      ...quietDependencies(providerFetch),
      expectedAssetRecoveryTimeoutMs: overallDeadlineWins ? 500 : 10,
      providerTimeoutMs: overallDeadlineWins ? 100 : 1000,
    });
    assert.equal(aborted, true);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map((item) => item.id),
      [assetId('mainnet-during-devnet-stall')]);
  }
});

test('ordinary devnet drop failures remain fatal when devnet inventory is explicitly requested', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const ordinary = listShopInventoryCollectionScopes(true).find((scope) =>
    scope.solanaCluster === 'devnet' && scope.collectionMint !== preorder.collection)!;
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (new URL(String(input)).hostname === 'devnet.helius-rpc.com' &&
      (!body.params?.grouping || body.params.grouping[1] === ordinary.collectionMint)) {
      return new Response('', { status: 503 });
    }
    return rpcCursorSearchResult(body, !body.params.grouping
      ? [cardAsset('mainnet-with-required-devnet', 1)] : []);
  };
  const response = await handleRequest(request('/inventory', { owner: OWNER, includeDevnet: true }), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 502);
});

test('client cancellation still aborts the optional devnet inventory stage', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  let providerSignal: AbortSignal | null = null;
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (new URL(String(input)).hostname === 'devnet.helius-rpc.com') {
      providerSignal = init?.signal ?? null;
      started.resolve();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    return rpcCursorSearchResult(body, []);
  };
  const pending = handleRequest(new Request(request('/inventory'), { signal: controller.signal }), env(), quietDependencies(providerFetch));
  await started.promise;
  controller.abort(new Error('client disconnected during preorder loading'));
  const response = await pending;
  assert.ok(providerSignal);
  assert.equal((providerSignal as AbortSignal).aborted, true);
  assert.equal(response.status, 499);
});

test('devnet preorder resource limits preserve required inventory', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const requiredSearchPages = 2;
  let preorderCalls = 0;
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (new URL(String(input)).hostname === 'devnet.helius-rpc.com') {
      preorderCalls += 1;
      return rpcResult(body.id, {
        limit: body.params.limit, cursor: `preorders-${preorderCalls}`,
        items: Array.from({ length: 10 }, (_, index) => ({
          id: assetId(`over-budget-preorder-${preorderCalls}-${index}`),
          interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
          grouping: [{ group_key: 'collection', group_value: preorder.collection }],
          content: { json_uri: preorderMetadataUri(preorder, index + 1) },
        })),
      });
    }
    return rpcCursorSearchResult(body, !body.params.grouping
      ? [cardAsset('mainnet-with-preorder-limits', 1)] : []);
  };
  for (const limits of [
    { inventoryMaxCandidates: 1 },
    { inventoryMaxCursorPages: requiredSearchPages },
    { inventoryMaxProviderCalls: requiredSearchPages },
  ]) {
    const response = await handleRequest(request('/inventory'), env(), { ...quietDependencies(providerFetch), ...limits });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { items: { id: string }[] }).items.map((item) => item.id),
      [assetId('mainnet-with-preorder-limits')]);
  }
  assert.ok(preorderCalls > 0);
});

test('preorder queries use independent budgets and cannot overflow the final inventory response', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const requiredSearchPages = 2;
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const collection = body.params?.grouping?.[1];
    const items = !collection ? [cardAsset('budget-mainnet', 1)] : collection === preorder.collection ? [{
      id: assetId('budget-preorder'), interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
      grouping: [{ group_key: 'collection', group_value: preorder.collection }],
      content: { json_uri: preorderMetadataUri(preorder, 1) },
    }] : [];
    return rpcCursorSearchResult(body, items);
  };
  const dependencies = {
    ...quietDependencies(providerFetch),
    inventoryMaxCursorPages: requiredSearchPages,
    inventoryMaxProviderCalls: requiredSearchPages,
  };
  const response = await handleRequest(request('/inventory'), env(), dependencies);
  assert.equal(response.status, 200);
  const body = await response.json() as { ok: true; items: { id: string }[] };
  assert.deepEqual(body.items.map((item) => item.id), [assetId('budget-mainnet'), assetId('budget-preorder')]);

  const requiredBody = { ...body, items: body.items.filter((item) => item.id === assetId('budget-mainnet')) };
  const limited = await handleRequest(request('/inventory'), env(), {
    ...dependencies,
    inventoryMaxResponseBodyBytes: Buffer.byteLength(JSON.stringify(requiredBody)),
  });
  assert.equal(limited.status, 200);
  assert.deepEqual(await limited.json(), requiredBody);
});

test('new preorder inventory recovers recorded assets before DAS indexing and checks current onchain owner', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const owned = assetId('new-preorder-owned');
  const transferred = assetId('new-preorder-transferred');
  const commerceDb = d1Database(function prepare(sql) {
    const statement = {} as D1PreparedStatement;
    statement.bind = () => statement;
    statement.first = async () => ({ authority_state: 'd1', revision: 1, documents_revision: 0 }) as never;
    statement.all = async <T>() => ({ success: true, meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0 }, results: (sql.includes('commerce_preorder_orders') ? [{
      preorder_id: preorder.preorderId,
      status: 'succeeded', confirmed_slot: null,
      assets_json: JSON.stringify([{ id: 1, address: owned }, { id: 2, address: transferred }]),
    }] : []) as T[] });
    return statement;
  });
  const account = (id: number, owner: string) => {
    const string = (value: string) => {
      const bytes = Buffer.from(value);
      const size = Buffer.alloc(4); size.writeUInt32LE(bytes.length);
      return Buffer.concat([size, bytes]);
    };
    const data = Buffer.concat([Buffer.from([1]), new PublicKey(owner).toBuffer(), Buffer.from([2]),
      new PublicKey(preorder.collection).toBuffer(), string(`Preorder #${id}`), string(preorderMetadataUri(preorder, id)), Buffer.from([0])]);
    return { owner: MPL_CORE_PROGRAM_ADDRESS, executable: false, data: [data.toString('base64'), 'base64'] };
  };
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getMultipleAccounts') {
      assert.deepEqual(body.params[0], [owned, transferred]);
      assert.equal(body.params[1].commitment, 'finalized');
      return rpcResult(body.id, { context: { slot: 1234 }, value: [account(1, OWNER), account(2, preorder.collection)] });
    }
    return rpcResult(body.id, { items: [] });
  };
  const response = await handleRequest(request('/inventory'), env({ commerceDb }), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ id: string; kind: string }> };
  assert.deepEqual(body.items.map((item) => [item.id, item.kind]), [[owned, 'preorder']]);
  const bounded = await handleRequest(request('/inventory'), env({ commerceDb }), {
    ...quietDependencies(providerFetch), inventoryMaxResponseBodyBytes: 30,
  });
  assert.equal(bounded.status, 200);
  assert.deepEqual(await bounded.json(), { ok: true, items: [] });
});

test('preorder indexing recovery failure preserves successfully fetched inventory', async () => {
  const commerceDb = d1Database(function prepare(sql) {
    if (sql.includes('commerce_preorder_orders')) throw new Error('D1 recovery unavailable');
    return { first: async () => ({ authority_state: 'd1', revision: 1, documents_revision: 0 }) } as D1PreparedStatement;
  });
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    return rpcCursorSearchResult(body, !body.params.grouping ? [cardAsset('mainnet-kept', 1)] : []);
  };
  const response = await handleRequest(request('/inventory'), env({ commerceDb }), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ id: string }> };
  assert.deepEqual(body.items.map((item) => item.id), [assetId('mainnet-kept')]);
});

test('preorder recovery shares recent history across address batches and starts the first reads together', async () => {
  const config = getPreorderConfig('mi_note_cards')!;
  const assets = Array.from({ length: 17 }, (_, index) => ({ id: index + 1, address: assetId(`shared-preorder-${index}`) }));
  const firstRequestedStarted = Promise.withResolvers<void>();
  let recentReads = 0;
  const requestedBatches: string[][] = [];
  const commerceDb = d1Database((sql) => {
    const statement = {} as D1PreparedStatement;
    let bindings: unknown[] = [];
    statement.bind = (...values) => { bindings = values; return statement; };
    statement.first = async () => ({ authority_state: 'd1', revision: 1, documents_revision: 0 }) as never;
    statement.all = async <T>() => {
      let selected = [] as typeof assets;
      if (sql.includes('ORDER BY preorder.created_at_ms DESC LIMIT 15')) {
        recentReads += 1;
        await firstRequestedStarted.promise;
        selected = assets.slice(-15).reverse();
      } else if (sql.includes('json_each(?) AS expected')) {
        const addresses = JSON.parse(String(bindings.at(-1))) as string[];
        requestedBatches.push(addresses);
        firstRequestedStarted.resolve();
        selected = assets.filter(asset => addresses.includes(asset.address));
      }
      return { success: true,
        meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0 },
        results: selected.map(asset => ({ preorder_id: config.preorderId, status: 'succeeded', confirmed_slot: 500 + asset.id,
          assets_json: JSON.stringify([asset]) })) as T[],
      };
    };
    return statement;
  });
  const checkedBatches: string[][] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getMultipleAccounts') {
      const addresses = body.params[0] as string[];
      checkedBatches.push(addresses);
      assert.equal(body.params[1].commitment, 'finalized');
      const selected = addresses.map(address => assets.find(asset => asset.address === address)!);
      assert.equal(body.params[1].minContextSlot, Math.max(...selected.map(asset => 500 + asset.id)));
      return rpcResult(body.id, { context: { slot: 1000 },
        value: selected.map(asset => preorderInventoryAccount(config.preorderId, asset.id)),
      });
    }
    return rpcCursorSearchResult(body, !body.params.grouping ? assets.map(asset => ({
      id: asset.address, interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
      grouping: [{ group_key: 'collection', group_value: config.collection }],
      content: { json_uri: preorderMetadataUri(config, asset.id) },
    })) : []);
  };
  const response = await handleRequest(request('/inventory', {
    owner: OWNER, includePreorderResolutions: true, includePreorderResolutionSlots: true,
  }), env({ commerceDb }), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const body = await response.json() as import('../../../../shared/shopApi.ts').ShopInventoryResponse;
  const addresses = assets.map(asset => asset.address);
  assert.equal(recentReads, 1);
  assert.deepEqual(requestedBatches, [addresses.slice(0, 15), addresses.slice(15)]);
  assert.deepEqual(checkedBatches, requestedBatches);
  assert.deepEqual(body.items.map(item => [item.id, item.kind]), addresses.map(address => [address, 'preorder']));
  assert.deepEqual(body.resolvedPreorderAssetIds, addresses.slice(0, 15));
  assert.deepEqual(body.preorderAssetResolutions, addresses.slice(0, 15).map(id => ({ id, slot: 1000, owned: true })));
});

test('completed preorder inventory survives failed or timed-out indexing recovery', async (context) => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const source = {
    id: assetId('preorder-kept-after-recovery'), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: preorder.collection }],
    content: { json_uri: preorderMetadataUri(preorder, 167) },
  };
  for (const failure of ['error', 'recovery-timeout', 'overall-timeout'] as const) {
    await context.test(failure, async () => {
      let recoveryStarted = false;
      const commerceDb = d1Database(() => {
        const statement = {} as D1PreparedStatement;
        statement.bind = () => statement;
        statement.all = async () => {
          recoveryStarted = true;
          if (failure === 'error') throw new Error('D1 recovery unavailable');
          return new Promise(() => undefined);
        };
        return statement;
      });
      const providerFetch: ProviderFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        const collection = body.params?.grouping?.[1];
        return rpcCursorSearchResult(body, collection === preorder.collection ? [source]
          : !collection ? [cardAsset('mainnet-kept-after-recovery', 1)] : []);
      };
      const response = await handleRequest(request('/inventory'), env({ commerceDb }), {
        ...quietDependencies(providerFetch),
        expectedAssetRecoveryTimeoutMs: failure === 'overall-timeout' ? 1000 : 50,
        providerTimeoutMs: failure === 'overall-timeout' ? 100 : 2000,
      });
      assert.equal(recoveryStarted, true);
      assert.equal(response.status, 200);
      const body = await response.json() as { items: Array<{ id: string }> };
      assert.deepEqual(body.items.map((item) => item.id), [assetId('mainnet-kept-after-recovery'), source.id]);
    });
  }
});

test('streamed inventory preserves mainnet on an indexing deadline but honors client cancellation', async () => {
  const preorder = getPreorderConfig('mi_note_cards')!;
  const source = {
    id: assetId('streamed-mainnet-preorder'), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: preorder.collection }],
    content: { json_uri: preorderMetadataUri(preorder, 167) },
  };
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let recoveryStarted = false;
    const commerceDb = d1Database(sql => {
      const statement = {} as D1PreparedStatement;
      statement.bind = () => statement;
      statement.all = async () => {
        if (sql.includes('json_each(?) AS expected')) {
          recoveryStarted = true;
          if (cancel) controller.abort();
        }
        return new Promise(() => undefined);
      };
      return statement;
    });
    const providerFetch: ProviderFetch = async (_input, init) =>
      rpcCursorSearchResult(JSON.parse(String(init?.body)), [source]);
    const incoming = request('/inventory', { owner: OWNER }, { Accept: SHOP_INVENTORY_STREAM_TYPE });
    const response = await handleRequest(new Request(incoming, { signal: controller.signal }), env({ commerceDb }), {
      ...quietDependencies(providerFetch), providerTimeoutMs: 100, expectedAssetRecoveryTimeoutMs: 1000,
    });
    assert.equal(recoveryStarted, true);
    assert.equal(response.status, cancel ? 499 : 200);
    if (cancel) continue;
    assert.equal(response.headers.get('Content-Type'), SHOP_INVENTORY_STREAM_TYPE);
    const mainnet = JSON.parse((await response.text()).split('\n')[0]) as ShopInventoryResponse;
    assert.deepEqual(mainnet.items.map(item => item.id), [source.id]);
  }
});

test('streamed inventory preserves completed devnet on an indexing deadline but honors cancellation', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const preorder = indexedPreorder('mi_note_cards_devnet', 1);
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    return rpcCursorSearchResult(body, body.params.grouping ? [preorder] : []);
  };
  for (const stop of ['deadline', 'client', 'stream']) {
    const controller = new AbortController();
    const recovery = Promise.withResolvers<void>();
    const commerceDb = preorderInventoryRecoveryDb([]);
    const prepare = commerceDb.prepare;
    commerceDb.prepare = sql => {
      const statement = prepare(sql);
      if (sql.includes('json_each(?) AS expected')) statement.all = async () => {
        recovery.resolve();
        return new Promise(() => undefined);
      };
      return statement;
    };
    const incoming = request('/inventory', { owner: OWNER }, { Accept: SHOP_INVENTORY_STREAM_TYPE });
    const response = await handleRequest(new Request(incoming, { signal: controller.signal }), env({ commerceDb }), {
      ...quietDependencies(providerFetch), providerTimeoutMs: 100, expectedAssetRecoveryTimeoutMs: 1000,
    });
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false);
    await recovery.promise;
    if (stop === 'client') controller.abort();
    if (stop === 'stream') await reader.cancel();
    context.mock.timers.tick(100);
    const second = await reader.read();
    assert.equal(second.done, stop !== 'deadline');
    if (stop === 'deadline') {
      const extra = JSON.parse(new TextDecoder().decode(second.value)) as ShopInventoryResponse;
      assert.deepEqual(extra.items.map(item => item.id), [preorder.id]);
    }
  }
});

test('incomplete preorder pagination is discarded when a later page fails', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const source = {
    id: assetId('incomplete-preorder-page'), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: preorder.collection }],
    content: { json_uri: preorderMetadataUri(preorder, 167) },
  };
  let recoveryStarted = false;
  const commerceDb = d1Database(() => {
    recoveryStarted = true;
    throw new Error('Recovery must not run after incomplete pagination');
  });
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const collection = body.params?.grouping?.[1];
    if (collection === preorder.collection && body.params.cursor) return new Response('', { status: 503 });
    return rpcCursorSearchResult(body, collection === preorder.collection ? [source]
      : !collection ? [cardAsset('mainnet-kept-after-incomplete-preorder', 1)] : []);
  };
  const response = await handleRequest(request('/inventory'), env({ commerceDb }), quietDependencies(providerFetch));
  assert.equal(recoveryStarted, false);
  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ id: string }> };
  assert.deepEqual(body.items.map((item) => item.id), [assetId('mainnet-kept-after-incomplete-preorder')]);
});

test('client cancellation during indexing recovery does not return completed preorder inventory', async () => {
  const preorder = getPreorderConfig('mi_note_cards_devnet')!;
  const controller = new AbortController();
  const recoveryStarted = Promise.withResolvers<void>();
  const commerceDb = d1Database(() => {
    const statement = {} as D1PreparedStatement;
    statement.bind = () => statement;
    statement.all = async () => {
      recoveryStarted.resolve();
      return new Promise(() => undefined);
    };
    return statement;
  });
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    return rpcCursorSearchResult(body, body.params?.grouping?.[1] === preorder.collection ? [{
      id: assetId('preorder-before-cancellation'), interface: 'MplCoreAsset', burnt: false,
      ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: preorder.collection }],
      content: { json_uri: preorderMetadataUri(preorder, 167) },
    }] : []);
  };
  const pending = handleRequest(new Request(request('/inventory'), { signal: controller.signal }),
    env({ commerceDb }), quietDependencies(providerFetch));
  await recoveryStarted.promise;
  controller.abort(new Error('Client disconnected during preorder recovery'));
  assert.equal((await pending).status, 499);
});

function preorderInventoryRecoveryDb(rows: Array<{ preorder_id: string; assets_json: string; status: 'submitted' | 'succeeded'; confirmed_slot: number | null }>): D1Database {
  return d1Database((sql) => {
    const statement = {} as D1PreparedStatement;
    statement.bind = () => statement;
    statement.all = async <T>() => ({ success: true, meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0 },
      results: (sql.includes('commerce_preorder_orders') ? rows : []) as T[] });
    return statement;
  });
}

function preorderInventoryAccount(preorderId: string, id: number, owner = OWNER) {
  const config = getPreorderConfig(preorderId)!;
  const string = (value: string) => {
    const bytes = Buffer.from(value);
    const size = Buffer.alloc(4); size.writeUInt32LE(bytes.length);
    return Buffer.concat([size, bytes]);
  };
  const data = Buffer.concat([Buffer.from([1]), new PublicKey(owner).toBuffer(), Buffer.from([2]),
    new PublicKey(config.collection).toBuffer(), string(`Preorder #${id}`), string(preorderMetadataUri(config, id)), Buffer.from([0])]);
  return { owner: MPL_CORE_PROGRAM_ADDRESS, executable: false, data: [data.toString('base64'), 'base64'] };
}

function indexedPreorder(preorderId: string, id: number) {
  const config = getPreorderConfig(preorderId)!;
  return {
    id: assetId(`${preorderId}-indexed-${id}`), interface: 'MplCoreAsset', burnt: false,
    ownership: { owner: OWNER }, grouping: [{ group_key: 'collection', group_value: config.collection }],
    content: { json_uri: preorderMetadataUri(config, id) },
  };
}

function mainnetCardPage(body: { id: string; params: { cursor?: string; limit: number } }, cardCount: number) {
  const offset = Number(body.params.cursor ?? 0);
  const count = Math.min(body.params.limit, cardCount - offset);
  return rpcResult(body.id, {
    limit: body.params.limit, ...(count ? { cursor: String(offset + count) } : {}),
    items: Array.from({ length: count }, (_, index) => cardAsset(`full-mainnet-${offset + index}`, 1)),
  });
}

for (const stream of [false, true]) test(stream
  ? 'a full mainnet inventory retains devnet absence proofs beyond the first recovery batch'
  : 'legacy inventory checks transferred mainnet preorders after a completed devnet scan overflows',
  async () => {
    const mainnet = indexedPreorder('mi_note_cards', 1);
    const cardCount = stream ? SHOP_API_MAX_RESPONSE_ITEMS : SHOP_API_MAX_RESPONSE_ITEMS - 1;
    const devnet = Array.from({ length: SHOP_EXPECTED_ASSET_IDS_MAX + 1 }, (_, index) =>
      indexedPreorder('mi_note_cards_devnet', index + 1));
    const absent = devnet.at(-1)!.id;
    const commerceDb = preorderInventoryRecoveryDb((stream ? devnet : [mainnet]).map((item, index) => ({
      preorder_id: stream ? 'mi_note_cards_devnet' : 'mi_note_cards', status: 'succeeded', confirmed_slot: 200,
      assets_json: JSON.stringify([{ address: item.id, id: index + 1 }]),
    })));
    const providerFetch: ProviderFetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'getMultipleAccounts') return rpcResult(body.id, {
        context: { slot: 250 }, value: body.params[0].map((address: string) => {
          if (address === mainnet.id) return preorderInventoryAccount('mi_note_cards', 1, CARD_COLLECTION);
          return address === absent ? null : preorderInventoryAccount('mi_note_cards_devnet', devnet.findIndex(item => item.id === address) + 1);
        }),
      });
      if (new URL(String(input)).hostname === 'devnet.helius-rpc.com') return rpcCursorSearchResult(body, devnet);
      if (!body.params.grouping) return fullWalletPage(body);
      if (body.params.grouping[1] !== CARD_COLLECTION) {
        return rpcCursorSearchResult(body, !stream && body.params.grouping[1] === mainnet.grouping[0].group_value ? [mainnet] : []);
      }
      return mainnetCardPage(body, cardCount);
    };
    const response = await handleRequest(request('/inventory', stream ? {
      owner: OWNER, includePreorderResolutions: true, includePreorderResolutionSlots: true,
    } : { owner: OWNER }, stream ? { Accept: SHOP_INVENTORY_STREAM_TYPE } : {}), env({ commerceDb }), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    const lines = (await response.text()).trim().split('\n');
    const first = JSON.parse(lines[0]) as ShopInventoryResponse;
    assert.equal(first.items.length, cardCount);
    assert.ok(!first.items.some(item => item.id === mainnet.id));
    assert.equal(lines.length, stream ? 2 : 1);
    if (stream) assert.deepEqual(JSON.parse(lines[1]), { partial: {
      ok: true, items: [], resolvedPreorderAssetIds: [absent], preorderAssetResolutions: [{ id: absent, slot: 250, owned: false }],
    } });
  });

for (const cluster of ['mainnet-beta', 'devnet']) test(`streamed ${cluster} prioritizes absences when only the proof limit is exceeded`, async () => {
  const devnet = cluster === 'devnet';
  const preorderId = devnet ? 'mi_note_cards_devnet' : 'mi_note_cards';
  const [owned, transferred] = [1, 2].map(id => indexedPreorder(preorderId, id));
  const requested = Array.from({ length: SHOP_EXPECTED_ASSET_IDS_MAX - 1 }, (_, index) => assetId(`requested-absence-${index}`));
  const commerceDb = preorderInventoryRecoveryDb([
    { preorder_id: preorderId, status: 'succeeded', confirmed_slot: 200,
      assets_json: JSON.stringify([{ address: owned.id, id: 1 }, { address: transferred.id, id: 2 }]) },
    { preorder_id: devnet ? 'mi_note_cards' : 'mi_note_cards_devnet', status: 'succeeded', confirmed_slot: 200,
      assets_json: JSON.stringify(requested.map((address, index) => ({ address, id: index + 1 }))) },
  ]);
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getAssetBatch') return rpcResult(body.id, []);
    if (body.method === 'getMultipleAccounts') return rpcResult(body.id, {
      context: { slot: 250 }, value: body.params[0].map((address: string) => {
        if (address === owned.id) return preorderInventoryAccount(preorderId, 1);
        return address === transferred.id ? preorderInventoryAccount(preorderId, 2, CARD_COLLECTION) : null;
      }),
    });
    const isDevnet = new URL(String(input)).hostname === 'devnet.helius-rpc.com';
    return rpcCursorSearchResult(body, isDevnet === devnet ? [owned, transferred] : []);
  };
  const response = await handleRequest(request('/inventory', {
    owner: OWNER, includePreorderResolutions: true, includePreorderResolutionSlots: true,
    expectedAssetIds: devnet ? { 'mainnet-beta': requested } : { devnet: requested },
  }, { Accept: SHOP_INVENTORY_STREAM_TYPE }), env({ commerceDb }), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const parts = (await response.text()).trim().split('\n').map(line => JSON.parse(line) as ShopInventoryResponse);
  assert.deepEqual(parts[devnet ? 0 : 1].resolvedPreorderAssetIds, requested);
  const limited = parts[devnet ? 1 : 0];
  assert.deepEqual(limited.items.map(item => item.id), [owned.id]);
  assert.deepEqual(limited.resolvedPreorderAssetIds, [transferred.id]);
  assert.deepEqual(limited.preorderAssetResolutions, [{ id: transferred.id, slot: 250, owned: false }]);
});

test('streamed devnet overflow keeps a requested ownership proof ahead of an unrelated absence', async () => {
  const cardCount = SHOP_API_MAX_RESPONSE_ITEMS - 1;
  const mainnet = Array.from({ length: SHOP_EXPECTED_ASSET_IDS_MAX - 1 }, (_, index) => assetId(`mainnet-absence-${index}`));
  const devnet = [1, 2, 3].map(id => indexedPreorder('mi_note_cards_devnet', id));
  const [requested, stale] = devnet;
  const commerceDb = preorderInventoryRecoveryDb([
    { preorder_id: 'mi_note_cards', status: 'succeeded', confirmed_slot: 200,
      assets_json: JSON.stringify(mainnet.map((address, index) => ({ address, id: index + 1 }))) },
    { preorder_id: 'mi_note_cards_devnet', status: 'succeeded', confirmed_slot: 200,
      assets_json: JSON.stringify(devnet.map((item, index) => ({ address: item.id, id: index + 1 }))) },
  ]);
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    const isDevnet = new URL(String(input)).hostname === 'devnet.helius-rpc.com';
    if (body.method === 'getAssetBatch') return rpcResult(body.id, []);
    if (body.method === 'getMultipleAccounts') return rpcResult(body.id, {
      context: { slot: 250 }, value: body.params[0].map((address: string) =>
        !isDevnet || address === stale.id ? null : preorderInventoryAccount('mi_note_cards_devnet', address === requested.id ? 1 : 3)),
    });
    if (isDevnet) return rpcCursorSearchResult(body, devnet);
    if (!body.params.grouping) return fullWalletPage(body);
    return body.params.grouping[1] === CARD_COLLECTION ? mainnetCardPage(body, cardCount) : rpcCursorSearchResult(body, []);
  };
  const response = await handleRequest(request('/inventory', {
    owner: OWNER, includePreorderResolutions: true, includePreorderResolutionSlots: true,
    expectedAssetIds: { 'mainnet-beta': mainnet, devnet: [requested.id] }, preorderMinContextSlots: { [requested.id]: 249 },
  }, { Accept: SHOP_INVENTORY_STREAM_TYPE }), env({ commerceDb }), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const [first, second] = (await response.text()).trim().split('\n');
  const primary = JSON.parse(first) as ShopInventoryResponse;
  assert.equal(primary.items.length, cardCount);
  assert.deepEqual(primary.resolvedPreorderAssetIds, mainnet);
  const { partial } = JSON.parse(second) as { partial: ShopInventoryResponse };
  assert.deepEqual(partial.items.map(item => item.id), [requested.id]);
  assert.deepEqual(partial.resolvedPreorderAssetIds, [requested.id]);
  assert.deepEqual(partial.preorderAssetResolutions, [{ id: requested.id, slot: 250, owned: true }]);
});

test('streamed devnet overflow fits absence proofs within the remaining bytes without detaching owned items', async () => {
  const config = getPreorderConfig('mi_note_cards_devnet')!;
  const items = [1, 2, 3].map(id => indexedPreorder(config.preorderId, id));
  const owned = { id: items[0].id, dropId: config.preorderId, name: 'Preorder #1', kind: 'preorder',
    preorderId: 1, rawImage: preorderImageUrl(config, 1) };
  const absent = items[1].id;
  const commerceDb = preorderInventoryRecoveryDb([{
    preorder_id: config.preorderId, status: 'succeeded', confirmed_slot: 200,
    assets_json: JSON.stringify(items.map((item, index) => ({ address: item.id, id: index + 1 }))),
  }]);
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getMultipleAccounts') return rpcResult(body.id, {
      context: { slot: 250 }, value: [preorderInventoryAccount(config.preorderId, 1), null, preorderInventoryAccount(config.preorderId, 3)],
    });
    return rpcCursorSearchResult(body, body.params.grouping ? items : []);
  };
  for (const slots of [false, true]) for (const fitsItem of [false, true]) {
    const mainnet = { ok: true, items: [], ...(slots && { preorderAssetResolutions: [] }) };
    const ids = fitsItem ? [absent, owned.id] : [absent];
    const partial = { ok: true, items: fitsItem ? [owned] : [], resolvedPreorderAssetIds: ids,
      ...(slots && { preorderAssetResolutions: ids.map(id => ({ id, slot: 250, owned: id === owned.id })) }) };
    const expected = JSON.stringify(mainnet) + '\n' + JSON.stringify({ partial }) + '\n';
    const response = await handleRequest(request('/inventory', {
      owner: OWNER, includePreorderResolutions: true, ...(slots && { includePreorderResolutionSlots: true }),
    }, { Accept: SHOP_INVENTORY_STREAM_TYPE }), env({ commerceDb }), {
      ...quietDependencies(providerFetch), inventoryMaxResponseBodyBytes: Buffer.byteLength(expected),
    });
    assert.equal(await response.text(), expected);
  }
});

test('legacy preorder inventory preserves indexed assets without a known mint slot even with client slot floors', async context => {
  const config = getPreorderConfig('mi_note_cards')!;
  const address = assetId('legacy-preorder-unknown-mint-slot');
  const commerce = createCommerceD1Harness();
  context.after(() => commerce.database.close());
  const store = new PreorderStore(commerce.db);
  const prepared: StoredPreorder = { orderId: crypto.randomUUID(), requestId: crypto.randomUUID(), preorderId: config.preorderId,
    cluster: config.cluster, collection: config.collection, buyer: OWNER, ethereumAddress: '0x0000000000000000000000000000000000000001',
    status: 'prepared', cardIds: [1], assets: [{ id: 1, address }], signature: null, signedTransaction: null,
    preparedTransaction: 'prepared', blockhash: address, blockhashContextSlot: 200, lastValidBlockHeight: 300,
    expiresAtMs: 121000, createdAtMs: 1000, revision: 1 };
  await store.reserve(prepared);
  const submitted = await store.submit(prepared, { signature: SIGNATURE, transactionBase64: 'signed' }, 2000);
  const succeeded = await store.finish(submitted, 'succeeded', 3000);
  assert.equal(succeeded.confirmedSlot, null);
  const indexed = { id: address, interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
    grouping: [{ group_key: 'collection', group_value: config.collection }], content: { json_uri: preorderMetadataUri(config, 1) } };
  for (const slot of [199, 250]) {
    for (const mode of ['legacy', 'ids', 'slots'] as const) {
      await context.test(`${mode} read at slot ${slot}`, async () => {
        const providerFetch: ProviderFetch = async (_input, init) => {
          const body = JSON.parse(String(init?.body));
          if (body.method === 'getMultipleAccounts') {
            assert.deepEqual(body.params[0], [address]);
            assert.equal(body.params[1].commitment, 'finalized');
            assert.equal(body.params[1].minContextSlot, mode === 'slots' ? slot : undefined);
            return rpcResult(body.id, { context: { slot }, value: [null] });
          }
          if (body.method === 'getAssetBatch') return rpcResult(body.id, [indexed]);
          return rpcCursorSearchResult(body, !body.params.grouping ? [indexed] : []);
        };
        const response = await handleRequest(request('/inventory', { owner: OWNER,
          ...(mode !== 'legacy' ? { includePreorderResolutions: true } : {}),
          ...(mode === 'slots' ? { includePreorderResolutionSlots: true, expectedAssetIds: { 'mainnet-beta': [address] },
            preorderMinContextSlots: { [address]: slot } } : {}),
        }), env({ commerceDb: commerce.db }), quietDependencies(providerFetch));
        assert.equal(response.status, 200);
        const body = await response.json() as import('../../../../shared/shopApi.ts').ShopInventoryResponse;
        assert.deepEqual(body.items.map(item => item.id), [address]);
        assert.equal(body.resolvedPreorderAssetIds, undefined);
        assert.deepEqual(body.preorderAssetResolutions, mode === 'slots' ? [] : undefined);
        assert.deepEqual(Object.keys(body).sort(), mode === 'slots' ? ['items', 'ok', 'preorderAssetResolutions'] : ['items', 'ok']);
        assert.deepEqual(await store.get(prepared.orderId), succeeded);
        assert.equal((await store.claims(config.cluster, config.collection)).length, 1);
      });
    }
  }
});

test('legacy preorder ownership recovery remains available without emitting unknown-slot resolution receipts', async context => {
  const config = getPreorderConfig('mi_note_cards')!;
  const address = assetId('legacy-preorder-positive-recovery');
  const commerceDb = preorderInventoryRecoveryDb([{ preorder_id: config.preorderId,
    assets_json: JSON.stringify([{ id: 7, address }]), status: 'succeeded', confirmed_slot: null }]);
  const indexed = { id: address, interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
    grouping: [{ group_key: 'collection', group_value: config.collection }], content: { json_uri: preorderMetadataUri(config, 7) } };
  for (const indexedAlready of [false, true]) await context.test(indexedAlready ? 'indexed' : 'not indexed', async () => {
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'getMultipleAccounts') return rpcResult(body.id, {
        context: { slot: 250 }, value: [preorderInventoryAccount(config.preorderId, 7)],
      });
      return rpcCursorSearchResult(body, indexedAlready && !body.params.grouping ? [indexed] : []);
    };
    const response = await handleRequest(request('/inventory', {
      owner: OWNER, includePreorderResolutions: true, includePreorderResolutionSlots: true,
    }), env({ commerceDb }), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    const body = await response.json() as import('../../../../shared/shopApi.ts').ShopInventoryResponse;
    assert.deepEqual(body.items.map(item => item.id), [address]);
    assert.equal(body.resolvedPreorderAssetIds, undefined);
    assert.deepEqual(body.preorderAssetResolutions, []);
  });
});

test('preorder resolution receipts require finalized reads and remove transferred, burned, or absent stale DAS assets', async () => {
  const config = getPreorderConfig('mi_note_cards_devnet')!;
  const addresses = ['confirmed', 'transferred', 'burned', 'absent', 'malformed'].map((name) => assetId(`preorder-resolution-${name}`));
  const assets = addresses.map((address, index) => ({ id: index + 1, address }));
  const commerceDb = preorderInventoryRecoveryDb([
    { preorder_id: config.preorderId, assets_json: JSON.stringify(assets.slice(0, 1)), status: 'submitted', confirmed_slot: 100 },
    { preorder_id: config.preorderId, assets_json: JSON.stringify(assets.slice(1, 4)), status: 'succeeded', confirmed_slot: 200 },
    { preorder_id: config.preorderId, assets_json: JSON.stringify(assets.slice(4)), status: 'succeeded', confirmed_slot: 200 },
  ]);
  const indexed = assets.map((asset) => ({
    id: asset.address, interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
    grouping: [{ group_key: 'collection', group_value: config.collection }], content: { json_uri: preorderMetadataUri(config, asset.id) },
  }));
  const reads: string[] = [];
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getMultipleAccounts') {
      reads.push(body.params[1].commitment);
      const confirmed = body.params[1].commitment === 'confirmed';
      assert.equal(body.params[1].minContextSlot, confirmed ? 100 : 200);
      assert.deepEqual(body.params[0], confirmed ? addresses.slice(0, 1) : addresses.slice(1));
      return rpcResult(body.id, { context: { slot: 210 }, value: confirmed ? [preorderInventoryAccount(config.preorderId, 1)] : [
        preorderInventoryAccount(config.preorderId, 2, config.collection),
        { owner: MPL_CORE_PROGRAM_ADDRESS, executable: false, data: ['AA==', 'base64'] },
        null,
        { owner: MPL_CORE_PROGRAM_ADDRESS, executable: false, data: ['invalid base64', 'base64'] },
      ] });
    }
    if (body.method === 'getAssetBatch') return rpcResult(body.id, indexed);
    return rpcCursorSearchResult(body, body.params?.grouping?.[1] === config.collection ? indexed : []);
  };
  const response = await handleRequest(request('/inventory', {
    owner: OWNER, includePreorderResolutions: true, expectedAssetIds: { devnet: addresses },
  }), env({ commerceDb }), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  const body = await response.json() as { items: Array<{ id: string }>; resolvedPreorderAssetIds: string[] };
  assert.deepEqual(reads, ['confirmed', 'finalized']);
  assert.deepEqual(body.items.map((item) => item.id), [addresses[0], addresses[4]]);
  assert.deepEqual(body.resolvedPreorderAssetIds, addresses.slice(1, 4));
});

test('preorder inventory keeps resolution pending on stale, malformed, or failed finalized RPC reads', async (context) => {
  const config = getPreorderConfig('mi_note_cards')!;
  const address = assetId('preorder-resolution-uncertain');
  const commerceDb = preorderInventoryRecoveryDb([{ preorder_id: config.preorderId,
    assets_json: JSON.stringify([{ id: 7, address }]), status: 'succeeded', confirmed_slot: 200 }]);
  const indexed = { id: address, interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
    grouping: [{ group_key: 'collection', group_value: config.collection }], content: { json_uri: preorderMetadataUri(config, 7) } };
  for (const failure of ['stale', 'malformed', 'error'] as const) await context.test(failure, async () => {
    const providerFetch: ProviderFetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'getMultipleAccounts') {
        if (failure === 'error') throw new Error('RPC unavailable');
        return rpcResult(body.id, { context: { slot: failure === 'stale' ? 199 : 200 }, value: [failure === 'malformed'
          ? { owner: MPL_CORE_PROGRAM_ADDRESS, executable: false, data: ['AQ==', 'base64'] } : null] });
      }
      return rpcCursorSearchResult(body, !body.params.grouping ? [indexed] : []);
    };
    const response = await handleRequest(request('/inventory', { owner: OWNER, includePreorderResolutions: true }), env({ commerceDb }), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    const body = await response.json() as { items: Array<{ id: string }>; resolvedPreorderAssetIds?: string[] };
    assert.deepEqual(body.items.map((item) => item.id), [address]);
    assert.equal(body.resolvedPreorderAssetIds, undefined);
  });
});

test('preorder resolution fields are opt-in for legacy inventory clients', async () => {
  const config = getPreorderConfig('mi_note_cards')!;
  const address = assetId('preorder-resolution-legacy');
  const commerceDb = preorderInventoryRecoveryDb([{ preorder_id: config.preorderId,
    assets_json: JSON.stringify([{ id: 7, address }]), status: 'succeeded', confirmed_slot: 200 }]);
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    return body.method === 'getMultipleAccounts' ? rpcResult(body.id, { context: { slot: 200 }, value: [null] })
      : rpcCursorSearchResult(body, []);
  };
  const response = await handleRequest(request('/inventory'), env({ commerceDb }), quietDependencies(providerFetch));
  assert.deepEqual(await response.json(), { ok: true, items: [] });
  const optedIn = await handleRequest(request('/inventory', { owner: OWNER, includePreorderResolutions: true }), env({ commerceDb }), quietDependencies(providerFetch));
  assert.deepEqual(await optedIn.json(), { ok: true, items: [], resolvedPreorderAssetIds: [address] });
});

test('slot-aware preorder receipts reject older account snapshots and preserve permanent claims', async context => {
  const config = getPreorderConfig('mi_note_cards')!;
  const address = assetId('preorder-slot-proof');
  const commerce = createCommerceD1Harness();
  context.after(() => commerce.database.close());
  const store = new PreorderStore(commerce.db);
  const prepared: StoredPreorder = { orderId: crypto.randomUUID(), requestId: crypto.randomUUID(), preorderId: config.preorderId,
    cluster: config.cluster, collection: config.collection, buyer: OWNER, ethereumAddress: '0x0000000000000000000000000000000000000001',
    status: 'prepared', cardIds: [1], assets: [{ id: 1, address }], signature: null, signedTransaction: null,
    preparedTransaction: 'prepared', blockhash: address, blockhashContextSlot: 100, lastValidBlockHeight: 200,
    expiresAtMs: 121000, createdAtMs: 1000, revision: 1 };
  await store.reserve(prepared);
  const submitted = await store.submit(prepared, { signature: SIGNATURE, transactionBase64: 'signed' }, 2000);
  const succeeded = await store.finish(submitted, 'succeeded', 3000, 200);
  const claims = await store.claims(config.cluster, config.collection);
  let slot = 250;
  let owned = false;
  let indexed = true;
  let unavailable = false;
  let expectedFloor = 200;
  const indexedAsset = { id: address, interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
    grouping: [{ group_key: 'collection', group_value: config.collection }], content: { json_uri: preorderMetadataUri(config, 1) } };
  const providerFetch: ProviderFetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === 'getMultipleAccounts') {
      assert.deepEqual(body.params[0], [address]);
      assert.equal(body.params[1].commitment, 'finalized');
      assert.equal(body.params[1].minContextSlot, expectedFloor);
      if (unavailable) return Response.json({ jsonrpc: '2.0', id: body.id,
        error: { code: -32016, message: 'Minimum context slot has not been reached' } });
      return rpcResult(body.id, { context: { slot }, value: [owned ? preorderInventoryAccount(config.preorderId, 1) : null] });
    }
    if (body.method === 'getAssetBatch') return rpcResult(body.id, [indexedAsset]);
    return rpcCursorSearchResult(body, indexed && !body.params.grouping ? [indexedAsset] : []);
  };
  const body = { owner: OWNER, includePreorderResolutions: true, includePreorderResolutionSlots: true,
    expectedAssetIds: { 'mainnet-beta': [address] } };
  const load = async (floor?: number) => {
    expectedFloor = Math.max(200, floor ?? 0);
    const response = await handleRequest(request('/inventory', { ...body,
      ...(floor !== undefined ? { preorderMinContextSlots: { [address]: floor } } : {}) }),
    env({ commerceDb: commerce.db }), quietDependencies(providerFetch));
    assert.equal(response.status, 200);
    assert.deepEqual(await store.get(prepared.orderId), succeeded);
    assert.deepEqual(await store.claims(config.cluster, config.collection), claims);
    return await response.json() as import('../../../../shared/shopApi.ts').ShopInventoryResponse;
  };
  assert.deepEqual(await load(), { ok: true, items: [], resolvedPreorderAssetIds: [address],
    preorderAssetResolutions: [{ id: address, slot: 250, owned: false }] });
  owned = true;
  slot = 249;
  const stale = await load(250);
  assert.deepEqual(stale.preorderAssetResolutions, []);
  assert.equal(stale.resolvedPreorderAssetIds, undefined);
  slot = 251;
  const restored = await load(250);
  assert.deepEqual(restored.preorderAssetResolutions, [{ id: address, slot: 251, owned: true }]);
  assert.deepEqual(restored.resolvedPreorderAssetIds, [address]);
  assert.equal(restored.items[0].id, address);
  indexed = false;
  assert.deepEqual((await load(250)).preorderAssetResolutions, []);
  indexed = true;
  unavailable = true;
  const future = await load(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(future.preorderAssetResolutions, []);
  assert.equal(future.resolvedPreorderAssetIds, undefined);
  unavailable = false;
  expectedFloor = 200;
  const legacy = await handleRequest(request('/inventory', { owner: OWNER, includePreorderResolutions: true }),
    env({ commerceDb: commerce.db }), quietDependencies(providerFetch));
  const legacyBody = await legacy.json() as import('../../../../shared/shopApi.ts').ShopInventoryResponse;
  assert.deepEqual(legacyBody.resolvedPreorderAssetIds, [address]);
  assert.equal(Object.hasOwn(legacyBody, 'preorderAssetResolutions'), false);
});

test('streamed inventory keeps requested absence proofs ahead of stale indexed preorders on both clusters', async context => {
  const commerce = createCommerceD1Harness();
  context.after(() => commerce.database.close());
  const store = new PreorderStore(commerce.db);
  const clusters = [
    { config: getPreorderConfig('mi_note_cards')!, stale: assetId('stale-mainnet'), slot: 250,
      requested: [assetId('requested-mainnet')] },
    { config: getPreorderConfig('mi_note_cards_devnet')!, stale: assetId('stale-devnet'), slot: 350,
      requested: Array.from({ length: SHOP_EXPECTED_ASSET_IDS_MAX - 1 }, (_, index) => assetId(`requested-devnet-${index}`)) },
  ];
  for (const { config, stale, requested } of clusters) {
    for (const [index, address] of [stale, ...requested].entries()) {
      const orderId = `${config.cluster}-${index}`;
      const id = index + 1;
      const order = await store.reserve({
        orderId, requestId: orderId, preorderId: config.preorderId, cluster: config.cluster, collection: config.collection,
        buyer: OWNER, ethereumAddress: '0x0000000000000000000000000000000000000001',
        status: 'prepared', cardIds: [id], assets: [{ id, address }],
        signature: null, signedTransaction: null, preparedTransaction: 'prepared', blockhash: address,
        blockhashContextSlot: 100, lastValidBlockHeight: 200, expiresAtMs: 121000, createdAtMs: 1000, revision: 1,
      });
      const submitted = await store.submit(order, { signature: orderId, transactionBase64: 'signed' }, 2000);
      await store.finish(submitted, 'succeeded', 3000, 200);
    }
  }
  const providerFetch: ProviderFetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    const { config, stale, slot } = clusters[new URL(String(input)).hostname === 'devnet.helius-rpc.com' ? 1 : 0];
    if (body.method === 'getAssetBatch') return rpcResult(body.id, []);
    if (body.method === 'getMultipleAccounts') return rpcResult(body.id, {
      context: { slot }, value: body.params[0].map(() => null),
    });
    return rpcCursorSearchResult(body, [{
      id: stale, interface: 'MplCoreAsset', burnt: false, ownership: { owner: OWNER },
      grouping: [{ group_key: 'collection', group_value: config.collection }],
      content: { json_uri: preorderMetadataUri(config, 1) },
    }]);
  };
  for (const slots of [true, false]) {
    const response = await handleRequest(request('/inventory', {
      owner: OWNER, includePreorderResolutions: true,
      expectedAssetIds: { 'mainnet-beta': clusters[0].requested, devnet: clusters[1].requested },
      ...(slots ? { includePreorderResolutionSlots: true } : {}),
    }, { Accept: SHOP_INVENTORY_STREAM_TYPE }), env({ commerceDb: commerce.db }), quietDependencies(providerFetch));
    assert.equal(response.headers.get('Content-Type'), SHOP_INVENTORY_STREAM_TYPE);
    const parts = (await response.text()).trim().split('\n').map(line => JSON.parse(line) as ShopInventoryResponse);
    assert.equal(parts.length, 2);
    for (const [index, part] of parts.entries()) {
      const { requested, slot } = clusters[index];
      assert.deepEqual(part.items, []);
      assert.deepEqual(new Set(part.resolvedPreorderAssetIds), new Set(requested));
      assert.deepEqual(part.preorderAssetResolutions, slots
        ? part.resolvedPreorderAssetIds!.map(id => ({ id, slot, owned: false })) : undefined);
    }
  }
});

test('slot-floor inventory requests allow bounded 2 KiB bodies while legacy requests retain the 1 KiB limit', async () => {
  const ids = Array.from({ length: 15 }, (_, index) => assetId(`max-slot-floor-${index}`));
  const body = { owner: OWNER, includePreorderResolutions: true, includePreorderResolutionSlots: true,
    expectedAssetIds: { 'mainnet-beta': ids }, preorderMinContextSlots: Object.fromEntries(ids.map(id => [id, Number.MAX_SAFE_INTEGER])) };
  const encoded = JSON.stringify(body);
  assert.ok(Buffer.byteLength(encoded) > 1024 && Buffer.byteLength(encoded) <= 2048);
  const providerFetch: ProviderFetch = async (_input, init) => {
    const requestBody = JSON.parse(String(init?.body));
    return requestBody.method === 'getAssetBatch' ? rpcResult(requestBody.id, []) : rpcCursorSearchResult(requestBody, []);
  };
  const response = await handleRequest(request('/inventory', body), env(), quietDependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, items: [], preorderAssetResolutions: [] });
  for (const content of [`${JSON.stringify({ owner: OWNER })}${' '.repeat(1024)}`, `${encoded}${' '.repeat(2048)}`]) {
    const oversized = new Request('https://api.mons.shop/inventory', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' }, body: content });
    assert.equal((await handleRequest(oversized, env(), quietDependencies(providerFetch))).status, 400);
  }
  const invalid = await handleRequest(request('/inventory', { ...body, preorderMinContextSlots: { [assetId('not-selected-floor')]: 250 } }),
    env(), quietDependencies(async () => { throw new Error('Invalid floor must not reach provider'); }));
  assert.equal(invalid.status, 400);
});

test('inventory failure diagnostics retain safe provider codes without payloads or credentials', async () => {
  for (const [stage, providerFetch, expected] of [
    ['http', async () => new Response('private-provider-detail', { status: 403 }), { status: 403 }],
    ['rpc', async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return rpcError(body.id, -32000, 'private-provider-detail');
    }, { status: 200, rpcCode: -32000 }],
    ['body', async () => new Response('private-provider-detail', { status: 200 }), { status: 200 }],
    ['fetch', async () => { throw new Error('private-provider-detail'); }, {}],
  ] as const) {
    const logs: Record<string, unknown>[] = [];
    const response = await handleRequest(request('/inventory', { owner: OWNER }), env({ apiKey: 'private-provider-key' }), {
      ...quietDependencies(providerFetch), log: entry => logs.push(entry),
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, error: 'provider-unavailable' });
    assert.equal(logs[0]?.inventoryFailureKind, 'unavailable');
    assert.deepEqual(logs[0]?.inventoryProviderFailure, {
      method: 'searchAssets', stage, reason: stage === 'fetch' ? 'transport' : 'unavailable', ...expected,
    });
    const encoded = JSON.stringify(logs);
    assert.equal(encoded.includes('private-provider-detail'), false);
    assert.equal(encoded.includes('private-provider-key'), false);
    assert.equal(encoded.includes(OWNER), false);
  }
});

test('wallet throttling exhausts retries without starting collection lookups', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const groupings: unknown[] = [];
  const response = await handleRequest(request('/inventory'), env(), {
    ...quietDependencies(async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      groupings.push(body.params.grouping);
      return new Response(null, { status: 429 });
    }),
    sleep: async delay => { now += delay; },
  });
  assert.equal(response.status, 502);
  assert.deepEqual(groupings, [undefined, undefined, undefined, undefined]);
});

test('exhausted collection throttling does not resume the wallet scan', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  let groupedCalls = 0;
  let ungroupedCalls = 0;
  const logs: Record<string, unknown>[] = [];
  const response = await handleRequest(request('/inventory'), env(), {
    ...quietDependencies(async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      if (!body.params.grouping) { ungroupedCalls += 1; return fullWalletPage(body); }
      if (body.params?.grouping?.[1] === CARD_COLLECTION) {
        groupedCalls += 1;
        return new Response(null, { status: 429 });
      }
      return rpcCursorSearchResult(body, []);
    }), sleep: async delay => { now += delay; }, log: entry => logs.push(entry),
  });
  assert.equal(response.status, 502);
  assert.equal(groupedCalls, 4);
  assert.equal(ungroupedCalls, 1);
  assert.equal(logs[0]?.inventoryFailureKind, 'rate-limit');
  assert.equal(logs[0]?.inventoryRateLimitRetries, 3);
});

test('commerce maintenance marks passkey claim refusals without marking transfer requests', async () => {
  const paused = env({commerceState:'paused'});
  for (const [action, optIn, marked] of [
    ['claim', true, true], ['claim', false, false], ['claim/submit', false, true],
    ['transfer/submit', true, false], ['transfer/status', true, false],
  ] as const) {
    const response = await handleRequest(new Request('https://api.mons.shop/passkeys/' + action, {method:'POST',
      headers:{Origin:'https://mons.shop','X-Mons-CSRF':'1',...(optIn ? {'X-Mons-Claim-Intake':'1'} : {})},
    }),paused,quietDependencies(async () => assert.fail('Paused mutation must not dispatch')));
    assert.equal(response.status,503);
    assert.equal(response.headers.get('Retry-After'), '60');
    assert.deepEqual(await response.json(), {ok:false,error:marked ? {
      code:'unavailable',message:'NFC claiming is temporarily unavailable.',details:{claimAccepted:false,requestNotDispatched:true},
    } : 'commerce-maintenance'}, action);
  }
});
