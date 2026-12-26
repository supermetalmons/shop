import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import miNoteCatalog from '../../../../mi_note_cards.json';
import { getPreorderConfig, PREORDER_CONFIGS } from '../../../../shared/preorders.ts';
import { PREORDER_CARD_IDS } from '../../../../shared/preorderCardIds.generated.ts';
import { handlePreorderRequest, reconcilePendingPreorders } from '../src/preorders.ts';
import { PreorderStore, listPreorderInventoryAssets, listRecentPreorderInventoryAssets, publicPreorder } from '../src/preorderStore.ts';
import { MiNoteAuthError } from '../src/miNoteAuth.ts';
import { ProfileReadError } from '../src/dataAccess.ts';
import { loadMiNoteEligibility } from '../src/miNoteEligibility.ts';
import { RequestIdentityError, verifyRequestIdentity } from '../src/requestIdentity.ts';
import { handleAnonymousAuthRequest } from '../src/anonymousAuth.ts';
import { createCommerceD1Harness } from './commerceD1Harness.ts';

const config = getPreorderConfig('mi_note_cards_devnet')!;
const checkoutDefaults = PREORDER_CONFIGS.map(config => config.checkoutEnabled);
beforeEach(() => {
  for (const config of PREORDER_CONFIGS) Object.assign(config, { checkoutEnabled: true });
});
afterEach(() => {
  PREORDER_CONFIGS.forEach((config, index) => Object.assign(config, { checkoutEnabled: checkoutDefaults[index] }));
});
const preorderCardIds = miNoteCatalog.ethereumCollections.flatMap(({ tokens }) => tokens.map(({ clean_card_id }) => clean_card_id))
  .sort((left, right) => left - right);
const SIGNATURE = bs58.encode(new Uint8Array(64).fill(1));
const BUYER = Keypair.generate().publicKey.toBase58();
const OTHER = Keypair.generate().publicKey.toBase58();
const ETHEREUM = '0x0000000000000000000000000000000000000001';
const OTHER_ETHEREUM = '0x0000000000000000000000000000000000000002';
type Overrides = NonNullable<Parameters<typeof handlePreorderRequest>[3]>;

function gate() {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { ...release, started: started.promise, enter: async () => { started.resolve(); await release.promise; } };
}

function harness(options?: Parameters<typeof createCommerceD1Harness>[0]) {
  const database = createCommerceD1Harness(options);
  const store = new PreorderStore(database.db);
  let now = 1000;
  let wallet = BUYER;
  let ethereumAddress = ETHEREUM;
  let signedIn = true;
  let ownedIds = [...preorderCardIds];
  let outcome: 'pending' | 'confirmed' | 'finalized' | 'failed' | 'expired' = 'pending';
  let valid = true;
  let prepares = 0;
  let authorizations = 0;
  let sends = 0;
  const rateKeys: string[] = [];
  const env = {
    COMMERCE_DB: database.db, OPS_DB: database.db, HELIUS_API_KEY: 'test', COSIGNER_SECRET: 'test',
    PREORDER_PREPARE_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { rateKeys.push(key); return { success: true }; } },
    PREORDER_PREPARE_IP_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { rateKeys.push(key); return { success: true }; } },
  } as Env;
  const deps: Overrides = {
    nowMs: () => now,
    verifyIdentity: async () => ({ kind: 'staff-wallet', wallet }),
    verifyEthereumSession: async (_request, _db, preorderId) => ({ sessionId: 'proof', address: ethereumAddress, preorderId, origin: 'https://mons.shop', createdAtMs: now, expiresAtMs: now + 3_600_000 }),
    eligibility: async () => ({ cardIds: ownedIds, unavailableCardIds: [], ownershipStatus: 'success', requiresAdminSignIn: false }),
    blockhashValid: async () => valid,
    prepare: async ({ ids }) => {
      prepares += 1;
      return { assets: ids.map((id) => ({ id, address: Keypair.generate().publicKey.toBase58() })),
        transactionBase64: `prepared-${prepares}`, blockhash: 'blockhash', lastValidBlockHeight: 100, blockhashContextSlot: 1 };
    },
    authorize: async ({ signedTransactionBase64 }) => {
      authorizations += 1;
      if (signedTransactionBase64 !== 'buyer-signed') throw new Error('unexpected transaction');
      return { transactionBase64: 'fully-signed', signature: SIGNATURE };
    },
    probe: async () => ({ status: outcome, slot: 550 }),
    send: async ({ transactionBase64 }) => {
      sends += 1;
      const rows = database.database.prepare("SELECT * FROM commerce_preorder_orders WHERE status = 'submitted'").all();
      assert.ok(rows.some((row) => row.signed_transaction === transactionBase64 && row.signature === SIGNATURE));
      return SIGNATURE;
    },
  };
  async function call(path: string, body: Record<string, unknown>, overrides: Overrides = {}) {
    const get = path === 'availability';
    const request = new Request(`https://mons.shop/preorders/${path}${get ? `?${new URLSearchParams(body as Record<string, string>)}` : ''}`, {
      method: get ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', ...(signedIn ? { Authorization: 'test-session' } : {}) },
      ...(get ? {} : { body: JSON.stringify(body) }),
    });
    const result = await handlePreorderRequest(request, env, {}, { ...deps, ...overrides });
    return { status: result.response.status, body: await result.response.json() as Record<string, any> };
  }
  const prepare = (cardIds = [1], requestId = crypto.randomUUID(), overrides: Overrides = {}) => call('prepare', {
    preorderId: config.preorderId, buyer: wallet, cardIds, requestId,
  }, overrides);
  return { ...database, store, env, deps, call, prepare, rateKeys,
    wallet: (value: string) => { wallet = value; }, time: (value: number) => { now = value; },
    ethereum: (value: string) => { ethereumAddress = value; }, holdings: (value: number[]) => { ownedIds = value; },
    signedIn: (value: boolean) => { signedIn = value; },
    outcome: (value: typeof outcome) => { outcome = value; }, valid: (value: boolean) => { valid = value; },
    counts: () => ({ prepares, authorizations, sends }) };
}

for (const preorderId of ['mi_note_cards_devnet', 'mi_note_cards']) {
  test(`${preorderId} closed checkout rejects new and replayed preparations without signing or reserving`, async t => {
    const h = harness();
    t.after(() => h.database.close());
    const config = getPreorderConfig(preorderId)!;
    const requestId = crypto.randomUUID();
    const prepared = await h.call('prepare', { preorderId, buyer: BUYER, cardIds: [1], requestId });
    const order = (await h.store.get(prepared.body.order.orderId))!;
    const counts = h.counts();
    Object.assign(config, { checkoutEnabled: false });
    const unexpected = t.mock.fn(async () => { assert.fail('Closed checkout must reject preparation before auth or provider work.'); });
    for (const id of [crypto.randomUUID(), requestId]) {
      const result = await h.call('prepare', { preorderId, buyer: BUYER, cardIds: [1], requestId: id }, {
        verifyIdentity: unexpected, verifyEthereumSession: unexpected, eligibility: unexpected,
        prepare: unexpected, authorize: unexpected, blockhashValid: unexpected, probe: unexpected, send: unexpected,
      });
      assert.equal(result.status, 409);
      assert.equal(result.body.error.code, 'failed-precondition');
      assert.equal(result.body.error.message, 'Preorders are closed for this collection.');
    }
    assert.equal(unexpected.mock.callCount(), 0);
    assert.deepEqual(h.counts(), counts);
    assert.deepEqual(await h.store.get(order.orderId), order);
    assert.deepEqual((await h.store.claims(config.cluster, config.collection)).map(claim => claim.orderId), [order.orderId]);
    assert.equal(h.database.prepare('SELECT COUNT(*) AS count FROM commerce_preorder_orders').get()!.count, 1);
  });

  test(`${preorderId} closed checkout rejects unsigned submissions while preserving status and cancellation`, async t => {
    const h = harness();
    t.after(() => h.database.close());
    const config = getPreorderConfig(preorderId)!;
    const prepared = await h.call('prepare', { preorderId, buyer: BUYER, cardIds: [1], requestId: crypto.randomUUID() });
    const order = (await h.store.get(prepared.body.order.orderId))!;
    Object.assign(config, { checkoutEnabled: false });
    const unexpected = t.mock.fn(async () => { assert.fail('Closed checkout must not authorize an unsigned order.'); });
    const result = await h.call('submit', { preorderId, orderId: order.orderId, transactionBase64: 'buyer-signed' }, {
      verifyEthereumSession: unexpected, eligibility: unexpected, prepare: unexpected,
      authorize: unexpected, blockhashValid: unexpected, probe: unexpected, send: unexpected,
    });
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, 'failed-precondition');
    assert.equal(result.body.error.message, 'Preorders are closed for this collection.');
    assert.equal(unexpected.mock.callCount(), 0);
    assert.deepEqual(h.counts(), { prepares: 1, authorizations: 0, sends: 0 });
    assert.deepEqual(await h.store.get(order.orderId), order);
    h.wallet(OTHER);
    for (const path of ['status', 'cancel', 'submit']) {
      assert.equal((await h.call(path, { preorderId, orderId: order.orderId,
        ...(path === 'submit' ? { transactionBase64: 'buyer-signed' } : {}) })).status, 403);
    }
    h.wallet(BUYER);
    assert.equal((await h.call('status', { preorderId, orderId: order.orderId })).body.order.status, 'prepared');
    assert.equal((await h.call('status', { preorderId, includeRecoveries: true })).body.order.orderId, order.orderId);
    assert.equal((await h.call('cancel', { preorderId, orderId: order.orderId })).body.order.status, 'cancelled');
    const retry = await h.call('submit', { preorderId, orderId: order.orderId, transactionBase64: 'buyer-signed' });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.order.status, 'cancelled');
    assert.deepEqual(await h.store.claims(config.cluster, config.collection), []);
    assert.deepEqual(h.counts(), { prepares: 1, authorizations: 0, sends: 0 });
  });

  test(`${preorderId} unsigned reservations expire normally after checkout closes`, async t => {
    const h = harness();
    t.after(() => h.database.close());
    const config = getPreorderConfig(preorderId)!;
    const prepared = await h.call('prepare', { preorderId, buyer: BUYER, cardIds: [1], requestId: crypto.randomUUID() });
    const order = (await h.store.get(prepared.body.order.orderId))!;
    Object.assign(config, { checkoutEnabled: false });
    h.time(order.expiresAtMs);
    const unexpected = t.mock.fn(async () => { assert.fail('Unsigned expiry must not sign or broadcast.'); });
    assert.partialDeepStrictEqual(await reconcilePendingPreorders(h.env, new AbortController().signal, {
      ...h.deps, prepare: unexpected, authorize: unexpected, blockhashValid: unexpected, probe: unexpected, send: unexpected,
    }), { attempted: 1, completed: 1, deferred: 0, skipped: 0, failed: 0 });
    assert.equal(unexpected.mock.callCount(), 0);
    assert.equal((await h.store.get(order.orderId))!.status, 'expired');
    assert.deepEqual(await h.store.claims(config.cluster, config.collection), []);
    assert.equal((await h.call('status', { preorderId, orderId: order.orderId })).body.order.status, 'expired');
  });

  test(`${preorderId} closed checkout preserves submitted retries, recovery, and purchased inventory`, async t => {
    const h = harness();
    t.after(() => h.database.close());
    const config = getPreorderConfig(preorderId)!;
    const prepared = await h.call('prepare', { preorderId, buyer: BUYER, cardIds: [1], requestId: crypto.randomUUID() });
    const orderId = prepared.body.order.orderId;
    assert.equal((await h.call('submit', { preorderId, orderId, transactionBase64: 'buyer-signed' })).body.order.status, 'submitted');
    Object.assign(config, { checkoutEnabled: false });
    const unexpected = t.mock.fn(async () => { assert.fail('Retry must only use the stored authorized transaction.'); });
    const retry = await h.call('submit', { preorderId, orderId, transactionBase64: 'different-request-bytes' }, {
      verifyEthereumSession: unexpected, eligibility: unexpected, prepare: unexpected, authorize: unexpected,
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.order.status, 'submitted');
    assert.equal(unexpected.mock.callCount(), 0);
    assert.deepEqual(h.counts(), { prepares: 1, authorizations: 1, sends: 2 });
    assert.equal((await h.store.get(orderId))!.signedTransaction, 'fully-signed');
    h.outcome('confirmed');
    const confirmed = await h.call('status', { preorderId, orderId });
    assert.equal(confirmed.body.order.confirmedSlot, 550);
    const recoveries = await h.call('status', { preorderId, includeRecoveries: true });
    assert.equal(recoveries.status, 200);
    assert.deepEqual(recoveries.body.recoveries.map((order: { orderId: string }) => order.orderId), [orderId]);
    assert.deepEqual((await listPreorderInventoryAssets(h.db, BUYER)).map(asset => asset.id), [1]);
    h.outcome('finalized');
    h.time(20_000);
    assert.partialDeepStrictEqual(await reconcilePendingPreorders(h.env, new AbortController().signal, h.deps),
      { attempted: 1, completed: 1, deferred: 0, skipped: 0, failed: 0 });
    const succeeded = (await h.store.get(orderId))!;
    const terminalRetry = await h.call('submit', { preorderId, orderId, transactionBase64: 'different-request-bytes' });
    assert.equal(terminalRetry.status, 200);
    assert.equal(terminalRetry.body.order.status, 'succeeded');
    assert.deepEqual(await h.store.get(orderId), succeeded);
    assert.deepEqual((await listPreorderInventoryAssets(h.db, BUYER)).map(asset => asset.id), [1]);
    assert.deepEqual((await h.store.claims(config.cluster, config.collection)).map(claim => claim.status), ['preordered']);
    const availability = await h.call('availability', { preorderId });
    assert.equal(availability.body.items.find((item: { id: number }) => item.id === 1).status, 'preordered');
    assert.equal((await h.call('status', { preorderId, includeRecoveries: true })).body.recoveries.length, 0);
    assert.deepEqual(h.counts(), { prepares: 1, authorizations: 1, sends: 2 });
  });
}

