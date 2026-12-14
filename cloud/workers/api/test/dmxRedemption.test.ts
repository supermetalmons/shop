import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { encodeAbi, encodeCall, decodeReturn, ETHEREUM_EVENT_TOPICS } from '../../../../shared/ethereum/abi.ts';
import { ethereumSignerAddress } from '../../../../shared/ethereum/crypto.ts';
import { dmxRedemptionReceiptTokenId } from '../../../../shared/ethereum/dmx.ts';
import { dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.ts';
import { DMX_REDEEMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.ts';
import { dmxRedemptionContext, reconcileDmxRedemption } from '../src/dmxRedemption.ts';
import { handleDmxRedemptionRequest } from '../src/dmxRedemption.ts';
import { DMX_REDEMPTION_PATHS, type DmxRedemptionPrepareRequest, type DmxRedemptionPrepareResponse } from '../../../../shared/ethereum/dmxRedemption.ts';
import { sha256Hex } from '../src/sessionSecrets.ts';
import { matchingDmxRedemptionProof } from '../src/dmxRedemptionProof.ts';
import { RpcProviderError } from '../src/ethereumProvider.ts';
import { EthereumApiError } from '../src/ethereumError.ts';
import { findDmxRedemptionRequest, insertDmxRedemption, recordDmxRedemptionProof, type DmxRedemptionRow } from '../src/dmxRedemptionStore.ts';
import { reconcileDmxRedemptions } from '../src/dmxRedemptionReconciliation.ts';
import type { EthereumLog, EthereumReceipt } from '../src/ethereumRead.ts';
import { createCommerceD1Harness, d1Database } from './commerceD1Harness.ts';
import { saveEthereumProfileAddress } from '../src/ethereumProfileStore.ts';
import { D1CommerceRepository, commerceKeys } from '../src/commerceRepository.ts';

const secret = `0x${'a11ce'.padStart(64, '0')}`;
const wallet = `0x${'11'.repeat(20)}`;
const other: `0x${string}` = `0x${'22'.repeat(20)}`;
const transactionHash = `0x${'33'.repeat(32)}`;
const nowMs = 1_800_000_000_000;
const hashAt = (height: number) => '0x' + height.toString(16).padStart(64, '0');
const hex = (value: number) => '0x' + value.toString(16);
const ZERO = `0x${'00'.repeat(20)}`;
type RpcRequest = { id: number; method: string; params: unknown[] };
type RpcProvider = 'alchemy' | 'quicknode';

function receiptFor(row: DmxRedemptionRow, blockNumber = 101): EthereumReceipt {
  const ids = (JSON.parse(row.token_ids_json) as string[]).map(Number);
  const receipts = ids.map(dmxRedemptionReceiptTokenId);
  const common = { address: row.contract_address, blockNumber: hex(blockNumber), blockHash: hashAt(blockNumber), transactionHash, removed: false };
  const transfer = (from: string, to: string, id: number | bigint, index: number): EthereumLog => ({ ...common,
    topics: [ETHEREUM_EVENT_TOPICS.Transfer, encodeAbi(['address'], [from]), encodeAbi(['address'], [to]), encodeAbi(['uint256'], [id])],
    data: '0x', logIndex: hex(index) });
  return { transactionHash, blockNumber: hex(blockNumber), blockHash: hashAt(blockNumber), status: '0x1', from: row.wallet, to: row.contract_address,
    logs: [...ids.map((id, index) => transfer(row.wallet, ZERO, id, index)),
      ...receipts.map((id, index) => transfer(ZERO, row.wallet, id, ids.length + index)), { ...common,
        topics: [DMX_REDEEMED_TOPIC, encodeAbi(['uint256'], [row.order_id]), encodeAbi(['address'], [row.wallet]), encodeAbi(['address'], [row.wallet])],
        data: encodeAbi(['uint256', 'uint256[]', 'uint256[]', 'uint256[]', 'uint256'], [0, ids, [], receipts, 0]), logIndex: hex(ids.length * 2) }] };
}

async function fixture(t: TestContext, chainId: 1 | 11155111 = 11155111, addressChainId = chainId) {
  const commerce = createCommerceD1Harness();
  const ops = new DatabaseSync(':memory:');
  t.after(() => { commerce.database.close(); ops.close(); });
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0008_ethereum_profiles.sql', 'utf8'));
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0010_ethereum_profile_address_guards.sql', 'utf8'));
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0021_ethereum_dmx_auth.sql', 'utf8'));
  ops.exec(readFileSync('cloud/workers/api/ops-migrations/0022_ethereum_profile_networks.sql', 'utf8'));
  const opsDb = d1Database(ops);
  const address = await saveEthereumProfileAddress(opsDb, addressChainId, { wallet, id: 'AbCdEfGhIjKlMnOpQrSt', country: 'Armenia',
    countryCode: 'AM', hint: 'Ada', encrypted: 'encrypted', email: 'holder@example.com', createdAtMs: nowMs, updatedAtMs: nowMs });
  const network = dmxStripeNetwork(chainId);
  const sessionId = crypto.randomUUID();
  const sessionSecret = 'a'.repeat(43);
  ops.prepare(`INSERT INTO ethereum_auth_sessions
    (session_id, challenge_id, secret_hash, wallet, chain_id, drop_id, origin, created_at_ms, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sessionId, crypto.randomUUID(), await sha256Hex(sessionSecret), wallet, chainId, network.dropId, 'https://mons.shop', nowMs, nowMs + 3_600_000);
  const state = { nowMs, head: 100, final: 98, headTime: nowMs / 1000, finalTime: nowMs / 1000 - 30,
    paused: false, signer: ethereumSignerAddress(secret), owner: wallet, receipt: null as EthereumReceipt | null,
    reorg: false, failLogs: false, wrongChain: false, conflictingFinal: false,
    changedFinal: null as Partial<Record<'hash' | 'number' | 'timestamp', string>> | null,
    logRangeLimit: Infinity, logError: null as { code: number; message: string } | null,
    logRanges: [] as Array<[number, number]>, afterLogRead: null as (() => void) | null,
    proofBlockReads: 0, calls: [] as string[], usedOrderResponses: [] as boolean[],
    providerRequests: [] as Array<RpcRequest & { provider: RpcProvider }>,
    providerFailure: null as ((provider: RpcProvider, requests: RpcRequest[]) => Response | undefined) | null };
  const providerFetch: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as RpcRequest | RpcRequest[];
    const requests = Array.isArray(body) ? body : [body];
    const provider: RpcProvider = String(url).includes('.quiknode.pro') ? 'quicknode' : 'alchemy';
    state.providerRequests.push(...requests.map(request => ({ ...request, provider })));
    const failure = state.providerFailure?.(provider, requests);
    if (failure) return failure;
    const rpc = (request: RpcRequest) => {
      state.calls.push(request.method);
      let result: unknown;
      const block = (height: number, timestamp: number) => ({ number: hex(height), hash: state.reorg && height === 101 ? hashAt(1001) : hashAt(height), timestamp: hex(timestamp) });
      if (request.method === 'eth_chainId') result = hex(state.wrongChain ? 10 : chainId);
      else if (request.method === 'eth_blockNumber') result = hex(state.head);
      else if (request.method === 'eth_getBlockByNumber') {
        const tag = request.params[0];
        result = tag === 'latest' ? block(state.head, state.headTime) : tag === 'finalized' ? block(state.final, state.finalTime)
          : block(Number(BigInt(String(tag))), state.finalTime);
        if (state.changedFinal && tag === hex(state.final)) result = { ...(result as object), ...state.changedFinal };
        if (state.conflictingFinal && (tag === 'finalized' || tag === hex(101) && ++state.proofBlockReads > 1)) {
          result = { ...(result as Record<string, unknown>), hash: hashAt(1001) };
        }
      } else if (request.method === 'eth_getTransactionReceipt') result = request.params[0] === transactionHash ? state.receipt : null;
      else if (request.method === 'eth_getLogs') {
        const query = request.params[0] as { fromBlock: string; toBlock: string; topics: string[] };
        const from = Number(BigInt(query.fromBlock)), through = Number(BigInt(query.toBlock));
        state.logRanges.push([from, through]);
        state.afterLogRead?.();
        if (state.failLogs) throw new Error('RPC unavailable');
        const error = state.logError ?? (through - from + 1 > state.logRangeLimit
          ? { code: -32005, message: 'block range limit exceeded' } : null);
        if (error) return { jsonrpc: '2.0', id: request.id, error };
        const receiptBlock = state.receipt ? Number(BigInt(state.receipt.blockNumber)) : Infinity;
        result = state.receipt?.status === '0x1' && !state.reorg && from <= receiptBlock && through >= receiptBlock
          ? state.receipt.logs.filter(log => log.topics[0] === DMX_REDEEMED_TOPIC && log.topics[1] === query.topics[1]) : [];
      } else if (request.method === 'eth_call') {
        const call = request.params[0] as { to: string; data: string };
        assert.equal(call.to, network.collectionAddress);
        const selector = call.data.slice(0, 10);
        if (selector === encodeCall('quoteSigner()', [], [])) result = encodeAbi(['address'], [state.signer]);
        else if (selector === encodeCall('redemptionsPaused()', [], [])) result = encodeAbi(['bool'], [state.paused]);
        else if (selector === encodeCall('ownerOf(uint256)', [], [])) result = encodeAbi(['address'], [state.owner]);
        else if (selector === encodeCall('usedRedemptionOrders(uint256)', [], [])) {
          const [id] = decodeReturn(['uint256'], '0x' + call.data.slice(10));
          const matching = state.receipt?.logs.some(log => log.topics[0] === DMX_REDEEMED_TOPIC && log.topics[1] === encodeAbi(['uint256'], [id]));
          result = encodeAbi(['bool'], [state.usedOrderResponses.shift() ?? Boolean(matching && !state.reorg &&
            state.receipt?.status === '0x1' && state.final >= Number(BigInt(state.receipt.blockNumber)))]);
        } else assert.fail('Unexpected call ' + call.data);
      } else assert.fail('Unexpected RPC ' + request.method);
      return { jsonrpc: '2.0', id: request.id, result };
    };
    return Response.json(Array.isArray(body) ? body.map(rpc) : rpc(body));
  };
  const env = { COMMERCE_DB: commerce.db, OPS_DB: opsDb, ALCHEMY_MI_NOTE_API_KEY: 'test',
    STAFF_AUTH_SESSION_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: dmxStripeNetwork(11155111).collectionAddress,
    ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: dmxStripeNetwork(1).collectionAddress,
    ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: secret, ETHEREUM_TAROT_MAINNET_SIGNER_SECRET: secret } as unknown as Env;
  const context = () => dmxRedemptionContext(env, chainId, AbortSignal.timeout(10_000), providerFetch, state.nowMs);
  const request = { chainId, tokenIds: ['7', '3'], addressId: address.id, requestId: crypto.randomUUID() };
  const load = async () => {
    const row = await findDmxRedemptionRequest(commerce.db, chainId, network.collectionAddress, wallet, request.requestId);
    assert.ok(row);
    return row;
  };
  const repository = new D1CommerceRepository(commerce.db);
  const order = (row: DmxRedemptionRow) => repository.get(commerceKeys.deliveryOrder(network.dropId, String(row.order_id)));
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) => handleDmxRedemptionRequest(
    new Request('https://api.mons.shop' + path, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { Origin: 'https://mons.shop', 'CF-Connecting-IP': '198.51.100.2', 'Content-Type': 'application/json',
        'X-Mons-CSRF': '1', 'X-Mons-Ethereum-Session': `mons_eth_v1.${sessionId}.${sessionSecret}`, ...headers } }), env,
    path.split('?')[0], { fetch: providerFetch, nowMs: () => state.nowMs });
  const prepare = async (body: DmxRedemptionPrepareRequest): Promise<DmxRedemptionPrepareResponse> => {
    const response = await call(DMX_REDEMPTION_PATHS.prepare, body);
    const value = await response.json() as DmxRedemptionPrepareResponse & { error?: { message: string } };
    if (response.status !== 200) throw new Error(value.error?.message ?? 'Request failed');
    return value;
  };
  return { ...commerce, env, state, context, request, load, order, repository, providerFetch, network, call, prepare };
}

test('mainnet redemption remains bound to the collection when sale version settings are inconsistent', async t => {
  const f = await fixture(t, 1);
  f.env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS = '0x' + '22'.repeat(20);
  f.env.ETHEREUM_DMX_MAINNET_SALE_VERSION = '2';
  assert.equal(f.context().config.contractAddress, f.network.collectionAddress);
  f.env.ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS = f.env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS;
  assert.throws(f.context, /collection does not match/);
});

for (const chainId of [11155111, 1] as const) {
  test(`DMX ${chainId} cannot prepare with an address saved for the same wallet on another network`, async t => {
    const f = await fixture(t, chainId, chainId === 1 ? 11155111 : 1);
    const response = await f.call(DMX_REDEMPTION_PATHS.prepare, f.request);
    assert.equal(response.status, 409);
    assert.match((await response.json() as { error: { message: string } }).error.message, /Add a shipping address and email/);
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemptions').get()!.n, 0);
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemption_cards').get()!.n, 0);
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_documents').get()!.n, 0);
  });

  test(`DMX ${chainId} free redemption reserves once, verifies finalized burns and publishes one order`, async t => {
    const f = await fixture(t, chainId);
    const prepared = await f.prepare(f.request);
    assert.deepEqual(await f.prepare(f.request), prepared);
    assert.equal(prepared.transaction.value, '0x0');
    assert.equal(prepared.quote.fee, 0); assert.equal(prepared.quote.configId, 0); assert.equal(prepared.quote.recipient, wallet);
    const [inputs, outputs] = decodeReturn(['uint256[]', 'uint256[]', '(uint256,address,address,uint256,uint256,uint256)', 'bytes'], '0x' + prepared.transaction.data.slice(10));
    assert.deepEqual(inputs, [3n, 7n]); assert.deepEqual(outputs, []);
    let row = await f.load();
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemption_cards').get()!.n, 2);
    f.state.receipt = receiptFor(row); f.state.head = 101;
    row = await reconcileDmxRedemption(f.context(), row, transactionHash);
    assert.equal(row.status, 'pending'); assert.equal(await f.order(row), null);
    f.state.final = 101; f.state.finalTime += 60;
    row = await reconcileDmxRedemption(f.context(), row);
    assert.equal(row.status, 'confirmed'); assert.ok(row.published_at_ms);
    const order = await f.order(row); assert.equal(order?.data.receiptsMinted, 2);
    assert.deepEqual(order?.data.items, [3, 7].map(id => ({ kind: 'dude', refId: id, tokenId: String(id),
      assetId: `eip155:${chainId}:${f.network.collectionAddress}:${id}` })));
    await reconcileDmxRedemption(f.context(), row, transactionHash);
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_documents').get()!.n, 1);
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_notification_outbox').get()!.n, 1);
  });
}

test('DMX server recovers a successful burn without browser hash reporting', async t => {
  const f = await fixture(t);
  await f.prepare(f.request);
  const row = await f.load(); f.state.receipt = receiptFor(row); f.state.head = 103; f.state.final = 102;
  const result = await reconcileDmxRedemptions(f.env, AbortSignal.timeout(10_000), { fetch: f.providerFetch, nowMs: () => nowMs + 60_000 });
  assert.equal(result.completed, 1); assert.ok((await f.load()).published_at_ms);
});

test('DMX overlap, different address, owner, pause, signer and stale time fail before another authorization', async t => {
  const f = await fixture(t);
  await f.prepare(f.request);
  await assert.rejects(f.prepare({ ...f.request, requestId: crypto.randomUUID() }), /pending redemption/);
  await assert.rejects(f.prepare({ ...f.request, addressId: 'Z'.repeat(20) }), /different selection or address/);
  f.state.owner = other;
  await assert.rejects(f.prepare(f.request), /Only your owned/);
  f.state.owner = wallet; f.state.paused = true;
  await assert.rejects(f.prepare(f.request), /temporarily paused/);
  f.state.paused = false; f.state.signer = other;
  await assert.rejects(f.prepare(f.request), /signing is unavailable/);
  f.state.signer = ethereumSignerAddress(secret); f.state.headTime -= 601;
  await assert.rejects(f.prepare(f.request), /time is stale/);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemptions').get()!.n, 1);
});

test('DMX expired authorization releases cards only after finalized unused-order verification', async t => {
  const f = await fixture(t);
  await f.prepare(f.request);
  let row = await f.load();
  f.state.nowMs += 700_000; f.state.headTime += 700; f.state.head = 180; f.state.final = 100;
  row = await reconcileDmxRedemption(f.context(), row);
  assert.equal(row.status, 'prepared');
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemption_cards').get()!.n, 2);
  f.state.finalTime += 700; f.state.final = 5000; f.state.head = 5001;
  row = await reconcileDmxRedemption(f.context(), row);
  assert.equal(row.status, 'failed');
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemption_cards').get()!.n, 0);
  await f.prepare({ ...f.request, requestId: crypto.randomUUID() });
});

test('DMX event verifier rejects changed recipient, outputs, receipt mapping and missing burns', async t => {
  const f = await fixture(t); await f.prepare(f.request);
  const row = await f.load(); const receipt = receiptFor(row);
  assert.equal(matchingDmxRedemptionProof(row, receipt).cardIds.length, 2);
  const wrongRecipient = structuredClone(receipt); wrongRecipient.logs.at(-1)!.topics[3] = encodeAbi(['address'], [other]);
  const wrongOutputs = structuredClone(receipt); wrongOutputs.logs.at(-1)!.data = encodeAbi(
    ['uint256', 'uint256[]', 'uint256[]', 'uint256[]', 'uint256'], [0, [3, 7], [778], [1000779, 1000783], 0]);
  const wrongReceipts = structuredClone(receipt); wrongReceipts.logs.at(-1)!.data = encodeAbi(
    ['uint256', 'uint256[]', 'uint256[]', 'uint256[]', 'uint256'], [0, [3, 7], [], [1000780, 1000783], 0]);
  for (const invalid of [wrongRecipient, wrongOutputs, wrongReceipts, { ...receipt, logs: receipt.logs.slice(1) },
    { ...receipt, status: '0x0' }, { ...receipt, logs: [...receipt.logs, receipt.logs.at(-1)!] }]) {
    assert.throws(() => matchingDmxRedemptionProof(row, invalid), /does not match/);
  }
});

test('DMX reorg before finality cannot create an order and a later canonical burn recovers', async t => {
  const f = await fixture(t); await f.prepare(f.request);
  let row = await f.load(); f.state.receipt = receiptFor(row); f.state.head = 102;
  row = await reconcileDmxRedemption(f.context(), row, transactionHash);
  f.state.reorg = true; f.state.final = 100;
  row = await reconcileDmxRedemption(f.context(), row);
  assert.equal(await f.order(row), null); assert.equal(row.status, 'prepared');
  f.state.reorg = false; f.state.final = 102;
  row = await reconcileDmxRedemption(f.context(), row);
  assert.ok(row.published_at_ms);
});

test('DMX authenticated routes enforce scopes, bounds, CSRF and return recoverable status', async t => {
  const f = await fixture(t);
  const path = DMX_REDEMPTION_PATHS.prepare;
  for (const body of [{ ...f.request, tokenIds: ['1000001'] }, { ...f.request, tokenIds: ['0'] },
    { ...f.request, tokenIds: Array.from({ length: 25 }, (_, index) => String(index + 1)) },
    { ...f.request, tokenIds: ['1', '1'] }, { ...f.request, recipient: other },
    { ...f.request, chainId: 31337 }]) {
    assert.equal((await f.call(path, body)).status, 400);
  }
  assert.equal((await f.call(path, { ...f.request, chainId: 1 })).status, 401);
  assert.equal((await f.call(path, f.request, { 'X-Mons-Ethereum-Session': '' })).status, 401);
  assert.equal((await f.call(path, f.request, { 'X-Mons-CSRF': '' })).status, 403);
  assert.equal((await f.call(path, f.request, { Origin: 'https://attacker.invalid' })).status, 403);
  const prepared = await f.call(path, f.request);
  assert.equal(prepared.status, 200, await prepared.clone().text());
  const statusPath = `${DMX_REDEMPTION_PATHS.status}?chainId=11155111&requestId=${f.request.requestId}`;
  const before = await f.call(statusPath);
  assert.equal(before.status, 200, await before.clone().text());
  assert.equal((await before.json() as { state: string }).state, 'prepared');
  f.state.head = 200; f.state.final = 190; f.state.finalTime += 700; f.state.headTime += 700; f.state.nowMs += 700_000;
  const after = await f.call(statusPath);
  assert.equal(after.status, 200, await after.clone().text());
  const expired = await after.json() as { state: string; finalized: boolean };
  assert.equal(expired.state, 'failed'); assert.equal(expired.finalized, true);
});

test('DMX missing-hash recovery includes a burn below the earlier unsafe ownership head', async t => {
  const f = await fixture(t); f.state.head = 120;
  await f.prepare(f.request);
  let row = await f.load();
  assert.equal(row.created_block, 98);
  f.state.head = 110; f.state.final = 108; f.state.receipt = receiptFor(row);
  row = await reconcileDmxRedemption(f.context(), row);
  assert.ok(row.published_at_ms);
});

test('DMX rejects conflicting finalized-height hashes before publication', async t => {
  const f = await fixture(t); await f.prepare(f.request);
  const row = await f.load(); f.state.receipt = receiptFor(row); f.state.final = 101; f.state.head = 102;
  f.state.conflictingFinal = true;
  await assert.rejects(reconcileDmxRedemption(f.context(), row, transactionHash), /changed during redemption/);
  assert.equal(await f.order(row), null);
});

test('DMX SQL fences reject preparation and proof writes after Commerce pauses', async t => {
  const f = await fixture(t); await f.prepare(f.request);
  const row = await f.load();
  const clock = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";
  f.database.exec(`INSERT INTO commerce_authority_control_lease
    (singleton, lease_token, acquired_at_ms, expires_at_ms) VALUES (1, '${crypto.randomUUID()}', ${clock}, ${clock} + 60000)`);
  f.database.exec(`UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
    paused_at_ms = NULL, updated_at_ms = ${clock} WHERE singleton = 1`);
  f.database.exec('DELETE FROM commerce_authority_control_lease');
  await assert.rejects(insertDmxRedemption(f.db, { ...row, order_id: row.order_id + 1, token_ids_json: '["9"]', request_id: crypto.randomUUID() }, f.network.dropId), /commerce authority is unavailable/);
  await assert.rejects(recordDmxRedemptionProof(f.db, row, matchingDmxRedemptionProof(row, receiptFor(row)), true, nowMs + 1), /commerce authority is unavailable/);
  await assert.rejects(f.prepare(f.request), /Commerce is temporarily paused/);
  assert.equal((await f.load()).status, 'prepared');
});


test('DMX range-limited hashless recovery checkpoints contiguous pages and survives retries', async t => {
  const f = await fixture(t); await f.prepare(f.request);
  const original = await f.load();
  f.state.head = 2101; f.state.final = 2100; f.state.logRangeLimit = 2;
  f.state.receipt = receiptFor(original, 105);
  let row = await reconcileDmxRedemption(f.context(), original);
  assert.deepEqual(f.state.logRanges[0], [98, 2097]);
  assert.deepEqual(f.state.logRanges.at(-1), [98, 99]);
  assert.equal(row.next_block, 100);
  assert.equal(row.transaction_hash, null);
  assert.equal(await f.order(row), null);
  f.state.logError = { code: -32602, message: 'invalid parameters' };
  await assert.rejects(reconcileDmxRedemption(f.context(), row), error => error instanceof EthereumApiError && error.code === 'unavailable');
  assert.deepEqual(await f.load(), row);
  f.state.logError = null;
  row = await reconcileDmxRedemption(f.context(), await f.load());
  assert.equal(row.next_block, 102);
  assert.deepEqual(await reconcileDmxRedemption(f.context(), original), row);
  row = await reconcileDmxRedemption(f.context(), row);
  assert.equal(row.next_block, 104);
  row = await reconcileDmxRedemption(f.context(), row);
  assert.equal(row.status, 'confirmed');
  assert.equal(row.transaction_hash, transactionHash);
  assert.ok(row.published_at_ms);
  await reconcileDmxRedemption(f.context(), row);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS count FROM commerce_documents').get()!.count, 1);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS count FROM commerce_notification_outbox').get()!.count, 1);
});

for (const kind of ['response', 'throttle', 'transport'] as const) {
  test(`DMX ${kind} log errors do not split ranges or move the recovery checkpoint`, async t => {
    const f = await fixture(t); await f.prepare(f.request);
    const row = await f.load(); f.state.final = 2100;
    if (kind === 'transport') f.state.failLogs = true;
    else f.state.logError = kind === 'throttle' ? { code: 429, message: 'rate limit' }
      : { code: -32602, message: 'invalid parameters' };
    await assert.rejects(reconcileDmxRedemption(f.context(), row), error => kind === 'response'
      ? error instanceof EthereumApiError && error.code === 'unavailable' : error instanceof RpcProviderError && error.kind === kind);
    assert.deepEqual(f.state.logRanges, [[98, 2097]]);
    assert.deepEqual(await f.load(), row);
  });
}

for (const final of [98, 2100]) {
  test(`DMX range rejection stops at one block without checkpointing from final ${final}`, async t => {
    const f = await fixture(t); await f.prepare(f.request);
    const row = await f.load(); f.state.final = final; f.state.logRangeLimit = 0;
    await assert.rejects(reconcileDmxRedemption(f.context(), row), error => error instanceof RpcProviderError && error.kind === 'range');
    assert.equal(f.state.logRanges.length, final === 98 ? 1 : 12);
    assert.deepEqual(f.state.logRanges.at(-1), [98, 98]);
    assert.deepEqual(await f.load(), row);
  });
}

test('DMX range recovery preserves its checkpoint when the finalized hash, height or timestamp changes', async t => {
  const f = await fixture(t); await f.prepare(f.request);
  const row = await f.load(); f.state.final = 2100; f.state.logRangeLimit = 2;
  for (const change of [{ hash: hashAt(1001) }, { number: hex(2101) }, { timestamp: hex(f.state.finalTime + 1) }]) {
    f.state.changedFinal = change;
    await assert.rejects(reconcileDmxRedemption(f.context(), row), { code: 'aborted', message: /changed during redemption/ });
    assert.deepEqual(f.state.logRanges.at(-1), [98, 99]);
    assert.deepEqual(await f.load(), row);
  }
  f.state.changedFinal = null;
  assert.equal((await reconcileDmxRedemption(f.context(), await f.load())).next_block, 100);
});

test('DMX cancellation interrupts range recovery without checkpointing or another request', async t => {
  const f = await fixture(t); await f.prepare(f.request);
  const row = await f.load(); f.state.final = 2100; f.state.logRangeLimit = 2;
  const controller = new AbortController();
  f.state.afterLogRead = () => controller.abort(new Error('cancelled recovery'));
  await assert.rejects(reconcileDmxRedemption({ ...f.context(), signal: controller.signal }, row), /cancelled recovery/);
  assert.deepEqual(f.state.logRanges, [[98, 2097]]);
  assert.deepEqual(await f.load(), row);
});


function enableQuickNode(f: Awaited<ReturnType<typeof fixture>>) {
  f.env.QUICKNODE_ETHEREUM_MAINNET_ENABLED = 'true';
  f.env.QUICKNODE_ETHEREUM_MAINNET_RPC_URL = 'https://dmx-tests.quiknode.pro/token';
}

test('DMX signing and every order probe independently fall back without repeating reservations', async t => {
  const f = await fixture(t, 1);
  enableQuickNode(f);
  f.state.usedOrderResponses = [true, false];
  f.state.providerFailure = (provider, requests) => {
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemptions').get()!.n, 0);
    if (provider === 'alchemy' && requests.some(request => request.method === 'eth_call')) {
      return new Response('', { status: 429 });
    }
  };
  await f.prepare(f.request);
  for (const provider of ['alchemy', 'quicknode']) {
    assert.equal(f.state.providerRequests.filter(request => request.provider === provider && request.method === 'eth_chainId').length, 3);
  }
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemptions').get()!.n, 1);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemption_cards').get()!.n, 2);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_documents').get()!.n, 0);
});

test('DMX provider fallback preserves nonfinal proof until a fresh finalized inspection', async t => {
  const f = await fixture(t, 1);
  await f.prepare(f.request);
  enableQuickNode(f);
  let row = await f.load();
  f.state.receipt = receiptFor(row); f.state.head = 102;
  f.state.providerFailure = (provider, requests) => {
    if (provider === 'alchemy' && requests.some(request => request.method === 'eth_getTransactionReceipt')) {
      throw new Error('Alchemy transport unavailable');
    }
  };
  const context = f.context();
  row = await reconcileDmxRedemption(context, row, transactionHash);
  assert.equal(row.status, 'pending');
  assert.equal(await f.order(row), null);
  assert.equal(context.providerAttempt, undefined);
  assert.equal(context.chainCheck, undefined);
  assert.equal(context.signal.aborted, false);
  f.state.final = 101;
  row = await reconcileDmxRedemption(context, row);
  assert.equal(row.status, 'confirmed');
  assert.ok(row.published_at_ms);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_documents').get()!.n, 1);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_notification_outbox').get()!.n, 1);
  assert.equal(f.state.providerRequests.filter(request => request.provider === 'quicknode' && request.method === 'eth_chainId').length, 2);
});

test('DMX background hashless recovery falls back and publishes only once', async t => {
  const f = await fixture(t, 1);
  await f.prepare(f.request);
  enableQuickNode(f);
  const row = await f.load();
  f.state.receipt = receiptFor(row); f.state.head = 103; f.state.final = 102;
  f.state.providerFailure = (provider, requests) => {
    assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_documents').get()!.n, 0);
    if (provider === 'alchemy' && requests.some(request => request.method === 'eth_getLogs')) {
      return new Response('', { status: 429 });
    }
  };
  const result = await reconcileDmxRedemptions(f.env, AbortSignal.timeout(10_000), { fetch: f.providerFetch, nowMs: () => nowMs + 60_000 });
  assert.equal(result.completed, 1);
  assert.ok((await f.load()).published_at_ms);
  assert.ok(f.state.providerRequests.some(request => request.provider === 'quicknode' && request.method === 'eth_getLogs'));
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_documents').get()!.n, 1);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM commerce_notification_outbox').get()!.n, 1);
});

test('DMX ownership rejection does not retry with the secondary provider', async t => {
  const f = await fixture(t, 1);
  enableQuickNode(f);
  f.state.owner = other;
  await assert.rejects(f.prepare(f.request), /Only your owned/);
  assert.equal(f.state.providerRequests.some(request => request.provider === 'quicknode'), false);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_redemptions').get()!.n, 0);
});

test('DMX failed primary and secondary inspections leave the recovery checkpoint unchanged', async t => {
  const f = await fixture(t, 1);
  await f.prepare(f.request);
  enableQuickNode(f);
  const row = await f.load();
  f.state.providerFailure = (_provider, requests) => {
    if (requests.some(request => request.method === 'eth_getLogs')) return new Response('', { status: 429 });
  };
  await assert.rejects(reconcileDmxRedemption(f.context(), row), error => error instanceof RpcProviderError && error.kind === 'throttle');
  assert.deepEqual(await f.load(), row);
  assert.equal(await f.order(row), null);
  assert.ok(f.state.providerRequests.some(request => request.provider === 'quicknode' && request.method === 'eth_getLogs'));
});
