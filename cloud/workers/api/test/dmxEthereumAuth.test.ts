import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { ETHEREUM_API_PATHS as paths, ETHEREUM_SESSION_HEADER, type EthereumAuthScope, type EthereumSession } from '../../../../shared/ethereum/api.ts';
import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { ethereumSignerAddress, personalMessageHash, signDigest } from '../../../../shared/ethereum/crypto.ts';
import { ethereumSignInMessage } from '../../../../shared/ethereum/signIn.ts';
import { DMX_MAINNET_COLLECTION } from '../../../../shared/ethereum/dmxSale.ts';
import { verifyEthereumSession } from '../src/ethereumAuth.ts';
import { handleEthereumRequest } from '../src/ethereumHandler.ts';
import type { EthereumEnvironment } from '../src/ethereumRuntime.ts';
import { createCommerceD1Harness, d1Database } from './commerceD1Harness.ts';

const key = '0x' + '11'.repeat(32);
const wallet = ethereumSignerAddress(key);
const sepolia = '0x' + '2'.repeat(40);
const now = 2_000_000_000_000;
const migration = readFileSync('cloud/workers/api/ops-migrations/0021_ethereum_dmx_auth.sql', 'utf8');

function fixture(t: TestContext, providerFetch: typeof fetch = async () => assert.fail('EOA authentication must not use RPC.')) {
  const ops = new DatabaseSync(':memory:');
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0008_ethereum_profiles.sql', 'utf8'));
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0010_ethereum_profile_address_guards.sql', 'utf8'));
  ops.exec(migration);
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0022_ethereum_profile_networks.sql', 'utf8'));
  const commerce = createCommerceD1Harness();
  t.after(() => { ops.close(); commerce.database.close(); });
  const limiter: RateLimit = { limit: async () => ({ success: true }) };
  const env: EthereumEnvironment = {
    OPS_DB: d1Database(ops), COMMERCE_DB: commerce.db, ALCHEMY_MI_NOTE_API_KEY: 'test',
    ETHEREUM_111K_CHAIN_ID: '31337', ETHEREUM_111K_CONTRACT_ADDRESS: sepolia, ETHEREUM_111K_DEPLOYMENT_BLOCK: '0',
    ETHEREUM_111K_METADATA_BASE_URI: 'https://cdn.mons.shop/111k-sepolia/', ETHEREUM_111K_RPC_URL: 'http://127.0.0.1:8545',
    ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: sepolia, ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: DMX_MAINNET_COLLECTION,
    STAFF_AUTH_CHALLENGE_RATE_LIMITER: limiter, STAFF_AUTH_SESSION_RATE_LIMITER: limiter, PUBLIC_SHOP_RATE_LIMITER: limiter,
  };
  let time = now;
  async function request<T = Record<string, unknown>>(path: string, body?: unknown, token?: string, origin = 'https://mons.shop') {
    const response = await handleEthereumRequest(new Request(`https://api.mons.shop${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { Origin: origin, 'X-Mons-CSRF': '1', 'CF-Connecting-IP': '192.0.2.1',
        ...(token ? { [ETHEREUM_SESSION_HEADER]: token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, path.split('?')[0], { nowMs: () => time, fetch: providerFetch });
    return { status: response.status, body: await response.json() as T };
  }
  async function signIn(scope: EthereumAuthScope) {
    const challenge = await request<{ challengeId: string; message: string }>(paths.authChallenge, { ...scope, address: wallet });
    assert.equal(challenge.status, 200);
    assert.equal(challenge.body.message, ethereumSignInMessage({ ...scope, wallet, origin: 'https://mons.shop',
      challengeId: challenge.body.challengeId, nowMs: time }));
    const verification = { challengeId: challenge.body.challengeId, signature: signDigest(key, personalMessageHash(challenge.body.message)) };
    const session = await request<EthereumSession>(paths.authVerify, verification);
    assert.equal(session.status, 200);
    return { session: session.body, challenge: challenge.body, verification };
  }
  return { env, ops, request, signIn, expire: () => { time += 3_600_000; } };
}

test('auth migration preserves 111k sessions and challenges, indexes, uniqueness, and exact collection/network constraints', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0008_ethereum_profiles.sql', 'utf8'));
    db.prepare(`INSERT INTO ethereum_auth_challenges VALUES ('old-challenge', ?, 31337, '111k_devnet', 'https://mons.shop', 'message', 1, 100, 2)`).run(wallet);
    db.prepare(`INSERT INTO ethereum_auth_sessions VALUES ('old-session', 'old-challenge', 'secret', ?, 31337, '111k_devnet', 'https://mons.shop', 1, 100)`).run(wallet);
    const challenges = db.prepare('SELECT * FROM ethereum_auth_challenges').all();
    const sessions = db.prepare('SELECT * FROM ethereum_auth_sessions').all();
    db.exec(migration);
    assert.deepEqual(db.prepare('SELECT * FROM ethereum_auth_challenges').all(), challenges);
    assert.deepEqual(db.prepare('SELECT * FROM ethereum_auth_sessions').all(), sessions);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'ethereum_auth_%_expiry' ORDER BY name").all().map(row => row.name),
      ['ethereum_auth_challenges_expiry', 'ethereum_auth_sessions_expiry']);
    let id = 0;
    for (const [chain, drop, valid] of [[31337, '111k_devnet', true], [11155111, '111k_devnet', true],
      [1, 'divination_machina_x', true], [11155111, 'divination_machina_x_testnet', true],
      [1, '111k_devnet', false], [11155111, 'divination_machina_x', false], [31337, 'divination_machina_x_testnet', false], [1, 'other', false]] as const) {
      const challengeId = `challenge-${id++}`;
      const challenge = () => db.prepare(`INSERT INTO ethereum_auth_challenges VALUES (?, ?, ?, ?, 'https://mons.shop', 'message', 1, 100, NULL)`)
        .run(challengeId, wallet, chain, drop);
      const session = () => db.prepare(`INSERT INTO ethereum_auth_sessions VALUES (?, ?, 'secret', ?, ?, ?, 'https://mons.shop', 1, 100)`)
        .run(`session-${id}`, challengeId, wallet, chain, drop);
      if (valid) { challenge(); session(); assert.throws(session); }
      else { assert.throws(challenge, /CHECK constraint/); assert.throws(session, /CHECK constraint/); }
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});

for (const scope of [{ chainId: 11155111, dropId: 'divination_machina_x_testnet' },
  { chainId: 1, dropId: 'divination_machina_x' }] as const) {
  test(`shared auth, profile, address and shipment endpoints resolve ${scope.dropId} without 111k configuration`, async t => {
    const f = fixture(t);
    const { session, challenge, verification } = await f.signIn(scope);
    assert.match(challenge.message, /Sign in to Divination Machina X for delivery/);
    assert.ok(challenge.message.includes(`Chain ID: ${scope.chainId}`));
    assert.ok(challenge.message.endsWith(`urn:mons:drop:${scope.dropId}`));
    assert.equal(session.chainId, scope.chainId);
    assert.equal(session.dropId, scope.dropId);
    assert.equal((await f.request(paths.authVerify, verification)).status, 409);
    assert.equal((await f.request(paths.profile, undefined, session.token)).body.wallet, wallet);
    const address = { id: 'a'.repeat(20), encrypted: 'ciphertext', country: 'US', countryCode: 'US', hint: 'US', email: 'buyer@example.com' };
    assert.equal((await f.request(paths.addresses, address, session.token)).status, 200);
    const profile = await f.request<{ addresses: unknown[] }>(paths.profile, undefined, session.token);
    assert.equal(profile.body.addresses.length, 1);
    assert.deepEqual((await f.request(paths.shipments, undefined, session.token)).body, { orders: [], nextCursor: null });
    const authenticatedRequest = new Request('https://api.mons.shop/ethereum/dmx/redemption/prepare', {
      headers: { Origin: 'https://mons.shop', [ETHEREUM_SESSION_HEADER]: session.token },
    });
    await verifyEthereumSession(authenticatedRequest, { env: f.env, nowMs: now, config: scope });
    await assert.rejects(verifyEthereumSession(authenticatedRequest, { env: f.env, nowMs: now,
      config: { dropId: '111k_devnet', chainId: 31337 } }), { code: 'unauthenticated' });
    const otherScope = scope.chainId === 1 ? { dropId: 'divination_machina_x_testnet' as const, chainId: 11155111 }
      : { dropId: 'divination_machina_x' as const, chainId: 1 };
    await assert.rejects(verifyEthereumSession(authenticatedRequest, { env: f.env, nowMs: now, config: otherScope }), { code: 'unauthenticated' });
    assert.equal((await f.request(paths.profile, undefined, session.token, 'https://www.mons.shop')).status, 401);
    f.expire();
    assert.equal((await f.request(paths.profile, undefined, session.token)).status, 401);
  });
}

test('shared auth rejects unsupported scopes and retains the 111k sign-in contract', async t => {
  const f = fixture(t);
  for (const scope of [{ chainId: 1, dropId: '111k_devnet' }, { chainId: 11155111, dropId: 'divination_machina_x' },
    { chainId: 1, dropId: 'divination_machina_x_testnet' }, { chainId: 1, dropId: 'unknown' }]) {
    assert.equal((await f.request(paths.authChallenge, { ...scope, address: wallet })).status, 400);
  }
  assert.equal(f.ops.prepare('SELECT count(*) AS count FROM ethereum_auth_challenges').get()?.count, 0);
  const { session, challenge } = await f.signIn({ chainId: 31337, dropId: '111k_devnet' });
  assert.equal(challenge.message.split('\n')[3], 'Sign in to the 111K test collection for delivery and receipt claims.');
  assert.equal((await f.request(paths.profile, undefined, session.token)).status, 200);
  assert.equal((await f.request(paths.authLogout, {}, session.token)).status, 200);
  assert.equal((await f.request(paths.profile, undefined, session.token)).status, 401);
});

test('contract wallet profiles stay on their authenticated network and are shared by 111k and DMX on Sepolia', async t => {
  const contractWallet = '0x' + 'ab'.repeat(20);
  const signatures = new Map([[1, '0xaaaa'], [11155111, '0xbbbb']]);
  const digests = new Set<string>();
  const checkedNetworks = new Set<number>();
  const providerFetch: typeof fetch = async (url, init) => {
    const host = new URL(String(url)).hostname;
    assert.ok(host === 'eth-mainnet.g.alchemy.com' || host === 'eth-sepolia.g.alchemy.com');
    const chainId = host === 'eth-mainnet.g.alchemy.com' ? 1 : 11155111;
    const rpc = (input: { id: number; method: string; params: unknown[] }) => {
      let result: string;
      if (input.method === 'eth_chainId') {
        result = '0x' + chainId.toString(16);
      } else if (input.method === 'eth_getCode') {
        assert.equal(input.params[0], contractWallet);
        result = '0x6000';
      } else {
        assert.equal(input.method, 'eth_call');
        const call = input.params[0] as { to: string; data: string };
        assert.equal(call.to, contractWallet);
        assert.equal(call.data.slice(0, 10), encodeCall('isValidSignature(bytes32,bytes)', [], []));
        const [digest, signature] = decodeReturn(['bytes32', 'bytes'], '0x' + call.data.slice(10));
        assert.ok(digests.has(String(digest)));
        checkedNetworks.add(chainId);
        result = signature === signatures.get(chainId) ? '0x1626ba7e' : '0xffffffff';
      }
      return { jsonrpc: '2.0', id: input.id, result };
    };
    const body = JSON.parse(String(init?.body));
    return Response.json(Array.isArray(body) ? body.map(rpc) : rpc(body));
  };
  const f = fixture(t, providerFetch);
  f.env.ETHEREUM_111K_CHAIN_ID = '11155111';
  async function signIn(scope: EthereumAuthScope) {
    const challenge = await f.request<{ challengeId: string; message: string }>(paths.authChallenge, { ...scope, address: contractWallet });
    assert.equal(challenge.status, 200);
    digests.add(personalMessageHash(challenge.body.message));
    const wrongSignature = signatures.get(scope.chainId === 1 ? 11155111 : 1);
    assert.equal((await f.request(paths.authVerify, { challengeId: challenge.body.challengeId, signature: wrongSignature })).status, 401);
    const response = await f.request<EthereumSession>(paths.authVerify, {
      challengeId: challenge.body.challengeId, signature: signatures.get(scope.chainId),
    });
    assert.equal(response.status, 200);
    return response.body;
  }
  const sepoliaSession = await signIn({ chainId: 11155111, dropId: '111k_devnet' });
  const mainnetSession = await signIn({ chainId: 1, dropId: 'divination_machina_x' });
  const sepoliaAddress = { id: 'a'.repeat(20), encrypted: 'sepolia-ciphertext', country: 'AM', countryCode: 'AM',
    hint: 'Sepolia address', email: 'sepolia@example.com' };
  const mainnetAddress = { ...sepoliaAddress, encrypted: 'mainnet-ciphertext', hint: 'Mainnet address', email: 'mainnet@example.com' };
  assert.equal((await f.request(paths.addresses, sepoliaAddress, sepoliaSession.token)).status, 200);
  assert.deepEqual((await f.request(paths.profile, undefined, mainnetSession.token)).body, { wallet: contractWallet, addresses: [] });
  assert.equal((await f.request(paths.addresses, mainnetAddress, mainnetSession.token)).status, 200);
  const sepoliaProfile = { wallet: contractWallet, email: sepoliaAddress.email, addresses: [sepoliaAddress] };
  assert.deepEqual((await f.request(paths.profile, undefined, sepoliaSession.token)).body, sepoliaProfile);
  assert.deepEqual((await f.request(paths.profile, undefined, mainnetSession.token)).body,
    { wallet: contractWallet, email: mainnetAddress.email, addresses: [mainnetAddress] });
  const dmxSepoliaSession = await signIn({ chainId: 11155111, dropId: 'divination_machina_x_testnet' });
  assert.deepEqual((await f.request(paths.profile, undefined, dmxSepoliaSession.token)).body, sepoliaProfile);
  assert.equal((await f.request(paths.addresses, sepoliaAddress, dmxSepoliaSession.token)).status, 200);
  assert.deepEqual((await f.request(paths.profile, undefined, sepoliaSession.token)).body, sepoliaProfile);
  assert.deepEqual(checkedNetworks, new Set([1, 11155111]));
});