test('preorder preparation is idempotent, never renews a reservation, and rejects changed selections', async () => {
  const h = harness();
  const requestId = crypto.randomUUID();
  const first = await h.prepare([3, 1], requestId);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.order.cardIds, [1, 3]);
  h.time(2000);
  const second = await h.prepare([1, 3], requestId);
  assert.deepEqual(second.body, first.body);
  assert.equal(h.counts().prepares, 1);
  assert.equal(h.rateKeys.length, 3);
  assert.equal((await h.prepare([2], requestId)).status, 409);
});

test('preparation reads only claims for selected cards', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  assert.equal((await h.prepare([1, 2, 3])).status, 200);
  h.wallet(OTHER);
  const readClaims = PreorderStore.prototype.claims;
  const reads: number[][] = [];
  t.mock.method(PreorderStore.prototype, 'claims', async function (this: PreorderStore, ...args: Parameters<PreorderStore['claims']>) {
    const result = await readClaims.call(this, ...args);
    reads.push(result.map((claim) => claim.id));
    return result;
  });
  assert.equal((await h.prepare([2, 4])).status, 409);
  assert.deepEqual(reads, [[2]]);
  assert.equal((await h.prepare([4])).status, 200);
  assert.deepEqual(reads, [[2], []]);
});

test('availability and preparation require an Ethereum proof and only reveal its eligible cards', async () => {
  const h = harness();
  const rejected: Overrides = { verifyEthereumSession: async () => { throw new MiNoteAuthError('unauthenticated', 401, 'Verify your Ethereum wallet.'); } };
  assert.equal((await h.call('availability', { preorderId: config.preorderId }, rejected)).status, 401);
  assert.equal((await h.prepare([1], crypto.randomUUID(), rejected)).status, 401);
  h.holdings([2, 9]);
  const response = await h.call('availability', { preorderId: config.preorderId });
  assert.equal(response.body.ethereumAddress, ETHEREUM);
  assert.deepEqual(response.body.items, [{ id: 2, status: 'available' }, { id: 9, status: 'available' }]);
  assert.equal((await h.prepare([1])).status, 403);
  assert.equal(h.counts().prepares, 0);
  assert.equal((await h.prepare([2])).status, 200);
});

test('availability permits verified Ethereum access before a Solana wallet has signed in', async () => {
  const h = harness();
  h.database.exec(`CREATE TABLE auth_wallet_bindings (
    auth_subject TEXT PRIMARY KEY, wallet TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, revision INTEGER NOT NULL,
    reconcile_lease_id TEXT, reconcile_lease_expires_at_ms INTEGER)`);
  h.holdings([9]);
  const response = await h.call('availability', { preorderId: config.preorderId }, {
    verifyIdentity: async () => ({ kind: 'anonymous', authSubject: 'ethereum-only-session' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.items, [{ id: 9, status: 'available' }]);
  h.signedIn(false);
  const ethereumOnly = await h.call('availability', { preorderId: config.preorderId }, { verifyIdentity: verifyRequestIdentity });
  assert.equal(ethereumOnly.status, 200);
  assert.deepEqual(ethereumOnly.body.items, [{ id: 9, status: 'available' }]);
  h.signedIn(true);
  const invalidCredentials = await h.call('availability', { preorderId: config.preorderId }, { verifyIdentity: verifyRequestIdentity });
  assert.equal(invalidCredentials.status, 401);
});

for (const preorderId of ['mi_note_cards_devnet', 'mi_note_cards']) {
  test(`${preorderId} availability overlaps prerequisites before overlapping ownership and claims`, { timeout: 2000 }, async (t) => {
    const h = harness();
    h.database.exec(`CREATE TABLE auth_wallet_bindings (
      auth_subject TEXT PRIMARY KEY, wallet TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, revision INTEGER NOT NULL,
      reconcile_lease_id TEXT, reconcile_lease_expires_at_ms INTEGER)`);
    h.database.prepare('INSERT INTO auth_wallet_bindings VALUES (?, ?, 1000, 1, NULL, NULL)').run('buyer-session', BUYER);
    const control = gate(), ethereum = gate(), identity = gate(), binding = gate();
    const ownership = gate(), claims = gate();
    t.after(() => { for (const step of [control, ethereum, identity, binding, ownership, claims]) step.resolve(); });
    const prepare = h.db.prepare.bind(h.db);
    t.mock.method(h.db, 'prepare', (sql: string) => {
      const statement = prepare(sql);
      const step = sql.includes('FROM commerce_authority_control') ? control : sql.includes('FROM auth_wallet_bindings') ? binding : null;
      if (step) {
        const first = statement.first.bind(statement);
        t.mock.method(statement, 'first', async <T>() => { await step.enter(); return first<T>(); });
        const bind = statement.bind.bind(statement);
        t.mock.method(statement, 'bind', (...values: unknown[]) => {
          const bound = bind(...values);
          const boundFirst = bound.first.bind(bound);
          t.mock.method(bound, 'first', async <T>() => { await step.enter(); return boundFirst<T>(); });
          return bound;
        });
      }
      return statement;
    });
    const readClaims = PreorderStore.prototype.availabilityClaims;
    const expire = t.mock.method(PreorderStore.prototype, 'expirePrepared');
    const claimRead = t.mock.method(PreorderStore.prototype, 'availabilityClaims', async function (this: PreorderStore, ...args: Parameters<PreorderStore['availabilityClaims']>) {
      await claims.enter();
      return readClaims.call(this, ...args);
    });
    let ownershipCalls = 0;
    const pending = h.call('availability', { preorderId }, {
      verifyEthereumSession: async (...args) => { await ethereum.enter(); return h.deps.verifyEthereumSession!(...args); },
      verifyIdentity: async () => { await identity.enter(); return { kind: 'anonymous', authSubject: 'buyer-session' }; },
      eligibility: async (args) => {
        ownershipCalls += 1;
        assert.equal(args.address, ETHEREUM);
        assert.equal(args.buyer, BUYER);
        await ownership.enter();
        return h.deps.eligibility!(args);
      },
    });
    await Promise.all([control.started, ethereum.started, identity.started]);
    assert.equal(expire.mock.callCount(), 0);
    ethereum.resolve();
    identity.resolve();
    await binding.started;
    assert.equal(ownershipCalls, 0);
    assert.equal(claimRead.mock.callCount(), 0);
    binding.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ownershipCalls, 0);
    assert.equal(claimRead.mock.callCount(), 0);
    control.resolve();
    await Promise.all([ownership.started, claims.started]);
    claims.resolve();
    ownership.resolve();
    assert.equal((await pending).status, 200);
    assert.equal(expire.mock.callCount(), 0);
  });
}

for (const failure of ['maintenance', 'ethereum', 'identity'] as const) {
  test(`availability stops before ownership and preserves ${failure} failure precedence`, { timeout: 2000 }, async (t) => {
    const h = harness();
    const commerce = gate();
    t.after(() => commerce.resolve());
    const prepare = h.db.prepare.bind(h.db);
    t.mock.method(h.db, 'prepare', (sql: string) => {
      const statement = prepare(sql);
      if (sql.includes('FROM commerce_authority_control')) {
        const first = statement.first.bind(statement);
        t.mock.method(statement, 'first', async <T>() => {
          await commerce.enter();
          const row = await first<Record<string, unknown>>();
          return (failure === 'maintenance' ? { ...row, authority_state: 'paused' } : row) as T;
        });
      }
      return statement;
    });
    const expire = t.mock.method(PreorderStore.prototype, 'expirePrepared');
    const claims = t.mock.method(PreorderStore.prototype, 'availabilityClaims');
    let ethereumCalls = 0, identityCalls = 0, ownershipCalls = 0;
    const pending = h.call('availability', { preorderId: config.preorderId }, {
      verifyEthereumSession: (...args) => {
        ethereumCalls += 1;
        if (failure !== 'identity') throw new MiNoteAuthError('unauthenticated', 401, 'Verify your Ethereum wallet.');
        return h.deps.verifyEthereumSession!(...args);
      },
      verifyIdentity: async () => { identityCalls += 1; throw new RequestIdentityError('invalid-token'); },
      eligibility: async (args) => { ownershipCalls += 1; return h.deps.eligibility!(args); },
    });
    let settled = false;
    void pending.then(() => { settled = true; });
    await commerce.started;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    commerce.resolve();
    const result = await pending;
    const expected = {
      maintenance: [503, 'unavailable', 'Preorders are temporarily unavailable for maintenance.'],
      ethereum: [401, 'unauthenticated', 'Verify your Ethereum wallet.'],
      identity: [401, 'unauthenticated', 'Authentication is required.'],
    }[failure];
    assert.deepEqual([result.status, result.body.error.code, result.body.error.message], expected);
    assert.equal(ethereumCalls, 1);
    assert.equal(identityCalls, 1);
    assert.equal(expire.mock.callCount(), 0);
    assert.equal(ownershipCalls, 0);
    assert.equal(claims.mock.callCount(), 0);
  });
}

for (const failure of ['maintenance', 'ethereum'] as const) {
  test(`availability returns ${failure} failure before unrelated authentication reads finish`, { timeout: 2000 }, async (t) => {
    const h = harness();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const session = gate(), buyer = gate();
    t.after(() => { session.resolve(); buyer.resolve(); });
    let lateFailures = 0;
    let identitySignal: AbortSignal | undefined;
    const prepare = h.db.prepare.bind(h.db);
    t.mock.method(h.db, 'prepare', (sql: string) => {
      const statement = prepare(sql);
      if (failure === 'maintenance' && sql.includes('FROM commerce_authority_control')) {
        const first = statement.first.bind(statement);
        t.mock.method(statement, 'first', async <T>() => ({ ...await first<Record<string, unknown>>(), authority_state: 'paused' }) as T);
      }
      if (failure === 'ethereum' && sql.includes('FROM auth_wallet_bindings')) {
        const bind = statement.bind.bind(statement);
        t.mock.method(statement, 'bind', (...values: unknown[]) => {
          const bound = bind(...values);
          t.mock.method(bound, 'first', async () => { await buyer.enter(); lateFailures += 1; throw new Error('Late binding failure'); });
          return bound;
        });
      }
      return statement;
    });
    const expire = t.mock.method(PreorderStore.prototype, 'expirePrepared');
    const claims = t.mock.method(PreorderStore.prototype, 'availabilityClaims');
    let ownershipCalls = 0;
    const request = new Request(`https://mons.shop/preorders/availability?preorderId=${config.preorderId}`, {
      headers: { Authorization: 'test-session' },
    });
    const pending = handlePreorderRequest(request, h.env, {}, { ...h.deps,
      timeoutMs: 100,
      verifyEthereumSession: async () => {
        if (failure !== 'ethereum') { await session.enter(); lateFailures += 1; throw new Error('Late session failure'); }
        await buyer.started;
        throw new MiNoteAuthError('unauthenticated', 401, 'Verify your Ethereum wallet.');
      },
      verifyIdentity: async (_request, _db, signal) => {
        identitySignal = signal;
        if (failure === 'ethereum') return { kind: 'anonymous', authSubject: 'buyer-session' };
        await buyer.enter();
        lateFailures += 1;
        throw new Error('Late identity failure');
      },
      eligibility: async (args) => { ownershipCalls += 1; return h.deps.eligibility!(args); },
    });
    await Promise.all(failure === 'ethereum' ? [buyer.started] : [session.started, buyer.started]);
    const result = await pending;
    const body = await result.response.json() as { error: { code: string; message: string } };
    assert.equal(result.response.status, failure === 'ethereum' ? 401 : 503);
    assert.equal(body.error.message, {
      maintenance: 'Preorders are temporarily unavailable for maintenance.',
      ethereum: 'Verify your Ethereum wallet.',
    }[failure]);
    assert.equal(ownershipCalls, 0);
    assert.equal(claims.mock.callCount(), 0);
    assert.equal(expire.mock.callCount(), 0);
    assert.equal(lateFailures, 0);
    assert.equal(identitySignal?.aborted, true);
    assert.equal(request.signal.aborted, false);
    session.resolve();
    buyer.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lateFailures, failure === 'ethereum' ? 1 : 2);
  });
}

test('availability preserves provider-failure logging when optional identity times out', { timeout: 2000 }, async (t) => {
  const h = harness();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = gate();
  t.after(() => read.resolve());
  const prepare = h.db.prepare.bind(h.db);
  t.mock.method(h.db, 'prepare', (sql: string) => {
    const statement = prepare(sql);
    if (sql.includes('FROM anonymous_auth_sessions')) {
      const bind = statement.bind.bind(statement);
      t.mock.method(statement, 'bind', (...values: unknown[]) => {
        const bound = bind(...values);
        t.mock.method(bound, 'first', async () => { await read.enter(); throw new Error('Late identity failure'); });
        return bound;
      });
    }
    return statement;
  });
  const claims = t.mock.method(PreorderStore.prototype, 'availabilityClaims');
  const eligibility = t.mock.fn(h.deps.eligibility!);
  const request = new Request(`https://mons.shop/preorders/availability?preorderId=${config.preorderId}`, {
    headers: { Origin: 'https://mons.shop', 'X-Mons-CSRF': '1',
      Cookie: `__Host-mons_anon_v1=mons_anon_v1.00000000-0000-4000-8000-000000000001.${'a'.repeat(43)}` },
  });
  const pending = handlePreorderRequest(request, h.env, {}, { ...h.deps,
    timeoutMs: 100, verifyIdentity: verifyRequestIdentity, eligibility,
  });
  await read.started;
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(100);
  const result = await pending;
  assert.equal(result.response.status, 504);
  assert.deepEqual(await result.response.json(), {
    ok: false, error: { code: 'deadline-exceeded', message: 'Preorder request timed out.' },
  });
  assert.equal(result.authOutcome, 'provider-failure');
  assert.equal(eligibility.mock.callCount(), 0);
  assert.equal(claims.mock.callCount(), 0);
  read.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test('availability observes concurrent failures and preserves ownership failure precedence', { timeout: 2000 }, async (t) => {
  const h = harness();
  const ownership = gate(), claims = gate();
  t.after(() => { ownership.resolve(); claims.resolve(); });
  t.mock.method(PreorderStore.prototype, 'availabilityClaims', async () => {
    await claims.enter();
    throw new ProfileReadError('unavailable', 503, 'Claim lookup failed.');
  });
  let settled = false;
  const pending = h.call('availability', { preorderId: config.preorderId }, {
    eligibility: async () => {
      await ownership.enter();
      throw new ProfileReadError('unavailable', 503, 'Ownership lookup failed.');
    },
  });
  void pending.then(() => { settled = true; });
  await Promise.all([ownership.started, claims.started]);
  claims.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  ownership.resolve();
  const result = await pending;
  assert.equal(result.status, 503);
  assert.equal(result.body.error.message, 'Ownership lookup failed.');
});

test('availability retains the ownership deadline after a concurrent claims failure', { timeout: 2000 }, async (t) => {
  const h = harness();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<AbortSignal>();
  const claims = t.mock.method(PreorderStore.prototype, 'availabilityClaims', async () => {
    throw new ProfileReadError('unavailable', 503, 'Claim lookup failed.');
  });
  let settled = false;
  const pending = h.call('availability', { preorderId: config.preorderId }, {
    timeoutMs: 100,
    eligibility: async ({ deadline }) => {
      started.resolve(deadline.signal);
      return new Promise((_, reject) => deadline.signal.addEventListener('abort', () => reject(deadline.signal.reason), { once: true }));
    },
  });
  void pending.then(() => { settled = true; });
  const signal = await started.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(claims.mock.callCount(), 1);
  assert.equal(settled, false);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(100);
  const result = await pending;
  assert.equal(signal.aborted, true);
  assert.equal(result.status, 504);
  assert.equal(result.body.error.code, 'deadline-exceeded');
});

for (const ownershipFails of [false, true]) {
  test(`availability ${ownershipFails ? 'returns ownership failure before stalled claims finish' : 'bounds stalled claims after ownership succeeds'}`, { timeout: 2000 }, async (t) => {
    const h = harness();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const claims = gate();
    t.after(() => claims.resolve());
    let lateFailure = false;
    t.mock.method(PreorderStore.prototype, 'availabilityClaims', async () => {
      await claims.enter();
      lateFailure = true;
      throw new Error('Late claims failure');
    });
    const pending = h.call('availability', { preorderId: config.preorderId }, {
      timeoutMs: 100,
      eligibility: async (args) => {
        if (ownershipFails) throw new ProfileReadError('unavailable', 503, 'Ownership lookup failed.');
        return h.deps.eligibility!(args);
      },
    });
    await claims.started;
    if (!ownershipFails) t.mock.timers.tick(100);
    const result = await pending;
    assert.equal(result.status, ownershipFails ? 503 : 504);
    assert.equal(result.body.error.code, ownershipFails ? 'unavailable' : 'deadline-exceeded');
    assert.equal(lateFailure, false);
    claims.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lateFailure, true);
  });
}

for (const preorderId of ['mi_note_cards_devnet', 'mi_note_cards']) {
  test(`${preorderId} availability returns partial ownership when a provider deadline expires`, { timeout: 2000 }, async (t) => {
    const h = harness();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = Promise.withResolvers<void>();
    const pending = h.call('availability', { preorderId }, {
      timeoutMs: 100,
      eligibility: async ({ deadline }) => {
        started.resolve();
        await new Promise<void>((resolve) => deadline.signal.addEventListener('abort', () => resolve(), { once: true }));
        return { cardIds: [9, 2], unavailableCardIds: [1], ownershipStatus: 'partial', requiresAdminSignIn: false };
      },
    });
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(100);
    const result = await pending;
    assert.equal(result.status, 200);
    assert.equal(result.body.ownershipStatus, 'partial');
    assert.equal(result.body.requiresAdminSignIn, false);
    assert.deepEqual(result.body.items, [{ id: 9, status: 'available' }, { id: 2, status: 'available' }]);
  });
}

test('availability cancels without waiting for stalled claims', { timeout: 2000 }, async (t) => {
  const h = harness();
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const claims = gate();
  t.after(() => claims.resolve());
  t.mock.method(PreorderStore.prototype, 'availabilityClaims', async () => { await claims.enter(); return []; });
  const request = new Request(`https://mons.shop/preorders/availability?preorderId=${config.preorderId}`, { signal: controller.signal });
  const pending = handlePreorderRequest(request, h.env, {}, { ...h.deps,
    eligibility: async ({ deadline }) => {
      started.resolve(deadline.signal);
      return new Promise((_, reject) => deadline.signal.addEventListener('abort', () => reject(deadline.signal.reason), { once: true }));
    },
  });
  const [signal] = await Promise.all([started.promise, claims.started]);
  const reason = new ProfileReadError('aborted', 409, 'Availability request cancelled.');
  controller.abort(reason);
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, reason);
  const result = await pending;
  assert.equal(result.response.status, 409);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'aborted');
});

for (const method of ['GET', 'POST']) {
  test(`availability ${method} ignores expired preparations without database writes`, async (t) => {
    const writes: unknown[] = [];
    const h = harness({ observeCall: (call) => {
      if (call.method === 'run' || call.method === 'batch') writes.push(call);
    } });
    t.after(() => h.database.close());
    h.holdings([1]);
    const prepared = await h.prepare();
    const order = (await h.store.get(prepared.body.order.orderId))!;
    const claims = await h.store.claims(config.cluster, config.collection);
    h.time(order.expiresAtMs);
    writes.length = 0;
    const query = method === 'GET' ? `?preorderId=${config.preorderId}` : '';
    const request = new Request(`https://mons.shop/preorders/availability${query}`, {
      method, headers: { Authorization: 'test-session', 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify({ preorderId: config.preorderId }) } : {}),
    });
    const result = await handlePreorderRequest(request, h.env, {}, h.deps);
    assert.equal(result.response.status, 200);
    assert.deepEqual((await result.response.json() as { items: unknown[] }).items, [{ id: 1, status: 'available' }]);
    assert.deepEqual(writes, []);
    assert.deepEqual(await h.store.get(order.orderId), order);
    assert.deepEqual(await h.store.claims(config.cluster, config.collection), claims);
  });
}

test('availability respects the injected expiry boundary for every viewer and preparation reclaims the retained claim', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  h.holdings([1]);
  const prepared = await h.prepare();
  const order = (await h.store.get(prepared.body.order.orderId))!;
  const claims = await h.store.claims(config.cluster, config.collection);
  const viewers = [
    { wallet: BUYER, signedIn: true, reserved: [{ id: 1, status: 'reserved' }] },
    { wallet: OTHER, signedIn: true, reserved: [] },
    { wallet: BUYER, signedIn: false, reserved: [] },
  ];
  for (const nowMs of [order.expiresAtMs - 1, order.expiresAtMs]) {
    h.time(nowMs);
    for (const viewer of viewers) {
      h.wallet(viewer.wallet);
      h.signedIn(viewer.signedIn);
      const response = await h.call('availability', { preorderId: config.preorderId });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.items, nowMs < order.expiresAtMs ? viewer.reserved : [{ id: 1, status: 'available' }]);
    }
    assert.deepEqual(await h.store.get(order.orderId), order);
    assert.deepEqual(await h.store.claims(config.cluster, config.collection), claims);
  }
  h.wallet(OTHER);
  h.signedIn(true);
  const replacement = await h.prepare();
  assert.equal(replacement.status, 200);
  assert.equal(replacement.body.order.buyer, OTHER);
  assert.equal((await h.store.get(order.orderId))?.status, 'expired');
  assert.deepEqual((await h.store.claims(config.cluster, config.collection)).map(({ orderId }) => orderId), [replacement.body.order.orderId]);
});

for (const state of ['submitted', 'confirmed', 'succeeded'] as const) {
  test(`availability retains ${state} claims beyond preparation expiry`, async (t) => {
    const h = harness();
    t.after(() => h.database.close());
    h.holdings([1]);
    const prepared = await h.prepare();
    let order = await h.store.submit((await h.store.get(prepared.body.order.orderId))!,
      { transactionBase64: 'signed', signature: SIGNATURE }, 2000);
    if (state === 'confirmed') order = await h.store.confirm(order, 550, 3000);
    if (state === 'succeeded') order = await h.store.finish(order, 'succeeded', 3000);
    h.time(order.expiresAtMs + 1);
    const own = await h.call('availability', { preorderId: config.preorderId });
    assert.equal(own.status, 200);
    assert.deepEqual(own.body.items, [{ id: 1, status: state === 'submitted' ? 'reserved' : 'preordered' }]);
    h.wallet(OTHER);
    assert.deepEqual((await h.call('availability', { preorderId: config.preorderId })).body.items, []);
    h.signedIn(false);
    assert.deepEqual((await h.call('availability', { preorderId: config.preorderId })).body.items, []);
    assert.deepEqual(await h.store.get(order.orderId), order);
    assert.equal((await h.store.claims(config.cluster, config.collection))[0]?.orderId, order.orderId);
  });
}

test('disabled collection availability retains expired preparations without cleanup', async (t) => {
  const h = harness();
  const enabled = config.enabled;
  t.after(() => { Object.assign(config, { enabled }); h.database.close(); });
  h.holdings([1]);
  const prepared = await h.prepare();
  const order = (await h.store.get(prepared.body.order.orderId))!;
  h.time(order.expiresAtMs);
  Object.assign(config, { enabled: false });
  const expire = t.mock.method(PreorderStore.prototype, 'expirePrepared');
  const own = await h.call('availability', { preorderId: config.preorderId });
  assert.equal(own.status, 200);
  assert.deepEqual(own.body.items, [{ id: 1, status: 'reserved' }]);
  h.wallet(OTHER);
  assert.deepEqual((await h.call('availability', { preorderId: config.preorderId })).body.items, []);
  assert.equal((await h.prepare()).status, 409);
  h.signedIn(false);
  assert.deepEqual((await h.call('availability', { preorderId: config.preorderId })).body.items, []);
  assert.equal(expire.mock.callCount(), 0);
  assert.deepEqual(await h.store.get(order.orderId), order);
  assert.equal((await h.store.claims(config.cluster, config.collection))[0]?.orderId, order.orderId);
});

for (const preorderId of ['mi_note_cards_devnet', 'mi_note_cards']) {
  test(`${preorderId} availability shows claimed cards only to their original Solana buyer with current Ethereum ownership`, async () => {
    const h = harness();
    h.holdings([1, 2, 3, 4, 5]);
    const claim = async (buyer: string, id: number, succeeded: boolean) => {
      h.wallet(buyer);
      const prepared = await h.call('prepare', { preorderId, buyer, cardIds: [id], requestId: crypto.randomUUID() });
      assert.equal(prepared.status, 200);
      if (succeeded) {
        const order = (await h.store.get(prepared.body.order.orderId))!;
        const submitted = await h.store.submit(order, { transactionBase64: 'signed', signature: `signature-${id}` }, 1000);
        await h.store.finish(submitted, 'succeeded', 1000);
      }
    };
    const availability = async () => {
      const response = await h.call('availability', { preorderId });
      assert.equal(response.status, 200);
      return response.body.items;
    };
    await claim(BUYER, 1, true);
    await claim(OTHER, 2, true);
    await claim(BUYER, 3, false);
    await claim(OTHER, 4, false);

    assert.deepEqual(await availability(), [
      { id: 2, status: 'preordered' }, { id: 4, status: 'reserved' }, { id: 5, status: 'available' },
    ]);
    h.wallet(BUYER);
    assert.deepEqual(await availability(), [
      { id: 1, status: 'preordered' }, { id: 3, status: 'reserved' }, { id: 5, status: 'available' },
    ]);
    h.signedIn(false);
    assert.deepEqual(await availability(), [{ id: 5, status: 'available' }]);

    h.ethereum(OTHER_ETHEREUM);
    h.holdings([1, 2, 5]);
    h.signedIn(true);
    assert.deepEqual(await availability(), [{ id: 1, status: 'preordered' }, { id: 5, status: 'available' }]);
    h.wallet(OTHER);
    assert.deepEqual(await availability(), [{ id: 2, status: 'preordered' }, { id: 5, status: 'available' }]);
    h.holdings([5]);
    assert.deepEqual(await availability(), [{ id: 5, status: 'available' }]);
  });
}

test('signed-in availability POST verifies the real anonymous cookie binding while ETH-only GET needs no Solana session', async () => {
  const h = harness();
  h.database.exec(`CREATE TABLE anonymous_auth_sessions (
    session_id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, auth_subject TEXT NOT NULL, origin_hostname TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, refreshed_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL);
    CREATE TABLE auth_wallet_bindings (
      auth_subject TEXT PRIMARY KEY, wallet TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, revision INTEGER NOT NULL,
      reconcile_lease_id TEXT, reconcile_lease_expires_at_ms INTEGER)`);
  const headers = { Origin: 'https://mons.shop', 'X-Mons-CSRF': '1', 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' };
  const auth = await handleAnonymousAuthRequest(new Request('https://mons.shop/auth/anonymous/session', {
    method: 'POST', headers, body: '{}',
  }), { OPS_DB: h.db, ANONYMOUS_AUTH_SESSION_RATE_LIMITER: { limit: async () => ({ success: true }) } }, '/auth/anonymous/session', 1000);
  assert.equal(auth.status, 201);
  const { subject } = await auth.json() as { subject: string };
  const cookie = auth.headers.get('Set-Cookie')!.split(';')[0];
  h.database.prepare('INSERT INTO auth_wallet_bindings VALUES (?, ?, 1000, 1, NULL, NULL)')
    .run(subject, 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz');
  h.ethereum('0xe26067c76fdbe877f48b0a8400cf5db8b47af0fe');
  const overrides = { ...h.deps, verifyIdentity: verifyRequestIdentity, eligibility: loadMiNoteEligibility, log: () => {} };
  const url = 'https://mons.shop/preorders/availability';
  const post = await handlePreorderRequest(new Request(url, {
    method: 'POST', headers: { ...headers, Cookie: cookie }, body: JSON.stringify({ preorderId: config.preorderId }),
  }), h.env, {}, overrides);
  assert.equal(post.response.status, 200);
  const available = await post.response.json() as { items: { id: number }[]; requiresAdminSignIn: boolean };
  assert.deepEqual(available.items.map((item) => item.id), Array.from({ length: 10 }, (_, index) => index + 1));
  assert.equal(available.requiresAdminSignIn, false);
  const get = await handlePreorderRequest(new Request(`${url}?preorderId=${config.preorderId}`), h.env, {}, overrides);
  assert.equal(get.response.status, 200);
  const publicAvailability = await get.response.json() as typeof available;
  assert.deepEqual(publicAvailability.items, []);
  assert.equal(publicAvailability.requiresAdminSignIn, true);
  const unsignedOrigin = await handlePreorderRequest(new Request(`${url}?preorderId=${config.preorderId}`, {
    headers: { Cookie: cookie, 'X-Mons-CSRF': '1' },
  }), h.env, {}, overrides);
  assert.equal(unsignedOrigin.response.status, 401);
});

test('orders bind Ethereum identity for idempotent retries and submission', async () => {
  const h = harness();
  const requestId = crypto.randomUUID();
  const prepared = await h.prepare([1], requestId);
  assert.equal(prepared.body.order.ethereumAddress, ETHEREUM);
  h.ethereum(OTHER_ETHEREUM);
  assert.equal((await h.prepare([1], requestId)).status, 403);
  const submitted = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
  assert.equal(submitted.status, 403);
  assert.equal(h.counts().authorizations, 0);
  const cancelled = await h.call('cancel', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
  assert.equal(cancelled.body.order.status, 'cancelled');
});

test('ownership and proof expiry are rechecked before authority signing', async () => {
  const h = harness();
  const prepared = await h.prepare([1]);
  const input = { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' };
  h.holdings([]);
  assert.equal((await h.call('submit', input)).status, 403);
  h.holdings([1]);
  assert.equal((await h.call('submit', input, { eligibility: async () => {
    h.time(3_601_001);
    return { cardIds: [1], unavailableCardIds: [], ownershipStatus: 'success', requiresAdminSignIn: false };
  } })).status, 401);
  assert.equal(h.counts().authorizations, 0);
  assert.equal(h.counts().sends, 0);
});

test('devnet stub availability and mint authorization isolate both Ethereum test wallets', async () => {
  const h = harness();
  h.wallet('A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz');
  const realEligibility: Overrides = { eligibility: loadMiNoteEligibility };
  for (const [index, address] of ['0xe26067c76fdbe877f48b0a8400cf5db8b47af0fe', '0x5bfce4149f520fe0823dc8c0afaf979121e824ec'].entries()) {
    h.ethereum(address);
    const firstId = index * 10 + 1;
    const response = await h.call('availability', { preorderId: config.preorderId }, realEligibility);
    assert.deepEqual(response.body.items.map((item: { id: number }) => item.id), Array.from({ length: 10 }, (_, offset) => firstId + offset));
    assert.equal((await h.prepare([index ? 1 : 11], crypto.randomUUID(), realEligibility)).status, 403);
    const prepared = await h.prepare([firstId], crypto.randomUUID(), realEligibility);
    assert.equal(prepared.status, 200);
    h.outcome('finalized');
    const submitted = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' }, realEligibility);
    assert.equal(submitted.body.order.status, 'succeeded');
  }
});

function markLegacy(h: ReturnType<typeof harness>, orderId: string): void {
  const trigger = h.database.prepare("SELECT sql FROM sqlite_schema WHERE name = 'commerce_preorder_order_update_guard'").get()!.sql;
  h.database.exec('DROP TRIGGER commerce_preorder_order_update_guard');
  h.database.prepare('UPDATE commerce_preorder_orders SET ethereum_address = NULL WHERE order_id = ?').run(orderId);
  h.database.exec(String(trigger));
}

test('legacy unsigned orders can be cancelled but cannot obtain an authority signature', async () => {
  const h = harness();
  const prepared = await h.prepare([1]);
  markLegacy(h, prepared.body.order.orderId);
  assert.equal((await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' })).status, 409);
  assert.equal(h.counts().authorizations, 0);
  assert.equal((await h.call('cancel', { preorderId: config.preorderId, orderId: prepared.body.order.orderId })).body.order.status, 'cancelled');
});

test('database guards require normalized Ethereum identity on new orders and forbid changing it', async () => {
  const h = harness();
  const prepared = await h.prepare([1]);
  const order = (await h.store.get(prepared.body.order.orderId))!;
  await assert.rejects(h.store.reserve({ ...order, orderId: crypto.randomUUID(), requestId: crypto.randomUUID(), ethereumAddress: null }), /invalid preorder initial state/);
  await assert.rejects(h.db.prepare(`UPDATE commerce_preorder_orders SET ethereum_address = ?, status = 'cancelled', revision = revision + 1 WHERE order_id = ?`)
    .bind(OTHER_ETHEREUM, order.orderId).run(), /identity is immutable/);
  assert.equal((await h.store.get(order.orderId))!.ethereumAddress, ETHEREUM);
});

for (const cardIds of [[1399, 1400], [1400, 1409, 1410], [1411, 1412, 1413], [1414, 1415, 1416], [1417, 1418, 1419], [1420, 1425, 1430]]) test(`mainnet prepares and submits verified owned cards ${cardIds.join(', ')}`, async () => {
  const h = harness();
  const mainnet = getPreorderConfig('mi_note_cards')!;
  h.holdings(cardIds);
  const result = await h.call('prepare', { preorderId: mainnet.preorderId, buyer: BUYER, requestId: crypto.randomUUID(), cardIds });
  assert.equal(result.status, 200);
  const order = (await h.store.get(result.body.order.orderId))!;
  assert.equal(order.cluster, 'mainnet-beta');
  assert.equal(order.collection, mainnet.collection);
  assert.equal(order.ethereumAddress, ETHEREUM);
  assert.deepEqual(order.cardIds, cardIds);
  h.outcome('finalized');
  const submitted = await h.call('submit', { preorderId: mainnet.preorderId, orderId: order.orderId, transactionBase64: 'buyer-signed' });
  assert.equal(submitted.body.order.status, 'succeeded');
});

test('submitted legacy orders and submitted retries recover without Ethereum verification', async () => {
  const h = harness();
  const prepared = await h.prepare([1]);
  const input = { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' };
  await h.call('submit', input);
  markLegacy(h, prepared.body.order.orderId);
  const noEthereum: Overrides = {
    verifyEthereumSession: async () => { throw new Error('Submitted funds must remain recoverable'); },
    eligibility: async () => { throw new Error('Submitted funds must remain recoverable'); },
  };
  assert.equal((await h.call('submit', input, noEthereum)).body.order.status, 'submitted');
  h.outcome('finalized');
  assert.equal((await h.call('status', { preorderId: config.preorderId, orderId: prepared.body.order.orderId }, noEthereum)).body.order.status, 'succeeded');
});

test('overlapping concurrent claims are all or nothing', async () => {
  const h = harness();
  const first = await h.prepare([1, 2]);
  h.wallet(OTHER);
  const conflict = await h.prepare([2, 3]);
  assert.equal(first.status, 200);
  assert.equal(conflict.status, 409);
  assert.deepEqual((await h.store.claims(config.cluster, config.collection)).map((claim) => claim.id), [1, 2]);
  assert.equal(h.database.prepare('SELECT COUNT(*) AS count FROM commerce_preorder_orders').get()!.count, 1);
  const [left, right] = await Promise.all([h.prepare([4]), h.prepare([4])]);
  assert.deepEqual([left.status, right.status].sort(), [200, 409]);
});

test('one active preorder per authenticated wallet prevents reserving a second selection', async () => {
  const h = harness();
  assert.equal((await h.prepare()).status, 200);
  assert.equal((await h.prepare([2])).status, 409);
  assert.equal((await h.call('prepare', { preorderId: config.preorderId, buyer: OTHER, cardIds: [3], requestId: crypto.randomUUID() })).status, 403);
  assert.equal(h.counts().prepares, 1);
});

test('anonymous checkout requires the existing signed wallet binding and uses it instead of the body wallet', async () => {
  const h = harness();
  h.database.exec(`CREATE TABLE auth_wallet_bindings (
    auth_subject TEXT PRIMARY KEY, wallet TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, revision INTEGER NOT NULL,
    reconcile_lease_id TEXT, reconcile_lease_expires_at_ms INTEGER)`);
  const auth: Overrides = { verifyIdentity: async () => ({ kind: 'anonymous', authSubject: 'session' }) };
  assert.equal((await h.prepare([1], crypto.randomUUID(), auth)).status, 401);
  h.database.prepare('INSERT INTO auth_wallet_bindings VALUES (?, ?, 1, 1, NULL, NULL)').run('session', OTHER);
  assert.equal((await h.prepare([1], crypto.randomUUID(), auth)).status, 403);
  h.wallet(OTHER);
  assert.equal((await h.prepare([1], crypto.randomUUID(), auth)).status, 200);
  assert.ok(h.rateKeys.includes(`wallet:${OTHER}`));
  assert.ok(h.rateKeys.includes('subject:session'));
});

test('invalid selections and unknown collections fail before preparing or signing', async () => {
  const h = harness();
  for (const ids of [[1, 1], [0], [1401], [1402], [1403], [1404], [1405], [1406], [1407], [1408], [1431], [1409.5], [1, 2, 3, 4]]) {
    assert.equal((await h.prepare(ids)).status, 400);
  }
  for (const path of ['status', 'prepare', 'submit', 'cancel']) {
    const response = await h.call(path, { preorderId: 'unknown',
      ...(path === 'prepare' ? { buyer: BUYER, cardIds: [1], requestId: crypto.randomUUID() } : {}),
      ...(['submit', 'cancel'].includes(path) ? { orderId: crypto.randomUUID() } : {}),
      ...(path === 'submit' ? { transactionBase64: 'buyer-signed' } : {}) });
    assert.equal(response.status, 409);
  }
  assert.deepEqual(h.counts(), { prepares: 0, authorizations: 0, sends: 0 });
});

test('prepare rate limits are enforced and idempotent retries do not consume them', async () => {
  const h = harness();
  h.env.PREORDER_PREPARE_RATE_LIMITER.limit = async () => ({ success: false });
  assert.equal((await h.prepare()).status, 429);
  assert.equal(h.counts().prepares, 0);
});

test('unsigned reservation expires after 120 seconds and expired request IDs are not renewed', async () => {
  const h = harness();
  const requestId = crypto.randomUUID();
  const first = await h.prepare([1], requestId);
  h.time(first.body.order.expiresAtMs);
  const repeat = await h.prepare([1], requestId);
  assert.equal(repeat.body.order.status, 'expired');
  assert.equal(repeat.body.transactionBase64, null);
  assert.equal(h.counts().prepares, 1);
  h.wallet(OTHER);
  assert.equal((await h.prepare([1])).status, 200);
});

test('invalid blockhash expires an unsigned order early without authority signing', async () => {
  const h = harness();
  const prepared = await h.prepare();
  h.valid(false);
  const result = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
  assert.equal(result.body.order.status, 'expired');
  assert.deepEqual(h.counts(), { prepares: 1, authorizations: 0, sends: 0 });
});

test('authority-signed bytes are persisted before broadcasting and uncertain submission keeps claims', async () => {
  const h = harness();
  const prepared = await h.prepare([1, 2, 3]);
  const result = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
  assert.equal(result.body.order.status, 'submitted');
  assert.equal(h.counts().sends, 1);
  h.time(999999);
  await h.call('cancel', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
  assert.equal((await h.store.get(prepared.body.order.orderId))!.status, 'submitted');
  assert.equal((await h.store.claims(config.cluster, config.collection)).length, 3);
});

test('cancellation winning while submit signs prevents broadcasting the lost candidate', async () => {
  const h = harness();
  const prepared = await h.prepare();
  const result = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' }, {
    authorize: async () => {
      await h.call('cancel', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
      return { transactionBase64: 'fully-signed', signature: SIGNATURE };
    },
  });
  assert.equal(result.body.order.status, 'cancelled');
  assert.equal(h.counts().sends, 0);
  assert.equal((await h.store.claims(config.cluster, config.collection)).length, 0);
});

test('database submission failure cannot broadcast an authority signature', async () => {
  const h = harness();
  const prepared = await h.prepare();
  h.database.exec(`CREATE TRIGGER test_submission_failure BEFORE UPDATE ON commerce_preorder_orders
    WHEN NEW.status = 'submitted' BEGIN SELECT RAISE(ABORT, 'simulated storage outage'); END;`);
  const result = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
  assert.equal(result.status, 500);
  assert.equal(h.counts().sends, 0);
  assert.equal((await h.store.get(prepared.body.order.orderId))!.status, 'prepared');
});

test('an invalid submission batch response prevents broadcasting an unverified result', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  const prepared = await h.prepare();
  const batch = h.db.batch.bind(h.db);
  t.mock.method(h.db, 'batch', async (statements: D1PreparedStatement[]) => {
    const results = await batch(statements);
    return results.slice(0, -1);
  });
  const result = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
  assert.equal(result.status, 500);
  assert.equal(h.counts().sends, 0);
  assert.equal((await h.store.get(prepared.body.order.orderId))?.status, 'submitted');
});

test('the first broadcast precedes recovery probes and survives a failed probe', async () => {
  const h = harness();
  const prepared = await h.prepare();
  const result = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' }, {
    probe: async () => {
      assert.equal(h.counts().sends, 1);
      throw new Error('network unavailable');
    },
  });
  assert.equal(result.body.order.status, 'submitted');
  assert.equal(h.counts().sends, 1);
  h.outcome('finalized');
  await h.call('status', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
  assert.equal((await h.store.get(prepared.body.order.orderId))!.status, 'succeeded');
  assert.equal(h.counts().sends, 1);
  assert.equal(h.counts().prepares, 1);
});

test('status polling and scheduled recovery broadcast persisted submissions after a crash', async () => {
  for (const recovery of ['status', 'scheduled']) {
    const h = harness();
    const prepared = await h.prepare();
    const order = (await h.store.get(prepared.body.order.orderId))!;
    await h.store.submit(order, { transactionBase64: 'fully-signed', signature: SIGNATURE }, 2000);
    h.time(3000);
    assert.equal(h.counts().sends, 0);
    if (recovery === 'status') {
      const result = await h.call('status', { preorderId: config.preorderId, orderId: order.orderId });
      assert.equal(result.body.order.status, 'submitted');
    } else {
      await reconcilePendingPreorders(h.env, new AbortController().signal, h.deps);
    }
    assert.equal(h.counts().sends, 1);
    assert.equal((await h.store.get(order.orderId))!.signedTransaction, 'fully-signed');
    assert.equal(h.counts().prepares, 1);
    assert.equal(h.counts().authorizations, 0);
  }
});

test('scheduled recovery drains expired disabled reservations before processing other collections', async (t) => {
  const h = harness();
  t.after(() => { Object.assign(config, { enabled: true }); h.database.close(); });
  const prepared = await h.prepare([1]);
  const template = (await h.store.get(prepared.body.order.orderId))!;
  for (let id = 2; id <= 20; id += 1) {
    await h.store.reserve({ ...template, orderId: crypto.randomUUID(), requestId: crypto.randomUUID(),
      buyer: `buyer-${id}`, cardIds: [id], assets: [{ id, address: `asset-${id}` }] });
  }
  const mainnet = getPreorderConfig('mi_note_cards')!;
  const active = await h.store.reserve({ ...template, orderId: crypto.randomUUID(), requestId: crypto.randomUUID(),
    preorderId: mainnet.preorderId, cluster: mainnet.cluster, collection: mainnet.collection });
  const submitted = await h.store.submit(active, { transactionBase64: 'fully-signed', signature: SIGNATURE }, 2000);
  await h.store.defer(submitted, 120_000);
  h.time(200_000);
  h.outcome('finalized');
  Object.assign(config, { enabled: false });

  assert.deepEqual(await reconcilePendingPreorders(h.env, new AbortController().signal, h.deps), {
    attempted: 20, completed: 20, deferred: 0, skipped: 0, failed: 0,
    inspected: 20, pages: 3, stopReason: 'item-limit', hasMore: true, oldestDueAgeMs: 65_000,
  });
  assert.deepEqual(await h.store.claims(config.cluster, config.collection), []);
  assert.equal(h.database.prepare("SELECT COUNT(*) AS count FROM commerce_preorder_orders WHERE status = 'expired'").get()!.count, 20);
  assert.equal((await h.store.get(active.orderId))!.status, 'submitted');
  assert.partialDeepStrictEqual(await reconcilePendingPreorders(h.env, new AbortController().signal, h.deps), { attempted: 1, completed: 1, deferred: 0, skipped: 0, failed: 0 });
  assert.equal((await h.store.get(active.orderId))!.status, 'succeeded');
});

test('preorder due pages use the indexed timestamp and order ID cursor', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  const prepared = await h.prepare([1]);
  const template = (await h.store.get(prepared.body.order.orderId))!;
  const orders = [template];
  for (let id = 2; id <= 4; id += 1) {
    orders.push(await h.store.reserve({ ...template, orderId: crypto.randomUUID(), requestId: crypto.randomUUID(),
      buyer: `buyer-${id}`, cardIds: [id], assets: [{ id, address: `asset-${id}` }] }));
  }
  const sorted = orders.map((order) => order.orderId).sort();
  const dueAtMs = template.expiresAtMs;
  const first = await h.store.due(dueAtMs, 2);
  assert.deepEqual(first.candidates.map(({ order, nextCheckAtMs }) => [order.orderId, nextCheckAtMs]),
    sorted.slice(0, 2).map((orderId) => [orderId, dueAtMs]));
  assert.equal(first.hasMore, true);
  const prepare = h.db.prepare.bind(h.db);
  let sql = '';
  t.mock.method(h.db, 'prepare', (query: string) => { sql = query; return prepare(query); });
  const next = await h.store.due(dueAtMs, 2, { nextCheckAtMs: dueAtMs, orderId: sorted[1] });
  assert.deepEqual(next.candidates.map(({ order }) => order.orderId), sorted.slice(2));
  assert.equal(next.hasMore, false);
  const plan = JSON.stringify(h.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(dueAtMs, dueAtMs, sorted[1], 3));
  assert.match(plan, /SEARCH commerce_preorder_orders USING INDEX commerce_preorder_reconciliation/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});

test('preorder reconciliation fixes its due cutoff before processing multiple pages', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  const prepared = await h.prepare([1]);
  const template = (await h.store.get(prepared.body.order.orderId))!;
  const orders = [template];
  for (let id = 2; id <= 10; id += 1) {
    orders.push(await h.store.reserve({ ...template, orderId: crypto.randomUUID(), requestId: crypto.randomUUID(),
      buyer: `buyer-${id}`, cardIds: [id], assets: [{ id, address: `asset-${id}` }],
      expiresAtMs: template.expiresAtMs + (id === 10 ? 1 : 0) }));
  }
  const future = orders[9];
  h.time(template.expiresAtMs);
  const finish = PreorderStore.prototype.finish;
  t.mock.method(PreorderStore.prototype, 'finish', async function (this: PreorderStore, ...args: Parameters<typeof finish>) {
    h.time(template.expiresAtMs + 1000);
    return finish.apply(this, args);
  });
  const result = await reconcilePendingPreorders(h.env, new AbortController().signal, h.deps);
  assert.equal(result.completed, 9);
  assert.equal(result.pages, 2);
  assert.equal(result.hasMore, false);
  assert.equal((await h.store.get(future.orderId))!.status, 'prepared');
});

test('scheduled recovery keeps disabled submitted reservations after their original expiry', async (t) => {
  const h = harness();
  t.after(() => { Object.assign(config, { enabled: true }); h.database.close(); });
  const prepared = await h.prepare();
  const submitted = await h.store.submit((await h.store.get(prepared.body.order.orderId))!,
    { transactionBase64: 'fully-signed', signature: SIGNATURE }, 2000);
  h.time(200_000);
  Object.assign(config, { enabled: false });
  const unexpected = t.mock.fn(async () => { assert.fail('Disabled collections must not perform on-chain work.'); });
  await assert.rejects(reconcilePendingPreorders(h.env, new AbortController().signal, {
    ...h.deps, probe: unexpected, send: unexpected, blockhashValid: unexpected,
  }), AggregateError);
  assert.equal(unexpected.mock.callCount(), 0);
  assert.equal((await h.store.get(submitted.orderId))!.status, 'submitted');
  assert.equal((await h.store.claims(config.cluster, config.collection))[0]?.orderId, submitted.orderId);
});

test('cancelled scheduled recovery still discovers due orders before checking cancellation', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  const cancellation = new Error('cancelled');
  const due = PreorderStore.prototype.due;
  const queries: number[] = [];
  const summaries: unknown[] = [];
  t.mock.method(PreorderStore.prototype, 'due', async function (this: PreorderStore, nowMs: number) {
    queries.push(nowMs);
    return due.call(this, nowMs);
  });
  const options = { ...h.deps, onResult: (result: unknown) => { summaries.push(result); } };
  assert.partialDeepStrictEqual(await reconcilePendingPreorders(h.env, AbortSignal.abort(cancellation), options),
    { attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 });
  const prepared = await h.prepare();
  const dueAtMs = (await h.store.get(prepared.body.order.orderId))!.expiresAtMs;
  h.time(dueAtMs);
  await assert.rejects(reconcilePendingPreorders(h.env, AbortSignal.abort(cancellation), options),
    (error: unknown) => error === cancellation);
  assert.deepEqual(queries, [1000, dueAtMs]);
  assert.equal(summaries.length, 2);
  assert.partialDeepStrictEqual(summaries, [
    { attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
    { attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 },
  ]);
});

for (const discovery of ['empty', 'candidate', 'failure'] as const) {
  test(`preorder recovery awaits initial ${discovery} discovery after cancellation`, async (t) => {
    const h = harness();
    const discoveryGate = gate();
    t.after(() => { discoveryGate.resolve(); h.database.close(); });
    if (discovery === 'candidate') {
      const prepared = await h.prepare();
      h.time((await h.store.get(prepared.body.order.orderId))!.expiresAtMs);
    }
    const controller = new AbortController();
    const cancellation = new Error('cancelled during discovery');
    const queryFailure = new Error('discovery failed');
    const due = PreorderStore.prototype.due;
    t.mock.method(PreorderStore.prototype, 'due', async function (this: PreorderStore, ...args: Parameters<typeof due>) {
      const page = await due.apply(this, args);
      await discoveryGate.enter();
      if (discovery === 'failure') throw queryFailure;
      return page;
    });
    const pass = reconcilePendingPreorders(h.env, controller.signal, h.deps);
    let settled = false;
    void pass.then(() => { settled = true; }, () => { settled = true; });
    await discoveryGate.started;
    controller.abort(cancellation);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    discoveryGate.resolve();
    if (discovery === 'empty') assert.equal((await pass).attempted, 0);
    else await assert.rejects(pass, (error: unknown) => error === (discovery === 'failure' ? queryFailure : cancellation));
    assert.equal(h.counts().sends, 0);
  });
}

test('scheduled recovery awaits failed-order deferral without replacing the processing failure', async (t) => {
  const h = harness();
  const deferral = gate();
  t.after(() => { deferral.resolve(); h.database.close(); });
  const firstPrepared = await h.prepare([1]);
  const first = await h.store.submit((await h.store.get(firstPrepared.body.order.orderId))!,
    { transactionBase64: 'first-signed', signature: 'first-signature' }, 2000);
  h.wallet(OTHER);
  const secondPrepared = await h.prepare([2]);
  const second = await h.store.submit((await h.store.get(secondPrepared.body.order.orderId))!,
    { transactionBase64: 'second-signed', signature: 'second-signature' }, 2000);
  const failure = new Error('probe failed');
  const probes: string[] = [];
  const summaries: unknown[] = [];
  t.mock.method(PreorderStore.prototype, 'due', async () => ({
    candidates: [first, second].map((order) => ({ order, nextCheckAtMs: 2000 })), hasMore: false,
  }));
  t.mock.method(PreorderStore.prototype, 'defer', async (order: typeof first) => {
    assert.equal(order.orderId, first.orderId);
    await deferral.enter();
    throw new Error('deferral failed');
  });
  const pass = reconcilePendingPreorders(h.env, new AbortController().signal, {
    ...h.deps,
    probe: async ({ signature }) => {
      probes.push(signature);
      if (signature === first.signature) throw failure;
      return { status: 'finalized', slot: 550 };
    },
    onResult: (result) => { summaries.push(result); },
  });
  const rejected = assert.rejects(pass, (error: unknown) => error instanceof AggregateError &&
    error.message === 'Preorder reconciliation failed.' && error.errors.length === 1 && error.errors[0] === failure);
  await deferral.started;
  assert.deepEqual(probes, [first.signature]);
  assert.deepEqual(summaries, []);
  deferral.resolve();
  await rejected;
  assert.deepEqual(probes, [first.signature, second.signature]);
  assert.equal((await h.store.get(second.orderId))!.status, 'succeeded');
  assert.equal(summaries.length, 1);
  assert.partialDeepStrictEqual(summaries, [{ attempted: 2, completed: 1, deferred: 0, skipped: 0, failed: 1 }]);
});

test('an uncertain first broadcast retains its transaction for status retry', async () => {
  const h = harness();
  const prepared = await h.prepare();
  let attempts = 0;
  const result = await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' }, {
    send: async () => { attempts += 1; throw new Error('network unavailable'); },
  });
  assert.equal(result.body.order.status, 'submitted');
  assert.equal(attempts, 1);
  assert.equal((await h.store.claims(config.cluster, config.collection)).length, 1);
  await h.call('status', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
  assert.deepEqual(h.counts(), { prepares: 1, authorizations: 1, sends: 1 });
});

for (const cardIds of [[1398, 1399, 1400], [1400, 1409, 1410], [1411, 1412, 1413], [1414, 1415, 1416], [1417, 1418, 1419], [1420, 1425, 1430]]) test(`finalized success consumes cards ${cardIds.join(', ')} and exposes recent assets for verified inventory recovery`, async () => {
  const h = harness();
  const prepared = await h.prepare(cardIds);
  assert.equal(prepared.status, 200);
  assert.deepEqual(prepared.body.order.cardIds, cardIds);
  await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
  h.outcome('finalized');
  const result = await h.call('status', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
  assert.equal(result.body.order.status, 'succeeded');
  assert.deepEqual((await h.call('availability', { preorderId: config.preorderId })).body.items.filter((item: { id: number }) => cardIds.includes(item.id)),
    cardIds.map((id) => ({ id, status: 'preordered' })));
  h.wallet(OTHER);
  const availability = await h.call('availability', { preorderId: config.preorderId });
  assert.equal(availability.body.items.some((item: { id: number }) => cardIds.includes(item.id)), false);
  assert.equal((await h.prepare([cardIds[0]])).status, 409);
  assert.throws(() => h.database.exec('DELETE FROM commerce_preorder_claims'), /permanent/);
  assert.throws(() => h.database.exec('DELETE FROM commerce_preorder_orders'), /permanent/);
  assert.deepEqual((await listPreorderInventoryAssets(h.db, BUYER)).map((asset) => asset.id), cardIds);
});

test('finalized failure or expiry releases claims but retains transaction history', async () => {
  for (const outcome of ['failed', 'expired'] as const) {
    const h = harness();
    const prepared = await h.prepare();
    await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
    h.outcome(outcome);
    const result = await h.call('status', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
    assert.equal(result.body.order.status, outcome);
    assert.equal((await h.store.claims(config.cluster, config.collection)).length, 0);
    assert.equal((await h.store.get(prepared.body.order.orderId))!.signedTransaction, 'fully-signed');
    h.wallet(OTHER);
    assert.equal((await h.prepare()).status, 200);
  }
});

test('foreign wallets cannot read, submit, or cancel another order', async () => {
  const h = harness();
  const prepared = await h.prepare();
  h.wallet(OTHER);
  for (const path of ['status', 'submit', 'cancel']) assert.equal((await h.call(path, {
    preorderId: config.preorderId, orderId: prepared.body.order.orderId,
    ...(path === 'submit' ? { transactionBase64: 'buyer-signed' } : {}),
  })).status, 403);
});

test('mainnet availability is verified, collection-scoped, and ignores expired unsigned reservations', async () => {
  const h = harness();
  const mainnet = getPreorderConfig('mi_note_cards')!;
  const first = await h.prepare([1]);
  const template = (await h.store.get(first.body.order.orderId))!;
  const submitted = await h.store.submit(template, { transactionBase64: 'devnet-signed', signature: 'devnet-signature' }, 1000);
  await h.store.finish(submitted, 'succeeded', 1000);
  const mainnetOrder = await h.store.reserve({ ...template,
    orderId: crypto.randomUUID(), requestId: crypto.randomUUID(), preorderId: mainnet.preorderId,
    cluster: mainnet.cluster, collection: mainnet.collection, cardIds: [2],
    assets: [{ ...template.assets[0], id: 2, address: Keypair.generate().publicKey.toBase58() }],
    status: 'prepared',
  });
  const mainnetSubmitted = await h.store.submit(mainnetOrder, { transactionBase64: 'mainnet-signed', signature: 'mainnet-signature' }, 1000);
  await h.store.finish(mainnetSubmitted, 'succeeded', 1000);
  const expiring = await h.prepare([3]);
  h.time(1_000_000);
  const forbidden = async () => { throw new Error('Availability must not prepare, sign, or broadcast'); };
  const result = await h.call('availability', { preorderId: mainnet.preorderId }, {
    prepare: forbidden, authorize: forbidden, probe: forbidden, send: forbidden,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.preorderId, mainnet.preorderId);
  assert.equal(result.body.items.length, PREORDER_CARD_IDS.length);
  assert.deepEqual(result.body.items.map((item: { id: number }) => item.id), preorderCardIds);
  assert.equal(result.body.items[0].status, 'available');
  assert.equal(result.body.items[1].status, 'preordered');
  assert.equal(result.body.items[2].status, 'available');
  assert.equal(result.body.ethereumAddress, ETHEREUM);
  assert.equal((await h.store.get(expiring.body.order.orderId))?.status, 'prepared');
  assert.equal((await h.call('availability', { preorderId: 'unknown' })).status, 409);
  const devnet = await h.call('availability', { preorderId: config.preorderId });
  assert.equal(devnet.body.items[0].status, 'preordered');
  assert.equal(devnet.body.items[1].status, 'available');
  assert.equal(devnet.body.items[2].status, 'available');
  assert.equal((await h.store.get(expiring.body.order.orderId))?.status, 'prepared');
});

for (const preorderId of ['mi_note_cards_devnet', 'mi_note_cards']) {
  test(`${preorderId} confirmed success keeps card claims while permitting the next checkout`, async () => {
    const h = harness();
    const prepare = (cardIds: number[]) => h.call('prepare', { preorderId, buyer: BUYER, cardIds, requestId: crypto.randomUUID() });
    const first = await prepare([1]);
    h.outcome('confirmed');
    const confirmed = await h.call('submit', { preorderId, orderId: first.body.order.orderId, transactionBase64: 'buyer-signed' });
    assert.equal(confirmed.body.order.status, 'submitted');
    assert.equal(confirmed.body.order.confirmedSlot, 550);
    assert.equal((await h.call('availability', { preorderId })).body.items.find((item: { id: number }) => item.id === 1).status, 'preordered');
    assert.equal((await h.store.active(preorderId, BUYER)), null);
    assert.equal((await prepare([1])).status, 409);
    const second = await prepare([2]);
    assert.equal(second.status, 200);
    assert.equal((await prepare([3])).status, 409);
    const snapshot = await h.call('status', { preorderId, includeRecoveries: true });
    assert.equal(snapshot.body.order.orderId, second.body.order.orderId);
    assert.deepEqual(snapshot.body.recoveries.map((order: { orderId: string }) => order.orderId), [first.body.order.orderId]);
    assert.equal(snapshot.body.nextRecoveryCursor, null);
    const uncertain = await h.call('status', { preorderId, orderId: first.body.order.orderId }, {
      probe: async () => { throw new Error('RPC timeout'); },
    });
    assert.equal(uncertain.body.order.status, 'submitted');
    assert.equal(uncertain.body.order.confirmedSlot, 550);
    const cancelled = await h.call('cancel', { preorderId, orderId: first.body.order.orderId });
    assert.equal(cancelled.body.order.status, 'submitted');
    const finalized = await h.call('status', { preorderId, orderId: first.body.order.orderId }, {
      probe: async () => ({ status: 'finalized', slot: 560 }),
    });
    assert.equal(finalized.body.order.status, 'succeeded');
    assert.equal(finalized.body.order.confirmedSlot, 560);
    await assert.rejects(h.db.prepare('DELETE FROM commerce_preorder_claims WHERE order_id = ?')
      .bind(first.body.order.orderId).run(), /permanent/);
    assert.equal((await h.call('status', { preorderId, includeRecoveries: true })).body.recoveries.length, 0);
  });
}

test('confirmed rollback releases only its own claims while another checkout remains active', async () => {
  for (const outcome of ['failed', 'expired'] as const) {
    const h = harness();
    const prepared = await h.prepare([1]);
    h.outcome('confirmed');
    await h.call('submit', { preorderId: config.preorderId, orderId: prepared.body.order.orderId, transactionBase64: 'buyer-signed' });
    const next = await h.prepare([2]);
    h.outcome(outcome);
    const rolledBack = await h.call('status', { preorderId: config.preorderId, orderId: prepared.body.order.orderId });
    assert.equal(rolledBack.body.order.status, outcome);
    assert.equal(rolledBack.body.order.confirmedSlot, 550);
    assert.deepEqual((await h.store.claims(config.cluster, config.collection)).map((claim) => claim.id), [2]);
    assert.equal((await h.store.active(config.preorderId, BUYER))?.orderId, next.body.order.orderId);
  }
});

test('preorder transitions return current state in one database call without stale writes erasing confirmation', async () => {
  const calls: string[] = [];
  const h = harness({ observeCall: ({ method }) => calls.push(method) });
  async function transition<T>(operation: () => Promise<T>): Promise<T> {
    calls.length = 0;
    const result = await operation();
    assert.deepEqual(calls, ['batch']);
    return result;
  }
  const prepared = await h.prepare([1]);
  const source = (await h.store.get(prepared.body.order.orderId))!;
  const submitted = await transition(() => h.store.submit(source, { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 1100));
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.revision, source.revision + 1);
  const staleSubmission = await transition(() => h.store.submit(source, { signature: 'stale-signature', transactionBase64: 'stale-signed' }, 1150));
  assert.deepEqual(staleSubmission, submitted);
  const confirmed = await transition(() => h.store.confirm(submitted, 550, 1200));
  const staleFailure = await transition(() => h.store.finish(submitted, 'failed', 1300));
  assert.equal(staleFailure.status, 'submitted');
  assert.equal(staleFailure.confirmedSlot, 550);
  await assert.rejects(h.db.prepare(`UPDATE commerce_preorder_orders SET confirmed_slot = NULL,
    revision = revision + 1 WHERE order_id = ?`).bind(confirmed.orderId).run(), /confirmation is permanent/);
  const terminal = await transition(() => h.store.finish(confirmed, 'failed', 1400));
  assert.equal(terminal.status, 'failed');
  const staleConfirmation = await transition(() => h.store.confirm(submitted, 560, 1500));
  assert.deepEqual(staleConfirmation, terminal);
  assert.equal((await h.store.claims(config.cluster, config.collection)).length, 0);
});

test('preorder transitions accept null mutation results and retain the final persisted order', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  const prepared = await h.prepare();
  const source = (await h.store.get(prepared.body.order.orderId))!;
  let batchCalls = 0;
  const db = new Proxy(h.db, {
    get(target, property, receiver) {
      if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
        batchCalls += 1;
        const results = await target.batch<Record<string, unknown>>(statements);
        return results.map((result, index) => index < statements.length - 1 ? { ...result, results: null } : result);
      };
      return Reflect.get(target, property, receiver);
    },
  });
  const store = new PreorderStore(db);
  const submitted = await store.submit(source, { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 1100);
  assert.equal(submitted.status, 'submitted');
  assert.equal(batchCalls, 1);
  assert.deepEqual(await store.submit(source, { signature: 'stale', transactionBase64: 'stale' }, 1200), submitted);
  assert.equal(batchCalls, 2);
  const failed = await store.finish(submitted, 'failed', 1300);
  assert.equal(failed.status, 'failed');
  assert.equal(batchCalls, 3);
  assert.equal((await h.store.claims(config.cluster, config.collection)).length, 0);
});

test('preorder transitions reject malformed batch responses and unexpected final rows in one call', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  const prepared = await h.prepare();
  const source = (await h.store.get(prepared.body.order.orderId))!;
  const mutations: Record<string, (results: D1Result<Record<string, unknown>>[]) => unknown> = {
    'missing response': () => undefined,
    'missing result': (results) => results.slice(0, -1),
    'failed mutation': (results) => [{ ...results[0], success: false }, results[1]],
    'null final rows': (results) => [results[0], { ...results[1], results: null }],
    'missing order': (results) => [results[0], { ...results[1], results: [] }],
    'extra order': (results) => [results[0], { ...results[1], results: [...results[1].results, ...results[1].results] }],
    'invalid order': (results) => [results[0], { ...results[1], results: [null] }],
    'different order': (results) => [results[0], { ...results[1], results: [{ ...results[1].results[0], order_id: 'other' }] }],
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    await t.test(name, async () => {
      let batchCalls = 0;
      const db = new Proxy(h.db, {
        get(target, property, receiver) {
          if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
            batchCalls += 1;
            return mutate(await target.batch<Record<string, unknown>>(statements));
          };
          return Reflect.get(target, property, receiver);
        },
      });
      await assert.rejects(new PreorderStore(db).submit(source,
        { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 1100), {
        name: 'Error', message: 'Invalid preorder database response.',
      });
      assert.equal(batchCalls, 1);
    });
  }
});

test('preorder transitions preserve D1 execution errors unchanged', async (t) => {
  const h = harness();
  t.after(() => h.database.close());
  const prepared = await h.prepare();
  const source = (await h.store.get(prepared.body.order.orderId))!;
  const cause = new Error('D1 transport failure');
  let batchCalls = 0;
  const db = new Proxy(h.db, {
    get(target, property, receiver) {
      if (property === 'batch') return async () => { batchCalls += 1; throw cause; };
      return Reflect.get(target, property, receiver);
    },
  });
  await assert.rejects(new PreorderStore(db).submit(source,
    { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 1100), (error) => error === cause);
  assert.equal(batchCalls, 1);
  assert.equal((await h.store.get(source.orderId))?.status, 'prepared');
});

test('recovery discovery reads only public order fields and cursor metadata in one query', async t => {
  const calls: Array<{ method: string; sql?: string }> = [];
  const h = harness({ observeCall: observation => calls.push(observation) });
  t.after(() => h.database.close());
  const prepared = await h.prepare([1, 2]);
  const source = (await h.store.get(prepared.body.order.orderId))!;
  const submitted = await h.store.submit(source, { signature: SIGNATURE, transactionBase64: 'private-signed-transaction' }, 1100);
  const recovery = await h.store.confirm(submitted, 550, 1200);
  const foreground = await h.prepare([3]);
  calls.length = 0;

  const page = await h.store.recoveries(config.preorderId, BUYER);

  assert.deepEqual(page, { foreground: foreground.body.order, orders: [publicPreorder(recovery)], nextCursor: null });
  assert.deepEqual(calls.map(call => call.method), ['all']);
  const columns = h.database.prepare(calls[0].sql!).columns().map(column => column.name);
  assert.deepEqual(columns.sort(), [
    'order_id', 'preorder_id', 'buyer', 'ethereum_address', 'card_ids_json', 'assets_json', 'status',
    'signature', 'confirmed_slot', 'expires_at_ms', 'created_at_ms', 'is_recovery',
  ].sort());
  assert.equal((await h.store.get(recovery.orderId))?.signedTransaction, 'private-signed-transaction');
});

test('recovery discovery is paginated, wallet scoped, stable through finalization, and does not probe every order', async t => {
  const h = harness();
  t.after(() => h.database.close());
  const orders = [];
  for (let id = 1; id <= 22; id += 1) {
    const prepared = await h.prepare([id]);
    const source = (await h.store.get(prepared.body.order.orderId))!;
    const submitted = await h.store.submit(source, { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 1000);
    orders.push(await h.store.confirm(submitted, 500 + id, 1000));
  }
  orders.sort((left, right) => left.orderId.localeCompare(right.orderId));
  h.time(2000);
  const foreground = await h.prepare([23]);
  assert.equal(foreground.status, 200);
  const noProbe: Overrides = { probe: async () => { throw new Error('Discovery must only read recovery snapshots'); } };
  const first = await h.call('status', { preorderId: config.preorderId, includeRecoveries: true }, noProbe);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.order, foreground.body.order);
  assert.deepEqual(first.body.recoveries, orders.slice(0, 20).map(publicPreorder));
  assert.equal(typeof first.body.nextRecoveryCursor, 'string');
  assert.deepEqual(JSON.parse(Buffer.from(first.body.nextRecoveryCursor, 'base64url').toString('utf8')),
    [orders[19].createdAtMs, orders[19].orderId]);
  await h.store.finish(orders[0], 'succeeded', 1100, 600);
  const second = await h.call('status', { preorderId: config.preorderId, includeRecoveries: true,
    recoveryCursor: first.body.nextRecoveryCursor }, noProbe);
  assert.deepEqual(second.body.order, foreground.body.order);
  assert.deepEqual(second.body.recoveries, orders.slice(20).map(publicPreorder));
  assert.equal(second.body.nextRecoveryCursor, null);
  const legacy = await h.call('status', { preorderId: config.preorderId });
  assert.equal(legacy.body.order.orderId, orders[1].orderId);
  assert.equal('recoveries' in legacy.body, false);
  assert.equal((await h.call('status', { preorderId: config.preorderId, includeRecoveries: true, recoveryCursor: 'invalid' })).status, 400);
  assert.equal((await h.call('status', { preorderId: config.preorderId, includeRecoveries: true, orderId: orders[1].orderId })).status, 400);
  assert.equal((await h.call('status', { preorderId: config.preorderId, recoveryCursor: first.body.nextRecoveryCursor })).status, 400);
  h.wallet(OTHER);
  const other = await h.call('status', { preorderId: config.preorderId, includeRecoveries: true });
  assert.equal(other.body.order, null);
  assert.deepEqual(other.body.recoveries, []);
  assert.deepEqual((await h.call('status', { preorderId: 'mi_note_cards', includeRecoveries: true })).body.recoveries, []);
});

for (const preorderId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  for (const boundary of ['before', 'after'] as const) {
    test(`${preorderId} discovery retains an order confirmed ${boundary} its snapshot read`, async context => {
      let confirm: (() => void) | undefined;
      let advanced = false;
      const advance = (stage: typeof boundary, observation: { method: string; sql: string }) => {
        if (stage !== boundary || !confirm || !['first', 'all'].includes(observation.method) ||
          !observation.sql.includes('commerce_preorder_orders')) return;
        const update = confirm;
        confirm = undefined;
        advanced = true;
        update();
      };
      const h = harness({
        observeCall: observation => { if ('sql' in observation) advance('before', observation); },
        observeStatement: observation => advance('after', observation),
      });
      context.after(() => h.database.close());
      const prepared = await h.call('prepare', { preorderId, buyer: BUYER, cardIds: [1], requestId: crypto.randomUUID() });
      const submitted = await h.store.submit((await h.store.get(prepared.body.order.orderId))!,
        { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 1100);
      confirm = () => {
        const changed = h.database.prepare(`UPDATE commerce_preorder_orders SET confirmed_slot = 550,
          updated_at_ms = 1200, next_check_at_ms = 16200, revision = revision + 1
          WHERE order_id = ? AND revision = ? AND status = 'submitted'`).run(submitted.orderId, submitted.revision);
        assert.equal(changed.changes, 1);
      };
      let rpcCalls = 0;
      const unexpected = async (): Promise<never> => { rpcCalls++; throw new Error('Discovery must not contact RPC'); };
      const result = await h.call('status', { preorderId, includeRecoveries: true }, {
        probe: unexpected, send: unexpected, blockhashValid: unexpected,
      });
      assert.equal(result.status, 200);
      assert.equal(advanced, true);
      assert.equal(rpcCalls, 0);
      const discovered = [result.body.order, ...result.body.recoveries].filter(Boolean);
      assert.deepEqual(discovered.map(order => order.orderId), [submitted.orderId]);
      assert.equal(result.body.nextRecoveryCursor, null);
      if (boundary === 'before') {
        assert.equal(result.body.order, null);
        assert.equal(result.body.recoveries[0].confirmedSlot, 550);
      } else {
        assert.equal(result.body.order.confirmedSlot, null);
        assert.deepEqual(result.body.recoveries, []);
      }
      assert.equal((await h.store.get(submitted.orderId))?.confirmedSlot, 550);
    });
  }
}

for (const preorderId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  for (const foregroundStatus of ['prepared', 'submitted'] as const) {
    test(`${preorderId} recovery discovery reads ${foregroundStatus} foreground snapshots during RPC outages`, async () => {
      const h = harness();
      const prepare = (cardIds: number[]) => h.call('prepare', { preorderId, buyer: BUYER, cardIds, requestId: crypto.randomUUID() });
      const first = await prepare([1]);
      h.outcome('confirmed');
      await h.call('submit', { preorderId, orderId: first.body.order.orderId, transactionBase64: 'buyer-signed' });
      h.time(2000);
      const second = await prepare([2]);
      let foreground = (await h.store.get(second.body.order.orderId))!;
      if (foregroundStatus === 'submitted') {
        foreground = await h.store.submit(foreground, { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 2000);
      }
      const recovery = (await h.store.get(first.body.order.orderId))!;
      let rpcCalls = 0;
      const unavailable = async (): Promise<never> => { rpcCalls += 1; throw new Error('RPC outage'); };
      const outage: Overrides = { blockhashValid: unavailable, probe: unavailable, send: unavailable };
      const discovery = await h.call('status', { preorderId, includeRecoveries: true }, outage);
      assert.equal(discovery.status, 200);
      assert.equal(discovery.body.order.orderId, foreground.orderId);
      assert.equal(discovery.body.order.status, foregroundStatus);
      assert.deepEqual(discovery.body.recoveries.map((order: { orderId: string }) => order.orderId), [recovery.orderId]);
      assert.equal(rpcCalls, 0);
      assert.deepEqual(await h.store.get(foreground.orderId), foreground);
      assert.deepEqual(await h.store.get(recovery.orderId), recovery);
      if (foregroundStatus === 'prepared') {
        h.time(foreground.expiresAtMs + 1);
        const overdue = await h.call('status', { preorderId, includeRecoveries: true }, outage);
        assert.equal(overdue.status, 200);
        assert.equal(overdue.body.order.status, 'prepared');
        assert.deepEqual(await h.store.get(foreground.orderId), foreground);
        assert.equal(rpcCalls, 0);
      }
      h.outcome('finalized');
      const legacy = await h.call('status', { preorderId });
      assert.equal(legacy.body.order.orderId, recovery.orderId);
      assert.equal(legacy.body.order.status, 'succeeded');
      assert.equal('recoveries' in legacy.body, false);
      const individual = await h.call('status', { preorderId, orderId: foreground.orderId });
      assert.equal(individual.body.order.status, foregroundStatus === 'prepared' ? 'expired' : 'succeeded');
    });
  }
}

test('bounded preorder inventory candidates prioritize requested older assets without losing confirmation evidence', async context => {
  let recentReads = 0;
  let requestedReads = 0;
  const h = harness({ observeCall(call) {
    if (call.method !== 'all') return;
    if (call.sql.includes('ORDER BY preorder.created_at_ms DESC LIMIT 15')) recentReads += 1;
    if (call.sql.includes('json_each(?) AS expected')) requestedReads += 1;
  } });
  context.after(() => h.database.close());
  const orders = [];
  for (let id = 1; id <= 17; id += 1) {
    h.time(1000 + id);
    const prepared = await h.prepare([id]);
    const submitted = await h.store.submit((await h.store.get(prepared.body.order.orderId))!,
      { signature: SIGNATURE, transactionBase64: 'fully-signed' }, 1000 + id);
    orders.push(await h.store.confirm(submitted, 500 + id, 1000 + id));
  }
  const recent = await listPreorderInventoryAssets(h.db, BUYER);
  assert.equal(recent.length, 15);
  assert.equal(recent.some((asset) => asset.id === 1), false);
  const requested = await listPreorderInventoryAssets(h.db, BUYER, [orders[0].assets[0].address]);
  assert.equal(requested.length, 15);
  assert.deepEqual(requested[0], { ...orders[0].assets[0], preorderId: config.preorderId, status: 'submitted', confirmedSlot: 501 });
  const batches = [
    [orders[0].assets[0].address, orders[16].assets[0].address, orders[0].assets[0].address],
    [orders[1].assets[0].address],
  ];
  const expectedBatches = await Promise.all(batches.map(addresses => listPreorderInventoryAssets(h.db, BUYER, addresses)));
  recentReads = 0;
  requestedReads = 0;
  const recentAssets = listRecentPreorderInventoryAssets(h.db, BUYER);
  const sharedBatches = await Promise.all(batches.map(addresses => listPreorderInventoryAssets(h.db, BUYER, addresses, recentAssets)));
  assert.deepEqual(sharedBatches, expectedBatches);
  assert.equal(recentReads, 1);
  assert.equal(requestedReads, batches.length);
  for (const assets of sharedBatches) {
    assert.equal(assets.length, 15);
    assert.equal(new Set(assets.map(asset => asset.address)).size, 15);
  }
  assert.deepEqual(await listPreorderInventoryAssets(h.db, OTHER, [orders[0].assets[0].address]), []);
  await h.store.finish(orders[0], 'failed', 2000);
  assert.equal((await listPreorderInventoryAssets(h.db, BUYER, [orders[0].assets[0].address])).some((asset) => asset.id === 1), false);
});
