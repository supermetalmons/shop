import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { ethereumSignerAddress, recoverEthereumAddress } from '../../../../shared/ethereum/crypto.ts';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.ts';
import { TAROT_API_PATHS, TAROT_AUTHORIZATION_TTL_SECONDS, TAROT_CHAIN_ID, encodeTarotClaim, encodeTarotClaimTo, tarotCodeHashInput, tarotReceiptTokenId, tarotChainId,
  type TarotBackendClaim, type TarotPrepareResponse, type TarotStatus } from '../../../../shared/ethereum/tarot.ts';
import { TAROT_CLAIMED_TOPIC, tarotClaimDigest } from '../../../../shared/ethereum/tarotCrypto.ts';
import { handleTarotRequest, type TarotEnvironment } from '../src/tarot.ts';
import { claimToWallet, inventory, newAccountClaim, prepareTransfer, readClaimOperation, reconcilePasskeyMints, submitClaimOperation } from '../src/passkeyWallet.ts';
import type { PasskeyIdentity } from '../src/passkeyAuth.ts';
import { handlePasskeyRequest } from '../src/passkeyRoutes.ts';
import { passkeyContracts, passkeyNetwork, passkeyProfile, passkeySafeDeployment, passkeySafeTransfer } from '../../../../shared/passkeySafe.ts';
import { EthereumApiError } from '../src/ethereumError.ts';
import { tarotConfig } from '../src/tarotClaimSupport.ts';
import { tarotRoutes } from '../src/tarotRoutes.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';
import { d1Database } from './commerceD1Harness.ts';
import type { TarotClaimAttempt, TarotClaimInput, TarotClaimScope } from '../src/tarotClaimRelayer.ts';
import { TarotClaimRejected, type TarotClaimFailure } from '../src/tarotClaimRejection.ts';
import { TarotClaimRelayerStore, type TarotClaimSql } from '../src/tarotClaimRelayerStore.ts';
import { DMX_CLAIM_FENCE, DMX_SEPOLIA_SALE_REVOKED_AT_MS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { DMX_MAINNET_CLAIM_FENCE, mainnetSaleRevokedAtMs } from '../../../../shared/ethereum/dmxMainnetClaimFence.ts';
import { activateDmxPaidAllocation } from '../src/dmxPaidClaimActivation.ts';
import { createPasskeySponsorAuthorityChain, type PasskeySponsorTransactionInput } from '../src/tarotPasskeySponsor.ts';

const NOW = 2_000_000_000_000;
const CONTRACT = `0x${'11'.repeat(20)}`;
const WALLET = `0x${'22'.repeat(20)}`;
const OTHER = `0x${'33'.repeat(20)}`;
const KEY = `0x${'44'.repeat(32)}`;
const SIGNER = ethereumSignerAddress(KEY);
const HASH = `0x${'aa'.repeat(32)}`;
const BLOCK_HASH = `0x${'bb'.repeat(32)}`;
const CODE = '11111111-1111-4111-8111-111111111111';
const BAD_CODE = '22222222-2222-4222-8222-222222222222';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const credentials = { tokenId: 1, testnet: true, code: CODE };
const BATCH_ID = '44444444-4444-4444-8444-444444444444';
type RpcRequest = { id: number; method: string; params: unknown[] };

function fixture(t: TestContext, testnet = true, contract = CONTRACT, db = createOpsTestDatabase()) {
  const chainId = tarotChainId(testnet);
  const scopedCredentials = { ...credentials, testnet };
  t.after(() => db.close());
  for (const tokenId of [1, 777]) db.prepare('INSERT INTO tarot_claim_codes VALUES (?, ?, ?, ?, ?, NULL)')
    .run(TAROT_CHAIN_ID, contract, tokenId, createHash('sha256').update(tarotCodeHashInput({ chainId: TAROT_CHAIN_ID,
      contractAddress: contract, tokenId, code: CODE })).digest('hex'), NOW);
  if (!testnet) {
    db.prepare(`INSERT INTO dmx_mainnet_claim_batches
      (batch_id,chain_id,collection_key,status,contract_address,credential_count,credential_set_sha256,created_at_ms,verified_at_ms,bound_at_ms)
      VALUES (?,1,'dmx-mainnet-v1','bound',?,777,?,?,?,?)`).run(BATCH_ID, contract, 'a'.repeat(64), NOW, NOW, NOW);
    for (const tokenId of [1, 777]) db.prepare(`INSERT INTO dmx_mainnet_bound_claim_codes
      (batch_id,chain_id,contract_address,token_id,code_hash,created_at_ms,revoked_at_ms) VALUES (?,1,?,?,?,?,NULL)`)
      .run(BATCH_ID, contract, tokenId, createHash('sha256').update(tarotCodeHashInput({ chainId: 1,
        contractAddress: contract, tokenId, code: CODE })).digest('hex'), NOW);
  }
  const calls: RpcRequest[] = [];
  const blockNumbers = new Map<string, number>();
  const limitKeys = { access: [] as string[], prepare: [] as string[], confirm: [] as string[] };
  const limiter = (kind: keyof typeof limitKeys): RateLimit => ({ limit: async ({ key }) => { limitKeys[kind].push(key); return { success: true }; } });
  let dbReads = 0;
  const env: TarotEnvironment = {
    TAROT_CLAIM_RELAYER:{getByName:() => ({
      status:async () => null, releaseDirectAuthorization:async () => true,
      claim:async () => assert.fail('Unexpected sponsored claim'), reject:async () => assert.fail('Unexpected sponsored refusal'),
    })},
    OPS_DB: d1Database(db, () => { dbReads++; }), ALCHEMY_MI_NOTE_API_KEY: 'test', ETHEREUM_111K_RPC_URL: '',
    ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: contract, ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK: '1',
    ETHEREUM_TAROT_SEPOLIA_ENABLED: 'true', ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: KEY,
    ...(!testnet ? { ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: contract, ETHEREUM_TAROT_MAINNET_DEPLOYMENT_BLOCK: '1',
      ETHEREUM_TAROT_MAINNET_ENABLED: 'true', ETHEREUM_TAROT_MAINNET_SIGNER_SECRET: KEY } : {}),
    TAROT_ACCESS_IP_RATE_LIMITER: limiter('access'), TAROT_PREPARE_RATE_LIMITER: limiter('prepare'), TAROT_CONFIRM_IP_RATE_LIMITER: limiter('confirm'),
  };
  const state = { chainId: Number(chainId), blockNumber: 100, canonicalHash: BLOCK_HASH, timestamp: NOW / 1000,
    finalizedNumber: 97, finalizedBlock: undefined as unknown,
    finalityWait: null as Promise<void> | null, finalityStarted: null as (() => void) | null,
    beforeRpc: null as ((payload: RpcRequest) => void) | null,
    claimed: 0, initial: 777, maximum: 999_999, offset: 999_999, lifetime: 600, mintingPaused: 0, signer: String(SIGNER),
    callHash: null as string | null,
    claimBlock: 0,
    receipt: null as Record<string, unknown> | null, transaction: null as Record<string, unknown> | null,
    afterCall: null as (() => void) | null };
  const blockHash = (number: number, fork = state.canonicalHash) => `0x${createHash('sha256').update(`${fork}:${number}`).digest('hex')}`;
  const result = (payload: RpcRequest): unknown => {
    calls.push(payload);
    state.beforeRpc?.(payload);
    if (payload.method === 'eth_chainId') return ethereumHexQuantity(state.chainId);
    if (payload.method === 'eth_blockNumber') return ethereumHexQuantity(state.blockNumber);
    if (payload.method === 'eth_getBlockByNumber') {
      if (payload.params[0] === 'finalized' && state.finalizedBlock !== undefined) return state.finalizedBlock;
      const number = payload.params[0] === 'latest' ? ethereumHexQuantity(state.blockNumber)
        : payload.params[0] === 'finalized' ? ethereumHexQuantity(state.finalizedNumber) : payload.params[0];
      const hash = blockHash(Number(number));
      blockNumbers.set(hash, Number(number));
      return { hash, number, timestamp: ethereumHexQuantity(state.timestamp) };
    }
    if (payload.method === 'eth_getTransactionReceipt') return state.receipt;
    if (payload.method === 'eth_getTransactionByHash') return state.transaction;
    assert.equal(payload.method, 'eth_call');
    const transaction = payload.params[0] as { to: string; data: string };
    assert.equal(transaction.to, contract);
    const reference = payload.params[1] as string | { blockHash: string; requireCanonical: boolean };
    const blockNumber = typeof reference === 'string' ? Number(reference) : blockNumbers.get(reference.blockHash)!;
    const signature = (name: string) => encodeCall(`${name}()`, [], []);
    const values: Record<string, [string, unknown]> = {
      [signature('INITIAL_CARDS')]: ['uint256', state.initial], [signature('mintingPaused')]: ['uint256', state.mintingPaused],
      [signature('MAX_CARDS')]: ['uint256', state.maximum], [signature('RECEIPT_OFFSET')]: ['uint256', state.offset],
      [signature('MAX_AUTHORIZATION_LIFETIME')]: ['uint256', state.lifetime], [signature('quoteSigner')]: ['address', state.signer],
      [encodeCall('claimed(uint256)', ['uint256'], [1])]: ['uint256', blockNumber >= state.claimBlock ? state.claimed : 0],
      [encodeCall('claimed(uint256)', ['uint256'], [777])]: ['uint256', blockNumber >= state.claimBlock ? state.claimed : 0],
    };
    const value = values[transaction.data];
    assert.ok(value, 'Unexpected Tarot contract read');
    const encoded = encodeAbi([value[0]], [value[1]]);
    state.afterCall?.();
    return encoded;
  };
  const providerFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as RpcRequest | RpcRequest[];
    if (!Array.isArray(body) && body.method === 'eth_getBlockByNumber' && body.params[0] === 'finalized') {
      state.finalityStarted?.();
      await state.finalityWait;
    }
    const respond = (payload: RpcRequest) => {
      const reference = payload.params[1] as { blockHash?: string; requireCanonical?: boolean } | undefined;
      if (payload.method === 'eth_call' && reference?.requireCanonical &&
        reference.blockHash !== blockHash(blockNumbers.get(reference.blockHash ?? '')!, state.callHash ?? state.canonicalHash)) {
        return { jsonrpc: '2.0', id: payload.id, error: { code: -32000, message: 'Block is not canonical.' } };
      }
      return { jsonrpc: '2.0', id: payload.id, result: result(payload) };
    };
    return Response.json(Array.isArray(body) ? body.map(respond) : respond(body));
  };
  const call = async (path: string, body: unknown = scopedCredentials, headers: Record<string, string> = {}, method = 'POST') => {
    const request = new Request(`https://api.mons.shop${path}`, { method,
      headers: { Origin: 'https://mons.shop', 'CF-Connecting-IP': '192.0.2.1', 'Content-Type': 'application/json', 'X-Mons-CSRF': '1', ...headers },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
    const response = await handleTarotRequest(request, env, path, { nowMs: () => NOW, fetch: providerFetch });
    return { response, body: await response.json() as Record<string, unknown> };
  };
  const prepared = async (tokenId = 1) => {
    const response = await call(TAROT_API_PATHS.prepare, { ...scopedCredentials, tokenId, wallet: WALLET });
    assert.equal(response.response.status, 200, JSON.stringify(response.body));
    return response.body as unknown as TarotPrepareResponse;
  };
  const mined = async () => {
    const quote = await prepared();
    const topics = [TAROT_CLAIMED_TOPIC, encodeAbi(['address'], [WALLET]), encodeAbi(['uint256'], [1]), encodeAbi(['uint256'], [tarotReceiptTokenId(1)])];
    const log = (topics: string[]) => ({ address: contract, topics, data: '0x', removed: false, blockNumber: '0x62',
      blockHash: blockHash(98), transactionHash: HASH });
    state.receipt = { transactionHash: HASH, blockHash: blockHash(98), blockNumber: '0x62', from: WALLET, to: contract, status: '0x1',
      logs: [log(topics), ...[1, tarotReceiptTokenId(1)].map(id => log([TRANSFER, encodeAbi(['uint256'], [0]), encodeAbi(['address'], [WALLET]), encodeAbi(['uint256'], [id])]))] };
    state.transaction = { hash: HASH, blockHash: blockHash(98), blockNumber: '0x62', from: WALLET, to: contract,
      chainId: ethereumHexQuantity(chainId), value: '0x0', input: quote.transaction.data };
    return quote;
  };
  const confirm = (includeFinalized = false) => call(TAROT_API_PATHS.confirm,
    { ...scopedCredentials, wallet: WALLET, transactionHash: HASH, ...(includeFinalized ? { includeFinalized } : {}) });
  return { env, state, calls, db, call, prepared, mined, confirm, blockHash, limitKeys, providerFetch,
    credentials: scopedCredentials, dbReads: () => dbReads };
}

test('Tarot signs a free atomic claim scoped to the token, wallet, chain and contract without consuming its code', async t => {
  const f = fixture(t);
  for (const tokenId of [1, 777]) {
    const quotes = await Promise.all([f.prepared(tokenId), f.prepared(tokenId)]);
    for (const quote of quotes) {
      assert.equal(quote.receiptTokenId, tarotReceiptTokenId(tokenId));
      assert.equal(quote.deadline, NOW / 1000 + 600);
      assert.equal(quote.transaction.value, '0x0');
      assert.equal(quote.transaction.chainId, TAROT_CHAIN_ID);
      assert.equal(quote.transaction.to, CONTRACT);
      assert.equal(quote.transaction.data, encodeTarotClaim(tokenId, quote.deadline, quote.signature));
      assert.equal(recoverEthereumAddress(tarotClaimDigest({ chainId: TAROT_CHAIN_ID, contractAddress: CONTRACT,
        wallet: WALLET, tokenId, deadline: quote.deadline }), quote.signature), SIGNER);
      assert.notEqual(recoverEthereumAddress(tarotClaimDigest({ chainId: TAROT_CHAIN_ID, contractAddress: CONTRACT,
        wallet: OTHER, tokenId, deadline: quote.deadline }), quote.signature), SIGNER);
      assert.ok(!JSON.stringify(quote).includes(CODE));
    }
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM tarot_claim_codes WHERE revoked_at_ms IS NULL').get()?.count, 2);
  assert.equal(f.limitKeys.prepare[0], f.limitKeys.prepare[1]);
  assert.notEqual(f.limitKeys.prepare[0], f.limitKeys.prepare[2]);
});

test('Tarot checks secret credentials before RPC and revalidates claimed links', async t => {
  const f = fixture(t);
  for (const body of [{ ...credentials, code: BAD_CODE }, { ...credentials, tokenId: 2 }]) {
    assert.equal((await f.call(TAROT_API_PATHS.status, body)).response.status, 401);
    assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...body, wallet: WALLET })).response.status, 401);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.limitKeys.prepare.length, 0);
  f.state.claimed = 1;
  const response = await f.call(TAROT_API_PATHS.status);
  assert.equal(response.response.status, 200);
  assert.equal((response.body as unknown as TarotStatus).claimed, true);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...credentials, wallet: WALLET })).response.status, 409);
  f.db.prepare('UPDATE tarot_claim_codes SET revoked_at_ms = ? WHERE token_id = 1').run(NOW);
  assert.equal((await f.call(TAROT_API_PATHS.status)).response.status, 401);
});

test('retired Sepolia scopes reject retained credentials before RPC or signing', async t => {
  const f = fixture(t);
  const retained = f.db.prepare('SELECT * FROM tarot_claim_codes ORDER BY token_id').all();
  f.db.prepare('INSERT INTO dmx_retired_sepolia_deployments VALUES (?, ?, ?, ?)').run(TAROT_CHAIN_ID, CONTRACT, OTHER, NOW);
  for (const [path, body] of [
    [TAROT_API_PATHS.status, credentials],
    [TAROT_API_PATHS.prepare, { ...credentials, wallet: WALLET }],
    [TAROT_API_PATHS.confirm, { ...credentials, wallet: WALLET, transactionHash: HASH }],
  ] as const) {
    const result = await f.call(path, body);
    assert.equal(result.response.status, 503);
    assert.equal((result.body.error as { code: string }).code, 'unavailable');
    assert.equal(result.body.signature, undefined);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.limitKeys.prepare.length, 0);
  assert.deepEqual(f.db.prepare('SELECT * FROM tarot_claim_codes ORDER BY token_id').all(), retained);
});

test('Sepolia retirement does not block another contract or the same address on mainnet', async t => {
  for (const testnet of [true, false]) {
    const f = fixture(t, testnet);
    f.db.prepare('INSERT INTO dmx_retired_sepolia_deployments VALUES (?, ?, ?, ?)')
      .run(TAROT_CHAIN_ID, testnet ? OTHER : CONTRACT, testnet ? CONTRACT : OTHER, NOW);
    const result = await f.call(TAROT_API_PATHS.status);
    assert.equal(result.response.status, 200);
    assert.equal((result.body as unknown as TarotStatus).config.enabled, true);
    assert.equal((await f.prepared()).transaction.chainId, tarotChainId(testnet));
  }
});

test('Tarot rejects malformed networks, extra fields and malformed requests before database or RPC work', async t => {
  const f = fixture(t);
  for (const body of [{ ...credentials, testnet: 'false' }, { ...credentials, testnet: null }, { ...credentials, tokenId: 0 },
    { ...credentials, tokenId: 778 }, { ...credentials, tokenId: '1' }, { ...credentials, code: 'basel' },
    { ...credentials, chainId: 1 }, { ...credentials, code: `${CODE} ` }]) {
    assert.equal((await f.call(TAROT_API_PATHS.status, body)).response.status, 400);
  }
  assert.equal((await f.call(TAROT_API_PATHS.status, credentials, {}, 'GET')).response.status, 405);
  assert.equal((await f.call(TAROT_API_PATHS.status, credentials, { Origin: 'https://evil.example' })).response.status, 403);
  assert.equal((await f.call(TAROT_API_PATHS.status, credentials, { 'X-Mons-CSRF': '' })).response.status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal(f.dbReads(), 0);
});

test('unconfigured mainnet requests stay unavailable without rejecting credentials or falling back to Sepolia', async t => {
  const f = fixture(t);
  for (const body of [{ tokenId: 1, code: CODE }, { ...credentials, testnet: false }]) {
    for (const path of [TAROT_API_PATHS.status, TAROT_API_PATHS.prepare]) {
      const response = await f.call(path, path === TAROT_API_PATHS.prepare ? { ...body, wallet: WALLET } : body);
      assert.equal(response.response.status, 503);
      assert.equal((response.body.error as { code: string }).code, 'unavailable');
    }
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.dbReads(), 0);
});

test('mainnet defaults and explicit false use the bound mainnet credentials and signer', async t => {
  const f = fixture(t, false);
  f.env.ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET = `0x${'55'.repeat(32)}`;
  const response = await f.call(TAROT_API_PATHS.status, { tokenId: 1, code: CODE });
  assert.equal(response.response.status, 200);
  const config = (response.body as unknown as TarotStatus).config;
  assert.equal(config.testnet, false);
  assert.equal(config.chainId, 1);
  assert.equal(config.enabled, true);
  assert.equal(config.explorerUrl, 'https://etherscan.io');
  for (const tokenId of [1, 777]) {
    const quote = await f.prepared(tokenId);
    assert.equal(quote.transaction.chainId, 1);
    assert.equal(quote.transaction.to, CONTRACT);
    assert.equal(recoverEthereumAddress(tarotClaimDigest({ chainId: 1, contractAddress: CONTRACT,
      wallet: WALLET, tokenId, deadline: quote.deadline }), quote.signature), SIGNER);
    assert.notEqual(recoverEthereumAddress(tarotClaimDigest({ chainId: TAROT_CHAIN_ID, contractAddress: CONTRACT,
      wallet: WALLET, tokenId, deadline: quote.deadline }), quote.signature), SIGNER);
  }
});

test('mainnet retains credentials while the staged batch is unbound or points at another deployment', async t => {
  const f = fixture(t, false);
  f.db.prepare("UPDATE dmx_mainnet_claim_batches SET status='staged',contract_address=NULL,bound_at_ms=NULL").run();
  for (const path of [TAROT_API_PATHS.status, TAROT_API_PATHS.prepare]) {
    const response = await f.call(path, path === TAROT_API_PATHS.prepare ? { ...f.credentials, wallet: WALLET } : f.credentials);
    assert.equal(response.response.status, 503);
    assert.equal((response.body.error as { code: string }).code, 'unavailable');
  }
  f.db.prepare("UPDATE dmx_mainnet_claim_batches SET status='bound',contract_address=?,bound_at_ms=?").run(OTHER, NOW);
  assert.equal((await f.call(TAROT_API_PATHS.status)).response.status, 503);
  assert.equal(f.calls.length, 0);
});

test('mainnet does not accept staging or Sepolia hashes, revoked credentials, or a missing mainnet signer', async t => {
  const f = fixture(t, false);
  const request = { ...f.credentials, wallet: WALLET };
  delete f.env.ETHEREUM_TAROT_MAINNET_SIGNER_SECRET;
  assert.equal((await f.call(TAROT_API_PATHS.prepare, request)).response.status, 503);
  f.env.ETHEREUM_TAROT_MAINNET_SIGNER_SECRET = KEY;
  for (const codeHash of [createHash('sha256').update(tarotCodeHashInput({ chainId: TAROT_CHAIN_ID,
    contractAddress: CONTRACT, tokenId: 1, code: CODE })).digest('hex'),
    createHash('sha256').update(`mons:dmx:mainnet-staging:v1:1:${BATCH_ID}:1:${CODE}`).digest('hex')]) {
    f.db.prepare('UPDATE dmx_mainnet_bound_claim_codes SET code_hash=? WHERE token_id=1').run(codeHash);
    assert.equal((await f.call(TAROT_API_PATHS.prepare, request)).response.status, 401);
  }
  const valid = createHash('sha256').update(tarotCodeHashInput({ chainId: 1,
    contractAddress: CONTRACT, tokenId: 1, code: CODE })).digest('hex');
  f.db.prepare('UPDATE dmx_mainnet_bound_claim_codes SET code_hash=?,revoked_at_ms=? WHERE token_id=1').run(valid, NOW);
  assert.equal((await f.call(TAROT_API_PATHS.status)).response.status, 401);
});

test('mainnet confirms its own chain and keeps recovery readable while disabled or paused', async t => {
  const f = fixture(t, false);
  await f.mined();
  f.state.claimed = 1;
  f.state.mintingPaused = 1;
  f.env.ETHEREUM_TAROT_MAINNET_ENABLED = 'false';
  delete f.env.ETHEREUM_TAROT_MAINNET_SIGNER_SECRET;
  const status = await f.call(TAROT_API_PATHS.status);
  assert.equal(status.response.status, 200);
  assert.equal(status.body.claimed, true);
  assert.equal((status.body.config as TarotStatus['config']).enabled, false);
  assert.equal((await f.confirm()).body.status, 'confirmed');
  f.state.chainId = TAROT_CHAIN_ID;
  assert.equal((await f.confirm()).response.status, 503);
});

test('Tarot status shows the claim at its first canonical confirmation', async t => {
  const f = fixture(t);
  f.state.claimed = 1;
  f.state.claimBlock = 100;
  let response = await f.call(TAROT_API_PATHS.status);
  assert.equal(response.body.claimed, true);
  assert.equal(response.body.observedBlock, 100);
  assert.equal((response.body.config as TarotStatus['config']).confirmationBlocks, 1);
  assert.equal(response.body.observedTimestamp, NOW / 1000);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...credentials, wallet: WALLET })).response.status, 409);
  f.state.blockNumber = 99;
  response = await f.call(TAROT_API_PATHS.status);
  assert.equal(response.body.claimed, false);
  assert.equal(response.body.observedBlock, 99);
  f.env.ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK = '101';
  assert.equal((await f.call(TAROT_API_PATHS.status)).response.status, 503);
});

test('Tarot rejects status and signing reads from another fork even when header hashes agree', async t => {
  const f = fixture(t);
  f.state.callHash = HASH;
  f.state.claimed = 1;
  assert.equal((await f.call(TAROT_API_PATHS.status)).response.status, 503);
  f.state.claimed = 0;
  assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...credentials, wallet: WALLET })).response.status, 503);
});

test('Tarot rate limits access and preparation together, separates confirmation, and fails closed', async t => {
  const f = fixture(t);
  await f.call(TAROT_API_PATHS.status);
  await f.prepared();
  await f.confirm();
  assert.equal(f.limitKeys.access[0], f.limitKeys.access[1]);
  assert.equal(f.limitKeys.confirm.length, 1);
  f.env.TAROT_ACCESS_IP_RATE_LIMITER = { limit: async () => ({ success: false }) };
  const calls = f.calls.length;
  const reads = f.dbReads();
  const denied = await f.call(TAROT_API_PATHS.status);
  assert.equal(denied.response.status, 429);
  assert.equal(denied.response.headers.get('Retry-After'), '60');
  assert.equal(f.calls.length, calls);
  assert.equal(f.dbReads(), reads);
  assert.equal((await f.call(TAROT_API_PATHS.status, credentials, { 'CF-Connecting-IP': '' })).response.status, 503);
  f.env.TAROT_ACCESS_IP_RATE_LIMITER = { limit: async () => ({ success: true }) };
  f.env.TAROT_PREPARE_RATE_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...credentials, wallet: WALLET })).response.status, 429);
  assert.equal(f.calls.length, calls);
});

test('background Tarot observations have a bounded quota separate from fresh access and receipt confirmation', async t => {
  const f = fixture(t);
  const counts = { access: new Map<string, number>(), confirm: new Map<string, number>() };
  const limiter = (kind: keyof typeof counts, maximum: number): RateLimit => ({ limit: async ({ key }) => {
    const count = (counts[kind].get(key) ?? 0) + 1;
    counts[kind].set(key, count);
    return { success: count <= maximum };
  } });
  f.env.TAROT_ACCESS_IP_RATE_LIMITER = limiter('access', 30);
  f.env.TAROT_CONFIRM_IP_RATE_LIMITER = limiter('confirm', 60);
  for (let index = 0; index < 60; index++) {
    const flags = index % 2 ? { includeFinalized: true } : { background: true };
    const response = await f.call(TAROT_API_PATHS.status, { ...f.credentials, ...flags },
      { Origin: index % 2 ? 'https://mons.shop' : 'http://localhost:3000' });
    assert.equal(response.response.status, 200);
  }
  assert.equal(counts.access.size, 0);
  assert.equal(counts.confirm.size, 1);
  const [observationKey] = counts.confirm.keys();
  const reads = f.dbReads();
  const rpcCalls = f.calls.length;
  assert.equal((await f.call(TAROT_API_PATHS.status, { ...f.credentials, background: true })).response.status, 429);
  assert.equal((await f.call(TAROT_API_PATHS.status, { ...f.credentials, includeFinalized: true })).response.status, 429);
  assert.equal(f.dbReads(), reads);
  assert.equal(f.calls.length, rpcCalls);
  assert.equal((await f.call(TAROT_API_PATHS.status)).response.status, 200);
  await f.prepared();
  const backend = sponsoredFixture(f);
  assert.equal((await f.call(TAROT_API_PATHS.claim, backend.request)).response.status, 200);
  assert.equal((await f.confirm()).response.status, 200);
  assert.equal(counts.access.size, 1);
  assert.equal([...counts.access.values()][0], 3);
  assert.equal(counts.confirm.size, 2);
  assert.equal(counts.confirm.get(observationKey), 62);
  assert.ok([...counts.confirm.keys()].some(key => key !== observationKey && counts.confirm.get(key) === 1));
});

test('malformed Tarot bodies consume their original quota before any credential or chain reads', async t => {
  const f = fixture(t);
  const counts = { access: 0, confirm: 0 };
  f.env.TAROT_ACCESS_IP_RATE_LIMITER = { limit: async () => ({ success: ++counts.access <= 2 }) };
  f.env.TAROT_CONFIRM_IP_RATE_LIMITER = { limit: async () => ({ success: ++counts.confirm <= 2 }) };
  for (const path of [TAROT_API_PATHS.status, TAROT_API_PATHS.confirm]) {
    const body = { ...f.credentials, tokenId: 0, includeFinalized: true,
      ...(path === TAROT_API_PATHS.status ? { background: true } : { wallet: WALLET, transactionHash: HASH }) };
    assert.equal((await f.call(path, body)).response.status, 400);
    assert.equal((await f.call(path, body)).response.status, 400);
    const rejected = await f.call(path, body);
    assert.equal(rejected.response.status, 429);
    assert.equal(rejected.response.headers.get('Retry-After'), '60');
  }
  assert.deepEqual(counts, { access: 3, confirm: 3 });
  assert.equal(f.dbReads(), 0);
  assert.equal(f.calls.length, 0);
});

test('Tarot rejects missing or malformed trusted IPs without a localhost-origin fallback', async t => {
  const f = fixture(t);
  for (const ip of ['', 'unknown', '256.1.2.3', '192.0.2.1:443', '192.0.2.1, 192.0.2.2', '[2001:db8::1]', '2001:db8:::1']) {
    for (const Origin of ['https://mons.shop', 'http://localhost:3000']) {
      assert.equal((await f.call(TAROT_API_PATHS.status, credentials, { Origin, 'CF-Connecting-IP': ip })).response.status, 503);
    }
  }
  assert.equal(f.limitKeys.access.length, 0);
  assert.equal(f.dbReads(), 0);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.call(TAROT_API_PATHS.status, credentials, { 'CF-Connecting-IP': '2001:db8::1' })).response.status, 200);
  f.env.TAROT_ACCESS_IP_RATE_LIMITER = { limit: async () => { throw new Error('Unavailable limiter'); } };
  const reads = f.dbReads();
  assert.equal((await f.call(TAROT_API_PATHS.status)).response.status, 503);
  assert.equal(f.dbReads(), reads);
});

test('Tarot fails closed on unavailable admission, signer mismatch and invalid contract or chain state', async t => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.env.ETHEREUM_TAROT_SEPOLIA_ENABLED = 'false'; },
    (f: ReturnType<typeof fixture>) => { f.env.ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET = ''; },
    (f: ReturnType<typeof fixture>) => { f.state.signer = OTHER; },
    (f: ReturnType<typeof fixture>) => { f.state.chainId = 1; },
    (f: ReturnType<typeof fixture>) => { f.state.maximum = 777; },
    (f: ReturnType<typeof fixture>) => { f.state.initial = 778; },
    (f: ReturnType<typeof fixture>) => { f.state.mintingPaused = 1; },
    (f: ReturnType<typeof fixture>) => { f.state.mintingPaused = 2; },
    (f: ReturnType<typeof fixture>) => { f.state.offset = 778; },
    (f: ReturnType<typeof fixture>) => { f.state.lifetime = 601; },
    (f: ReturnType<typeof fixture>) => { f.state.claimed = 2; },
    (f: ReturnType<typeof fixture>) => { f.state.timestamp -= 601; },
    (f: ReturnType<typeof fixture>) => { f.state.afterCall = () => { f.state.canonicalHash = HASH; }; },
  ]) {
    const f = fixture(t);
    change(f);
    const response = await f.call(TAROT_API_PATHS.prepare, { ...credentials, wallet: WALLET });
    assert.equal(response.response.status, 503);
  }
});

test('Tarot confirms only the matching card and receipt after one canonical confirmation, including while paused', async t => {
  const f = fixture(t);
  const unavailable = (await f.confirm()).body;
  assert.equal(unavailable.status, 'pending');
  assert.equal(unavailable.blockNumber, null);
  assert.equal(unavailable.blockHash, null);
  await f.mined();
  f.state.blockNumber = 98;
  f.env.ETHEREUM_TAROT_SEPOLIA_ENABLED = 'false';
  f.env.ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET = '';
  let response = await f.confirm();
  assert.equal(response.response.status, 200);
  assert.equal(response.body.status, 'confirmed');
  assert.equal(response.body.confirmations, 1);
  assert.equal(response.body.finalized, false);
  assert.equal(response.body.blockNumber, 98);
  assert.equal(response.body.blockHash, f.blockHash(98));
  assert.equal(response.body.receiptTokenId, tarotReceiptTokenId(1));
  assert.equal(response.response.headers.get('Cache-Control'), 'no-store');
  f.state.blockNumber = 97;
  const pending = (await f.confirm()).body;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.blockNumber, 98);
  assert.equal(pending.blockHash, f.blockHash(98));
  f.state.blockNumber = 100;
  f.state.canonicalHash = HASH;
  response = await f.confirm();
  assert.equal(response.body.status, 'pending');
  assert.equal(response.body.confirmations, 0);
  assert.equal(response.body.blockNumber, null);
  assert.equal(response.body.blockHash, null);
});

test('Tarot treats inconsistent transaction data and a reorg during confirmation as unavailable', async t => {
  const f = fixture(t);
  await f.mined();
  f.state.transaction!.blockHash = HASH;
  const mismatch = await f.confirm();
  assert.equal(mismatch.response.status, 503);
  assert.deepEqual(mismatch.body.error, { code: 'unavailable', message: 'Tarot Cards are temporarily unavailable.' });
  f.state.transaction!.blockHash = f.blockHash(98);
  let reads = 0;
  f.state.beforeRpc = payload => {
    if (payload.method === 'eth_getBlockByNumber' && payload.params[0] === '0x62' && ++reads === 2) f.state.canonicalHash = HASH;
  };
  const reorg = await f.confirm();
  assert.equal(reads, 2);
  assert.equal(reorg.response.status, 503);
  assert.deepEqual(reorg.body.error, { code: 'unavailable', message: 'Ethereum changed while reading your items. Try again.' });
});

for (const testnet of [false, true]) test(`Tarot ${testnet ? 'Sepolia' : 'mainnet'} confirmation reports canonical finality separately from inclusion`, async t => {
  const f = fixture(t, testnet);
  await f.mined();
  f.state.blockNumber = 98;
  f.state.claimed = 1;
  f.state.claimBlock = 98;
  let response = await f.confirm(true);
  assert.equal(response.body.status, 'confirmed');
  assert.equal(response.body.confirmations, 1);
  assert.equal(response.body.finalized, false);
  assert.deepEqual(response.body.finalizedState, { blockNumber: 97, blockHash: f.blockHash(97), timestamp: NOW / 1000, claimed: false });
  f.state.finalizedNumber = 98;
  response = await f.confirm(true);
  assert.equal(response.body.status, 'confirmed');
  assert.equal(response.body.finalized, true);
  assert.deepEqual(response.body.finalizedState, { blockNumber: 98, blockHash: f.blockHash(98), timestamp: NOW / 1000, claimed: true });
});

test('Tarot reads finality only for explicitly requested confirmation and status observations', async t => {
  const f = fixture(t);
  f.state.finalizedNumber = 100;
  const expected = { blockNumber: 100, blockHash: f.blockHash(100), timestamp: NOW / 1000, claimed: false };
  const regular = await f.call(TAROT_API_PATHS.status);
  assert.equal(regular.body.finalizedState, undefined);
  assert.ok(!f.calls.some(call => call.method === 'eth_getBlockByNumber' && call.params[0] === 'finalized'));
  const fast = await f.confirm();
  assert.equal(fast.body.status, 'pending');
  assert.equal(fast.body.finalizedState, undefined);
  assert.ok(!f.calls.some(call => call.method === 'eth_getBlockByNumber' && call.params[0] === 'finalized'));
  assert.equal(f.calls.filter(call => call.method === 'eth_getTransactionReceipt').length, 1);
  const missing = await f.confirm(true);
  assert.equal(missing.body.status, 'pending');
  assert.equal(missing.body.finalized, false);
  assert.deepEqual(missing.body.finalizedState, expected);
  const watching = await f.call(TAROT_API_PATHS.status, { ...f.credentials, includeFinalized: true });
  assert.equal(watching.response.status, 200);
  assert.deepEqual(watching.body.finalizedState, expected);
  assert.equal((await f.call(TAROT_API_PATHS.status, { ...f.credentials, includeFinalized: 'true' })).response.status, 400);
  assert.equal((await f.call(TAROT_API_PATHS.status, { ...f.credentials, background: 'true' })).response.status, 400);
  assert.equal((await f.call(TAROT_API_PATHS.confirm, { ...f.credentials, wallet: WALLET,
    transactionHash: HASH, includeFinalized: 'true' })).response.status, 400);
});

test('a hanging finality observation does not gate the default one-confirmation response', { timeout: 5_000 }, async t => {
  const f = fixture(t);
  await f.mined();
  f.state.blockNumber = 98;
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  f.state.finalityWait = gate.promise;
  f.state.finalityStarted = () => started.resolve();
  const observation = f.confirm(true);
  await started.promise;
  const response = await f.confirm();
  assert.equal(response.response.status, 200);
  assert.equal(response.body.status, 'confirmed');
  assert.equal(response.body.confirmations, 1);
  assert.equal(response.body.finalized, false);
  assert.equal(response.body.finalizedState, undefined);
  gate.resolve();
  assert.equal((await observation).response.status, 200);
});

test('unavailable or invalid finality never withholds an included Tarot claim', async t => {
  const f = fixture(t);
  await f.mined();
  f.state.blockNumber = 98;
  for (const finalizedBlock of [null, {}, { number: '0x62', hash: f.blockHash(98) },
    { number: '0x62', hash: HASH, timestamp: ethereumHexQuantity(NOW / 1000) },
    { number: '0x62', hash: f.blockHash(98), timestamp: ethereumHexQuantity(NOW / 1000 + 1) }]) {
    f.state.finalizedBlock = finalizedBlock;
    const response = await f.confirm(true);
    assert.equal(response.response.status, 200);
    assert.equal(response.body.status, 'confirmed');
    assert.equal(response.body.confirmations, 1);
    assert.equal(response.body.finalized, false);
    assert.equal(response.body.finalizedState, undefined);
  }
  f.state.beforeRpc = payload => {
    if (payload.method === 'eth_getBlockByNumber' && payload.params[0] === 'finalized') throw new Error('Finality unavailable');
  };
  const response = await f.confirm(true);
  assert.equal(response.body.status, 'confirmed');
  assert.equal(response.body.finalized, false);
  const status = await f.call(TAROT_API_PATHS.status, { ...f.credentials, includeFinalized: true });
  assert.equal(status.response.status, 200);
  assert.equal(status.body.finalizedState, undefined);
});

test('finalized Tarot claim state is rejected if its block changes during the state read', async t => {
  const f = fixture(t);
  f.state.afterCall = () => { f.state.canonicalHash = HASH; };
  const response = await f.confirm(true);
  assert.equal(response.body.status, 'pending');
  assert.equal(response.body.finalized, false);
  assert.equal(response.body.finalizedState, undefined);
});

test('a finalized unclaimed snapshot cannot retire a successful Tarot receipt it covers', async t => {
  const f = fixture(t);
  await f.mined();
  f.state.finalizedNumber = 98;
  const response = await f.confirm(true);
  assert.equal(response.body.status, 'confirmed');
  assert.equal(response.body.finalized, false);
  assert.equal(response.body.finalizedState, undefined);
});

test('Tarot confirmation rechecks inclusion after fetching finality', async t => {
  const f = fixture(t);
  await f.mined();
  f.state.finalizedNumber = 98;
  f.state.beforeRpc = payload => {
    if (payload.method === 'eth_getBlockByNumber' && payload.params[0] === 'finalized') f.state.receipt = null;
  };
  const response = await f.confirm(true);
  assert.equal(response.body.status, 'pending');
  assert.equal(response.body.blockNumber, null);
  assert.equal(response.body.finalized, false);
  assert.deepEqual(response.body.finalizedState, { blockNumber: 98, blockHash: f.blockHash(98), timestamp: NOW / 1000, claimed: false });
});

test('DMX minting pause disables initial claims while preserving status and confirmation recovery', async t => {
  const f = fixture(t);
  await f.mined();
  f.state.mintingPaused = 1;
  f.state.claimed = 1;
  const response = await f.call(TAROT_API_PATHS.status);
  assert.equal(response.response.status, 200);
  assert.equal(response.body.claimed, true);
  assert.equal((response.body.config as TarotStatus['config']).enabled, false);
  f.state.claimed = 0;
  assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...credentials, wallet: WALLET })).response.status, 503);
  assert.equal((await f.confirm()).body.status, 'confirmed');
});

test('Tarot rejects forged, unrelated and partial mint confirmations', async t => {
  const mutations: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.state.receipt!.logs = []; },
    f => { (f.state.receipt!.logs as unknown[]).pop(); },
    f => { (f.state.receipt!.logs as unknown[]).push((f.state.receipt!.logs as unknown[])[0]); },
    f => { (f.state.receipt!.logs as Record<string, unknown>[])[0].removed = true; },
    f => { (f.state.receipt!.logs as Record<string, unknown>[])[0].blockHash = HASH; },
    f => { f.state.transaction!.input = encodeTarotClaim(2, NOW / 1000 + 600, `0x${'11'.repeat(65)}`); },
    f => { f.state.transaction!.chainId = '0x1'; },
    f => { f.state.transaction!.value = '0x1'; },
    f => { (f.state.receipt!.logs as { topics: string[] }[])[1].topics[2] = encodeAbi(['address'], [OTHER]); },
  ];
  for (const mutate of mutations) {
    const f = fixture(t);
    await f.mined();
    mutate(f);
    assert.ok((await f.confirm()).response.status >= 400);
  }
});

test('Tarot recognizes failed claims without consuming credentials and supports successful contract-wallet claims', async t => {
  const f = fixture(t);
  await f.mined();
  f.state.receipt!.status = '0x0';
  f.state.receipt!.logs = [];
  const failed = (await f.confirm()).body;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.blockNumber, 98);
  assert.equal(failed.blockHash, f.blockHash(98));
  await f.prepared();
  await f.mined();
  f.state.receipt!.from = OTHER;
  f.state.receipt!.to = WALLET;
  f.state.transaction!.from = OTHER;
  f.state.transaction!.to = WALLET;
  f.state.transaction!.input = '0x1234';
  assert.equal((await f.confirm()).body.status, 'confirmed');
  f.state.receipt!.status = '0x0';
  assert.equal((await f.confirm()).response.status, 400);
});

test('Tarot confirms direct and relayed claimTo transactions and identifies failed direct claims', async t => {
  for (const testnet of [false, true]) {
    const f = fixture(t, testnet);
    const quote = await f.mined();
    const input = encodeTarotClaimTo(WALLET, 1, quote.deadline, quote.signature);
    f.state.transaction!.input = `0x${input.slice(2).toUpperCase()}`;
    const direct = await f.confirm();
    assert.equal(direct.response.status, 200);
    assert.equal(direct.body.status, 'confirmed');
    f.state.receipt!.from = OTHER;
    f.state.transaction!.from = OTHER;
    assert.equal((await f.confirm()).body.status, 'confirmed');
    f.state.receipt!.status = '0x0';
    f.state.receipt!.logs = [];
    assert.equal((await f.confirm()).response.status, 400);
    f.state.receipt!.from = WALLET;
    f.state.transaction!.from = WALLET;
    const failed = await f.confirm();
    assert.equal(failed.response.status, 200);
    assert.equal(failed.body.status, 'failed');
    assert.equal(failed.body.confirmations, 3);
  }
});

test('Tarot rejects mismatched, malformed and paid direct claimTo transactions', async t => {
  const f = fixture(t, false);
  const quote = await f.mined();
  const input = encodeTarotClaimTo(WALLET, 1, quote.deadline, quote.signature);
  const malformed = [
    encodeTarotClaimTo(OTHER, 1, quote.deadline, quote.signature),
    encodeTarotClaimTo(WALLET, 2, quote.deadline, quote.signature),
    encodeTarotClaimTo(WALLET, 1, quote.deadline, `0x${'11'.repeat(64)}`),
    encodeCall('claimTo(address,uint256,uint256,bytes)', ['address', 'uint256', 'uint256', 'bytes'],
      [WALLET, 1, BigInt(Number.MAX_SAFE_INTEGER) + 1n, quote.signature]),
    `0xdeadbeef${input.slice(10)}`, `0X${input.slice(2)}`, input.slice(0, -2), `${input}00`,
    `${input.slice(0, 10)}01${input.slice(12)}`,
  ];
  for (const receiptStatus of ['0x1', '0x0']) {
    f.state.receipt!.status = receiptStatus;
    if (receiptStatus === '0x0') f.state.receipt!.logs = [];
    for (const data of malformed) {
      f.state.transaction!.input = data;
      const result = await f.confirm();
      assert.equal(result.response.status, 400);
      assert.equal((result.body.error as { code: string }).code, 'invalid-argument');
    }
    f.state.transaction!.input = input;
    f.state.transaction!.value = '0x1';
    assert.equal((await f.confirm()).response.status, 400);
    f.state.transaction!.value = '0x0';
  }
  f.state.receipt!.status = '0x1';
  assert.equal((await f.confirm()).response.status, 400);
});

test('Tarot credentials are constrained, deployment scoped and contain no plaintext fields', t => {
  const f = fixture(t);
  assert.deepEqual(f.db.prepare('PRAGMA table_info(tarot_claim_codes)').all().map(row => row.name),
    ['chain_id', 'contract_address', 'token_id', 'code_hash', 'created_at_ms', 'revoked_at_ms']);
  for (const [chain, contract, token, hash, created, revoked] of [
    [1, CONTRACT, 2, 'a'.repeat(64), NOW, null], [TAROT_CHAIN_ID, CONTRACT, 778, 'a'.repeat(64), NOW, null],
    [TAROT_CHAIN_ID, CONTRACT, 2, CODE, NOW, null], [TAROT_CHAIN_ID, CONTRACT, 2, 'a'.repeat(64), NOW, NOW - 1],
  ]) assert.throws(() => f.db.prepare('INSERT INTO tarot_claim_codes VALUES (?, ?, ?, ?, ?, ?)')
    .run(chain!, contract!, token!, hash!, created!, revoked ?? null));
  assert.equal(tarotRoutes.length, 4);
  assert.equal(tarotRoutes.find(route => route.path === TAROT_API_PATHS.prepare)?.commerceMutation, true);
  assert.equal(tarotRoutes.find(route => route.path === TAROT_API_PATHS.claim)?.commerceMutation, true);
  assert.ok(tarotRoutes.every(route => route.profileOriginGate && route.staff === 'skip'));
});

function sponsoredFixture(f: ReturnType<typeof fixture>) {
  const submitted: TarotClaimInput[] = [];
  const reads: Array<TarotClaimScope & { requestId?: string }> = [];
  const attempts = new Map<string, TarotBackendClaim>();
  const rejections = new Map<string, TarotClaimFailure>();
  let latest: TarotBackendClaim | null = null;
  f.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED = 'true';
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'true';
  f.env.TAROT_CLAIM_RELAYER = { getByName(name) {
    assert.equal(name, `tarot-claims:${tarotChainId(f.credentials.testnet)}`);
    return {
      async releaseDirectAuthorization() { return true; },
      async status(scope) { reads.push(scope); return scope.requestId ? attempts.get(scope.requestId) ?? null : latest; },
      async claim(input) {
        const rejection = rejections.get(input.requestId);
        if (rejection) return { rejection };
        submitted.push(input);
        latest = { requestId: input.requestId, recipient: input.recipient, state: 'pending', transactionHash: HASH };
        attempts.set(input.requestId, latest);
        return latest;
      },
      async reject(input) {
        const prior = attempts.get(input.requestId);
        if (prior) return prior;
        const rejection = rejections.get(input.requestId);
        if (rejection) return { rejection };
        if (latest && latest.state !== 'failed') return latest;
        rejections.set(input.requestId, input.failure);
        return { rejection: input.failure };
      },
    };
  } };
  const request = { ...f.credentials, recipient: WALLET, requestId: '55555555-5555-4555-8555-555555555555' };
  return { submitted, reads, attempts, request, setLatest(value: TarotBackendClaim | null) { latest = value; } };
}

test('Tarot status and claim fail closed when the relayer returns an incomplete pending claim', async t => {
  const f = fixture(t);
  const backend = sponsoredFixture(f);
  backend.setLatest({ requestId: backend.request.requestId, state: 'pending', recipient: WALLET, transactionHash: null });
  const errors = t.mock.method(console, 'error', () => {});
  for (const path of [TAROT_API_PATHS.status, TAROT_API_PATHS.claim]) {
    const result = await f.call(path, path === TAROT_API_PATHS.claim ? backend.request : f.credentials);
    assert.equal(result.response.status, 503);
    assert.deepEqual(result.body, { ok: false, error: { code: 'unavailable', message: 'Ethereum service is temporarily unavailable.' } });
  }
  assert.equal(errors.mock.callCount(), 2);
  assert.equal(backend.submitted.length, 0);
});

test('the sale signing fence denies new direct and sponsored reserved claims while ordinary status and unaffected claims work', async t => {
  const f = fixture(t, true, DMX_CLAIM_FENCE.collection);
  const sponsored = sponsoredFixture(f);
  const get = f.env.TAROT_CLAIM_RELAYER!.getByName;
  let attestations = 0;
  const ready = {...DMX_CLAIM_FENCE, sponsorshipEnabled: true, relayerAddress: OTHER, signedReservedPending: 1, chainRecoveryRequired: 0,
    latestNonce: '0', pendingNonce: '1', pendingOccupancySha256: 'a'.repeat(64), journalNextNonce: '1', nonceStatus: 'ready' as const};
  f.env.TAROT_CLAIM_RELAYER = {getByName: name => ({...get(name), async saleFenceReadiness(scope) {
    assert.equal(scope.tokenId, 1); attestations++; return ready;
  }})};
  const status = await f.call(TAROT_API_PATHS.status, {...f.credentials, tokenId: 777});
  assert.equal(status.response.status, 200);
  assert.ok(!Object.hasOwn(status.body, 'saleFence'));
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 409);
  assert.equal((await f.call(TAROT_API_PATHS.claim, {...sponsored.request, tokenId: 777})).response.status, 409);
  assert.equal(sponsored.submitted.length, 0);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, wallet: WALLET})).response.status, 200);
  assert.equal((await f.call(TAROT_API_PATHS.status, {...f.credentials, code: BAD_CODE, includeSaleFence: true})).response.status, 401);
  assert.equal((await f.call(TAROT_API_PATHS.status, {...f.credentials, tokenId: 777, includeSaleFence: true})).response.status, 409);
  assert.equal(attestations, 0);
  const observed = await f.call(TAROT_API_PATHS.status, {...f.credentials, includeSaleFence: true});
  assert.equal(observed.response.status, 200); assert.deepEqual(observed.body.saleFence, ready); assert.equal(attestations, 1);
  f.env.TAROT_CLAIM_RELAYER = {getByName: get};
  assert.equal((await f.call(TAROT_API_PATHS.status, {...f.credentials, includeSaleFence: true})).response.status, 503);
  const mainnet = fixture(t, false, DMX_CLAIM_FENCE.collection);
  assert.equal((await mainnet.call(TAROT_API_PATHS.prepare, {...mainnet.credentials, tokenId: 777, wallet: WALLET})).response.status, 200);
});

test('a paid allocation reactivates the original code for both direct and sponsored claims only', async t => {
  const f = fixture(t, true, DMX_CLAIM_FENCE.collection);
  const backend = sponsoredFixture(f);
  f.db.prepare('UPDATE tarot_claim_codes SET created_at_ms=1,revoked_at_ms=? WHERE token_id=777')
    .run(DMX_SEPOLIA_SALE_REVOKED_AT_MS);
  const original = f.db.prepare('SELECT code_hash,created_at_ms FROM tarot_claim_codes WHERE token_id=777').get();
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 401);
  await activateDmxPaidAllocation(f.env.OPS_DB, {chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection,
    controllerAddress: OTHER, orderId: HASH, stripeSessionId: 'cs_test_original_links', quantity: 1, cardIds: [777],
    transactionHash: BLOCK_HASH, blockNumber: 90, blockHash: f.blockHash(90), finalized: true}, NOW);
  assert.deepEqual(f.db.prepare('SELECT code_hash,created_at_ms FROM tarot_claim_codes WHERE token_id=777').get(), original);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 200);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET, code: BAD_CODE})).response.status, 401);
  assert.equal((await f.call(TAROT_API_PATHS.claim, {...backend.request, tokenId: 777})).response.status, 200);
  assert.equal(backend.submitted[0]?.tokenId, 777);
  f.db.prepare('UPDATE tarot_claim_codes SET revoked_at_ms=? WHERE token_id=777').run(NOW);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 401);
});

for (const testnet of [true, false]) test(`sponsored Tarot ${testnet ? 'Sepolia' : 'mainnet'} claims are authenticated and recover through status`, async t => {
  const f = fixture(t, testnet);
  const backend = sponsoredFixture(f);
  const result = await f.call(TAROT_API_PATHS.claim, backend.request);
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.backendClaim, { requestId: backend.request.requestId, recipient: WALLET, state: 'pending', transactionHash: HASH });
  assert.equal(backend.submitted.length, 1);
  assert.deepEqual(backend.submitted[0], { chainId: tarotChainId(testnet), contractAddress: CONTRACT, tokenId: 1,
    recipient: WALLET, requestId: backend.request.requestId,
    codeHash: createHash('sha256').update(tarotCodeHashInput({ chainId: tarotChainId(testnet), contractAddress: CONTRACT, tokenId: 1, code: CODE })).digest('hex') });
  assert.ok(!JSON.stringify(backend.submitted).includes(CODE));
  const refreshed = await f.call(TAROT_API_PATHS.status);
  assert.deepEqual(refreshed.body.backendClaim, result.body.backendClaim);
  assert.equal(refreshed.body.claimed, false);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...f.credentials, wallet: WALLET })).response.status, 409);
  f.state.claimed = 1;
  f.state.claimBlock = f.state.blockNumber;
  backend.setLatest({ ...(result.body.backendClaim as TarotBackendClaim), finalized: false });
  const included = await f.call(TAROT_API_PATHS.status);
  assert.equal(included.body.claimed, true);
  assert.equal(included.body.observedBlock, f.state.blockNumber);
  assert.equal((included.body.backendClaim as TarotBackendClaim).state, 'pending');
  assert.equal((included.body.backendClaim as TarotBackendClaim).finalized, false);
  assert.ok(!f.calls.some(call => call.method === 'eth_getBlockByNumber' && call.params[0] === 'finalized'));
});

test('sponsored retries reuse the original attempt before resolving a changed recipient', async t => {
  const f = fixture(t);
  const backend = sponsoredFixture(f);
  const first = await f.call(TAROT_API_PATHS.claim, backend.request);
  for (const requestId of [backend.request.requestId, '66666666-6666-4666-8666-666666666666']) {
    const replay = await f.call(TAROT_API_PATHS.claim, { ...backend.request, requestId, recipient: 'changed.eth' });
    assert.deepEqual(replay.body, first.body);
  }
  assert.equal(backend.submitted.length, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.limitKeys.prepare.length, 1);
  backend.setLatest(null);
  backend.attempts.set(backend.request.requestId, { requestId: backend.request.requestId,
    recipient: WALLET, state: 'failed', transactionHash: null, error: 'Insufficient funding.' });
  const replay = await f.call(TAROT_API_PATHS.claim, backend.request);
  assert.equal((replay.body.backendClaim as TarotBackendClaim).state, 'failed');
  assert.equal(backend.submitted.length, 1);
});

test('invalid sponsored credentials cannot read stored recipients or start resolution', async t => {
  const f = fixture(t);
  const backend = sponsoredFixture(f);
  for (const path of [TAROT_API_PATHS.claim, TAROT_API_PATHS.status]) {
    const request = path === TAROT_API_PATHS.claim ? backend.request : f.credentials;
    assert.equal((await f.call(path, { ...request, code: BAD_CODE })).response.status, 401);
  }
  f.db.prepare('UPDATE tarot_claim_codes SET revoked_at_ms = created_at_ms').run();
  assert.equal((await f.call(TAROT_API_PATHS.claim, backend.request)).response.status, 401);
  assert.equal(backend.reads.length, 0);
  assert.equal(backend.submitted.length, 0);
  assert.equal(f.calls.length, 0);
});

test('recipient validation and disabled sponsorship cannot dispatch claims', async t => {
  const f = fixture(t);
  const backend = sponsoredFixture(f);
  for (const [index, recipient] of ['0x1234', `0x${'0'.repeat(40)}`, 'invalid'].entries()) {
    const result = await f.call(TAROT_API_PATHS.claim, { ...backend.request, recipient,
      requestId: `66666666-6666-4666-8666-${String(index).padStart(12, '0')}` });
    assert.equal(result.response.status, 400);
    assert.deepEqual((result.body.error as { details: unknown }).details, { field: 'recipient', claimAccepted: false });
  }
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'false';
  assert.equal((await f.call(TAROT_API_PATHS.claim, backend.request)).response.status, 503);
  assert.equal(backend.submitted.length, 0);
  const stored: TarotBackendClaim = { requestId: backend.request.requestId, recipient: WALLET, state: 'pending', transactionHash: HASH };
  backend.setLatest(stored);
  assert.deepEqual((await f.call(TAROT_API_PATHS.status)).body.backendClaim, stored);
  assert.deepEqual((await f.call(TAROT_API_PATHS.claim, backend.request)).body.backendClaim, stored);
});

function durableAdmissionFixture(f: ReturnType<typeof fixture>) {
  const sql: TarotClaimSql = { exec<T extends Record<string, string | number | null>>(query: string, ...bindings: Array<string | number | null>) {
    const statement = f.db.prepare(query);
    const rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => rows as T[] };
  } };
  const atomic = <T>(action: () => T): T => {
    f.db.exec('BEGIN IMMEDIATE');
    try { const result = action(); f.db.exec('COMMIT'); return result; }
    catch (error) { f.db.exec('ROLLBACK'); throw error; }
  };
  const store = new TarotClaimRelayerStore(sql, atomic);
  const present = (value: TarotClaimAttempt): TarotBackendClaim => ({
    requestId: value.requestId, recipient: value.recipient, state: value.state, transactionHash: value.signed?.transactionHash ?? null,
    finalized: value.finalized, revision: value.revision,
  });
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'true';
  if (!f.credentials.testnet) f.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED = 'true';
  f.env.TAROT_CLAIM_RELAYER = { getByName() { return {
    async status(scope) {
      const value = store.status(scope);
      if (!value) return null;
      const claim = present(value);
      return scope.requestId === value.requestId && scope.indexedWallet === value.recipient ? store.indexedMintStatus(value.id, claim) : claim;
    },
    async readPasskeyClaim(scope) { return store.readPasskeyClaim(scope, present); },
    async setPasskeyRecoveryMessage(scope, message) { store.setPasskeyRecoveryMessage(scope, message); },
    async releaseDirectAuthorization(scope, deadline) { return store.releaseDirectAuthorization(scope, deadline); },
    async reservePasskey(input, finalizedTimestamp) {
      try {
        const value = store.admit({...input, passkey:true}, NOW, 'reserve', finalizedTimestamp);
        return value && ('directAuthorizationDeadline' in value ? value : present(value));
      }
      catch (error) { if (error instanceof TarotClaimRejected) return {rejection:error.rejection}; throw error; }
    },
    async claim(input) {
      try { return present(store.admit(input, NOW)); }
      catch (error) { if (error instanceof TarotClaimRejected) return { rejection: error.rejection }; throw error; }
    },
    async reject(input) { const value = store.reject(input, NOW); return 'rejection' in value ? value : present(value); },
  }; } };
  const request = { ...f.credentials, recipient: 'example.eth', requestId: '55555555-5555-4555-8555-555555555555' };
  const call = async (providerFetch: typeof fetch, body = request) => {
    const response = await handleTarotRequest(new Request(`https://api.mons.shop${TAROT_API_PATHS.claim}`, {
      method: 'POST', headers: { Origin: 'https://mons.shop', 'CF-Connecting-IP': '192.0.2.1',
        'Content-Type': 'application/json', 'X-Mons-CSRF': '1' }, body: JSON.stringify(body),
    }), f.env, TAROT_API_PATHS.claim, { nowMs: () => NOW, fetch: providerFetch });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const resolve: typeof fetch = async (_url, init) => {
    const rpc = JSON.parse(String(init?.body)) as RpcRequest;
    return Response.json({ id: rpc.id, jsonrpc: '2.0', result: rpc.method === 'eth_chainId' ? '0x1'
      : encodeAbi(['bytes', 'address'], [encodeAbi(['bytes'], [WALLET]), WALLET]) });
  };
  return { store, request, call, resolve };
}

test('a concurrent accepted claim wins over a later ENS preflight failure for the same request', async t => {
  const f = fixture(t);
  const backend = durableAdmissionFixture(f);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = backend.call(async () => {
    started.resolve(); await release.promise; throw new Error('Temporary ENS transport failure.');
  });
  await started.promise;
  const accepted = await backend.call(backend.resolve);
  assert.equal(accepted.status, 200);
  assert.equal((accepted.body.backendClaim as TarotBackendClaim).state, 'submitting');
  release.resolve();
  assert.deepEqual(await first, accepted);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM claim_rejections').get()?.count, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM claim_attempts').get()?.count, 1);
});

test('a concurrent durable rejection prevents late ENS admission and replays without reserving a nonce', async t => {
  const f = fixture(t);
  const backend = durableAdmissionFixture(f);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delayed = backend.call(async (url, init) => {
    started.resolve(); await release.promise; return backend.resolve(url, init);
  });
  await started.promise;
  const rejected = await backend.call(async () => { throw new Error('Temporary ENS transport failure.'); });
  assert.equal(rejected.status, 503);
  assert.deepEqual((rejected.body.error as { details: unknown }).details, { claimAccepted: false });
  release.resolve();
  assert.deepEqual(await delayed, rejected);
  assert.deepEqual(await backend.call(backend.resolve, { ...backend.request, recipient: WALLET }), rejected);
  assert.deepEqual(await backend.call(backend.resolve, { ...backend.request, recipient: 'invalid' }), rejected);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM claim_rejections').get()?.count, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM claim_attempts').get()?.count, 0);
  assert.equal(backend.store.account(), null);
  assert.equal(backend.store.outstandingFeeWei(), '0');
  assert.equal((await backend.call(backend.resolve, { ...backend.request, recipient: WALLET,
    requestId: '66666666-6666-4666-8666-666666666666' })).status, 200);
});

test('definitive claim rejection requires the durable relayer to be available', async t => {
  const f = fixture(t);
  const backend = durableAdmissionFixture(f);
  delete f.env.TAROT_CLAIM_RELAYER;
  const missing = await backend.call(backend.resolve);
  assert.equal(missing.status, 503);
  assert.equal((missing.body.error as { details?: unknown }).details, undefined);
  f.env.TAROT_CLAIM_RELAYER = { getByName() { return {
    async status() { return null; }, async claim() { throw new Error('Unavailable'); },
    async reject() { throw new Error('Unavailable'); },
  }; } };
  const unavailable = await backend.call(backend.resolve, { ...backend.request, recipient: 'invalid' });
  assert.equal(unavailable.status, 503);
  assert.equal((unavailable.body.error as { details?: unknown }).details, undefined);
});

test('authenticated request-specific status returns the historical attempt instead of a newer retry', async t => {
  const f = fixture(t);
  const backend = sponsoredFixture(f);
  const historical: TarotBackendClaim = { requestId: backend.request.requestId, recipient: WALLET,
    state: 'failed', transactionHash: HASH };
  const current: TarotBackendClaim = { requestId: '66666666-6666-4666-8666-666666666666', recipient: OTHER,
    state: 'pending', transactionHash: `0x${'cc'.repeat(32)}` };
  backend.attempts.set(historical.requestId, historical);
  backend.setLatest(current);
  assert.deepEqual((await f.call(TAROT_API_PATHS.status, { ...f.credentials, requestId: historical.requestId })).body.backendClaim, historical);
  assert.deepEqual((await f.call(TAROT_API_PATHS.status)).body.backendClaim, current);
  assert.equal((await f.call(TAROT_API_PATHS.status, { ...f.credentials, requestId: '77777777-7777-4777-8777-777777777777' })).body.backendClaim, null);
  assert.equal((await f.call(TAROT_API_PATHS.status, { ...f.credentials, requestId: 'not-a-uuid' })).response.status, 400);
  const readsBefore = backend.reads.length;
  assert.equal((await f.call(TAROT_API_PATHS.status, { ...f.credentials, requestId: historical.requestId, code: BAD_CODE })).response.status, 401);
  assert.equal(backend.reads.length, readsBefore);
});

test('a signed failure blocks alternate claim paths until finality', async t => {
  const f = fixture(t);
  const backend = sponsoredFixture(f);
  for (const finalized of [undefined, false]) {
    const stored: TarotBackendClaim = { requestId: backend.request.requestId, recipient: WALLET,
      state: 'failed', transactionHash: HASH, ...(finalized === undefined ? {} : { finalized }) };
    backend.setLatest(stored);
    assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...f.credentials, wallet: WALLET })).response.status, 409);
    const response = await f.call(TAROT_API_PATHS.claim, { ...backend.request,
      requestId: '66666666-6666-4666-8666-666666666666', recipient: 'invalid' });
    assert.deepEqual(response.body.backendClaim, stored);
  }
  assert.equal(backend.submitted.length, 0);
  assert.equal(f.calls.length, 0);
});

test('a finalized paid failure rejects new sponsorship but allows a wallet-funded retry', async t => {
  const f = fixture(t);
  const backend = durableAdmissionFixture(f);
  await backend.call(backend.resolve);
  const scope: TarotClaimScope = { chainId: TAROT_CHAIN_ID, contractAddress: CONTRACT, tokenId: 1 };
  const attempt = backend.store.status(scope)!;
  backend.store.pinAccount(TAROT_CHAIN_ID, OTHER);
  backend.store.persistSigned(attempt.id, { rawTransaction: '0x0201', transactionHash: HASH, nonce: '0',
    authorizationDeadline: Math.floor(NOW / 1000) + 600, maximumFeeWei: '1000', relayerAddress: OTHER }, NOW);
  backend.store.observe(attempt.id, { status: 'failed', blockNumber: 98, blockHash: BLOCK_HASH, finalized: true }, NOW);
  const next = { ...backend.request, requestId: '66666666-6666-4666-8666-666666666666', recipient: WALLET };
  const rejected = await backend.call(backend.resolve, next);
  assert.equal(rejected.status, 409);
  assert.deepEqual((rejected.body.error as { details: unknown }).details, { kind: 'sponsorship-limit', claimAccepted: false });
  assert.deepEqual(await backend.call(backend.resolve, { ...next, recipient: OTHER }), rejected);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM claim_attempts').get()?.count, 1);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, { ...f.credentials, wallet: WALLET })).response.status, 200);
});


test('mainnet sale credentials require paid activation while existing eligible NFC claims stay available', async t => {
  const f = fixture(t, false, DMX_MAINNET_CLAIM_FENCE.collection);
  const backend = sponsoredFixture(f);
  f.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED = 'true';
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, wallet: WALLET})).response.status, 200);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 409);
  assert.equal((await f.call(TAROT_API_PATHS.claim, {...backend.request, tokenId: 777})).response.status, 409);
  assert.equal(backend.submitted.length, 0);
  f.db.prepare('UPDATE dmx_mainnet_bound_claim_codes SET created_at_ms=1,revoked_at_ms=? WHERE token_id=777')
    .run(mainnetSaleRevokedAtMs(777));
  const original = f.db.prepare('SELECT batch_id,code_hash,created_at_ms FROM dmx_mainnet_bound_claim_codes WHERE token_id=777').get();
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 401);
  await activateDmxPaidAllocation(f.env.OPS_DB, {chainId: 1, collectionAddress: DMX_MAINNET_CLAIM_FENCE.collection,
    controllerAddress: OTHER, orderId: HASH, stripeSessionId: 'cs_live_original_links', quantity: 1, cardIds: [777],
    transactionHash: BLOCK_HASH, blockNumber: 90, blockHash: f.blockHash(90), finalized: true}, NOW);
  assert.deepEqual(f.db.prepare('SELECT batch_id,code_hash,created_at_ms FROM dmx_mainnet_bound_claim_codes WHERE token_id=777').get(), original);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 200);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET, code: BAD_CODE})).response.status, 401);
  assert.equal((await f.call(TAROT_API_PATHS.claim, {...backend.request, tokenId: 777,
    requestId: '66666666-6666-4666-8666-666666666666'})).response.status, 200);
  assert.equal(backend.submitted[0]?.tokenId, 777);
  f.db.prepare('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=? WHERE token_id=777').run(NOW);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, tokenId: 777, wallet: WALLET})).response.status, 401);
  backend.setLatest(null);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, wallet: WALLET})).response.status, 200);
});

test('queued mint keeps its original request through NFT throttling and an ambiguous dispatch', async t => {
  const f = fixture(t);
  durableAdmissionFixture(f);
  const env = Object.assign(f.env, { PASSKEY_SAFE_SPONSOR: { getByName: () => ({
    ensureWallet: async () => ({ address: WALLET, status: 'ready' }),
  }) } }) as unknown as Env;
  const context = { env, nowMs: NOW, config: tarotConfig(env, true), signal: new AbortController().signal, fetch: f.providerFetch };
  const holder = { address: WALLET, x: KEY, y: KEY } as PasskeyIdentity;
  const claim = (requestId: string) => claimToWallet(context, holder, { ...credentials, requestId });
  const id = crypto.randomUUID();
  const limiter = env.TAROT_PREPARE_RATE_LIMITER;
  env.TAROT_PREPARE_RATE_LIMITER = { limit: async () => ({ success: false }) };
  await assert.rejects(claim(id), /queued/);
  assert.equal(f.db.prepare('SELECT request_id FROM passkey_nfc_claims').get()?.request_id, id);
  assert.equal(f.db.prepare('SELECT request_id FROM claim_rejections').get(), undefined);
  env.TAROT_PREPARE_RATE_LIMITER = limiter;
  const relayer = f.env.TAROT_CLAIM_RELAYER!;
  const journal = relayer.getByName('tarot-claims:11155111');
  f.env.TAROT_CLAIM_RELAYER = { getByName: () => ({ ...journal, async claim() { throw new Error('Connection interrupted'); } }) };
  await assert.rejects(claim(crypto.randomUUID()), /queued/);
  f.env.TAROT_CLAIM_RELAYER = relayer;
  const accepted = await claim(crypto.randomUUID());
  assert.equal(accepted.backendClaim.requestId, id);
  assert.equal(f.db.prepare('SELECT request_id FROM passkey_nfc_claims').get()?.request_id, id);
  assert.equal(f.db.prepare('SELECT 1 FROM passkey_mint_reservations').get(), undefined);
});

test('passkey minting is advertised only when the Sepolia claim sponsor is available', async t => {
  for (const testnet of [true, false]) {
    const f = fixture(t, testnet);
    f.env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED = 'true';
    sponsoredFixture(f);
    assert.equal((await f.call(TAROT_API_PATHS.status)).body.passkeyEnabled, testnet ? true : undefined);
    f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'false';
    assert.equal((await f.call(TAROT_API_PATHS.status)).body.passkeyEnabled, undefined);
    f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'true';
    delete f.env.TAROT_CLAIM_RELAYER;
    assert.equal((await f.call(TAROT_API_PATHS.status)).body.passkeyEnabled, undefined);
  }
});

test('retryable Safe sponsor failures keep a durable mint queued', async t => {
  const f = fixture(t);
  durableAdmissionFixture(f);
  let ensure = async (): Promise<object> => { throw new EthereumApiError('resource-exhausted', 'Wallet sponsorship is temporarily unavailable.'); };
  const env = Object.assign(f.env, { PASSKEY_SAFE_SPONSOR: { getByName: () => ({ensureWallet: () => ensure()}) } }) as unknown as Env;
  const context = { env, nowMs: NOW, config: tarotConfig(env, true), signal: new AbortController().signal, fetch: f.providerFetch };
  const claim = () => claimToWallet(context, { address: WALLET, x: KEY, y: KEY } as PasskeyIdentity,
    { ...credentials, requestId: crypto.randomUUID() });
  const failure = (code: string, details: unknown) => (error: unknown) => {
    assert.ok(error instanceof EthereumApiError);
    assert.equal(error.code, code);
    assert.deepEqual(error.details, details);
    return true;
  };
  await assert.rejects(claim(), failure('unavailable', {walletDeploying:true, mintQueued:true, retryAfterMs:2500}));
  for (const message of ['Wallet sponsorship is not configured.', 'The wallet sponsor is waiting for its pending transactions.']) {
    ensure = async () => { throw new EthereumApiError('unavailable', message); };
    await assert.rejects(claim(), failure('unavailable', {walletDeploying:true, mintQueued:true, retryAfterMs:2500}));
  }
  ensure = async () => { throw new Error('Connection interrupted'); };
  await assert.rejects(claim(), failure('unavailable', {walletDeploying:true, mintQueued:true, retryAfterMs:2500}));
  ensure = async () => ({address: WALLET, status: 'pending'});
  await assert.rejects(claim(), failure('unavailable', {walletDeploying: true, mintQueued: true, retryAfterMs: 2500}));
  ensure = async () => ({address: WALLET, status: 'recovery-required', error: 'The sponsor is reconciling a pending transaction.'});
  await assert.rejects(claim(), failure('unavailable', {walletDeploying: true, mintQueued: true, walletRecoveryRequired: true, retryAfterMs: 30_000}));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM passkey_nfc_claims WHERE pending_code_hash IS NOT NULL').get()?.n, 1);
  env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'false';
  await assert.rejects(claim(), failure('unavailable', {walletDeploying: true, mintQueued: true, retryAfterMs: 2500}));
});

test('a pre-mint refusal cannot declare an earlier in-flight claim request rejected', async t => {
  const f = fixture(t);
  durableAdmissionFixture(f);
  const upstream = f.env.TAROT_CLAIM_RELAYER!.getByName('tarot-claims:11155111');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.env.TAROT_CLAIM_RELAYER = {getByName: () => ({...upstream, async claim(input) {
    entered.resolve(); await release.promise; return upstream.claim(input);
  }})};
  const env = Object.assign(f.env, { PASSKEY_SAFE_SPONSOR: {getByName: () => ({ensureWallet: async () => ({address:WALLET,status:'ready'})})} }) as unknown as Env;
  const context = {env, config:tarotConfig(env,true), nowMs:NOW, signal:new AbortController().signal, fetch:f.providerFetch};
  const holder = {address:WALLET,x:KEY,y:KEY} as PasskeyIdentity;
  const request = {...credentials,requestId:crypto.randomUUID()};
  const earlier = claimToWallet(context,holder,request);
  await entered.promise;
  env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'false';
  try {
    for (const code of [CODE, BAD_CODE]) {
      await assert.rejects(claimToWallet(context,holder,{...request,code}), (error: unknown) => {
        assert.ok(error instanceof EthereumApiError);
        assert.equal(error.code,code === CODE ? 'unavailable' : 'unauthenticated');
        assert.deepEqual(error.details, code === CODE ? {walletDeploying:true,mintQueued:true,retryAfterMs:2500} : {claimAccepted:false,requestNotDispatched:true});
        return true;
      });
    }
  } finally { release.resolve(); }
  assert.equal((await earlier).backendClaim.requestId,request.requestId);
  assert.equal((await claimToWallet(context,holder,request)).backendClaim.requestId,request.requestId);
});

function registerMintWallet(f: ReturnType<typeof fixture>, address = WALLET) {
  const chainId=tarotChainId(f.credentials.testnet);
  const network=passkeyNetwork(chainId);
  const userId = 'holder-' + address, credentialId = 'cred-' + address;
  f.db.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run(userId, NOW);
  f.db.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,?,?,?,?)').run(credentialId, userId, 'cose', KEY, KEY, 0, NOW);
  f.db.prepare('INSERT INTO passkey_wallets VALUES (?,?,?,?,?)').run(userId, network, address, passkeyProfile(chainId), credentialId);
  return {address, x: KEY, y: KEY, user_id:userId, credential_id: credentialId,network} as PasskeyIdentity;
}

test('the shared signer revalidates current mainnet mint eligibility before sponsoring an unsigned Safe deployment', async t => {
  const f=fixture(t,false);
  const wallet={x:KEY,y:KEY};
  const plan=passkeySafeDeployment(wallet,WALLET as `0x${string}`,1);
  registerMintWallet(f,plan.address.toLowerCase());
  const requestId=crypto.randomUUID();
  const codeHash=createHash('sha256').update(tarotCodeHashInput({chainId:1,contractAddress:CONTRACT,tokenId:1,code:CODE})).digest('hex');
  f.db.prepare(`INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,pending_code_hash,retry_at_ms)
    VALUES ('eip155:1',?,?,1,?,?,?)`).run(CONTRACT,plan.address.toLowerCase(),requestId,codeHash,NOW);
  const input:PasskeySponsorTransactionInput={operationId:'deploy:eligibility',wallet,signer:plan.signer,
    intent:{kind:'deploy',claimScope:CONTRACT+':1',codeHash,requestId,profile:passkeyProfile(1),contracts:passkeyContracts(1),
      initializer:plan.initializer,saltNonce:plan.saltNonce},call:{to:plan.to,data:plan.data},
    gas:'900000',maxFeePerGas:'1000000000',maxPriorityFeePerGas:'100000000',deadlineMs:NOW+300_000};
  const provider:typeof fetch=async(url,init)=>{
    const response=await f.providerFetch(url,init);
    const value=await response.json() as {result?:unknown}|Array<{result?:unknown}>;
    const fees=(entry:{result?:unknown})=>entry.result&&typeof entry.result==='object'&&'number' in entry.result
      ? {...entry,result:{...entry.result,baseFeePerGas:'0x0'}} : entry;
    return Response.json(Array.isArray(value)?value.map(fees):fees(value));
  };
  const chain=createPasskeySponsorAuthorityChain(f.env as Env,provider);
  await chain.authorize(input);
  f.state.mintingPaused=1;await assert.rejects(chain.authorize(input),/temporarily unavailable/);
  f.state.mintingPaused=0;f.state.signer=OTHER;await assert.rejects(chain.authorize(input),/temporarily unavailable/);
  f.state.signer=String(SIGNER);f.state.claimed=1;await assert.rejects(chain.authorize(input),/already been claimed/);
  assert.equal(f.calls.some(call=>call.method==='eth_sendRawTransaction'),false);
});

test('the rollout hands off historical failures in bounded pages without signing or changing a newer claim', async t => {
  const f = fixture(t, true, CONTRACT, createOpsTestDatabase(33));
  const {store} = durableAdmissionFixture(f);
  const add = f.db.prepare(`INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,finalized)
    VALUES ('eip155:11155111',?,?,?,?,?)`);
  const ids = Array.from({length:11},()=>crypto.randomUUID());
  ids.slice(0,8).forEach((id,i)=>add.run(CONTRACT,WALLET,i+1,id,0));
  const legacy = store.admit({chainId:11155111,contractAddress:CONTRACT,tokenId:1,requestId:ids[0],recipient:WALLET,codeHash:'ab'.repeat(32)},NOW);
  store.settle(legacy.id,'failed','Earlier sponsor failure',NOW);
  f.db.exec(readFileSync('cloud/workers/api/ops-migrations/0034_passkey_operation_indexes.sql','utf8'));
  add.run(CONTRACT,WALLET,9,ids[8],0);
  f.db.exec(readFileSync('cloud/workers/api/ops-migrations/0035_track_legacy_mint_writes.sql','utf8'));
  add.run(CONTRACT,WALLET,10,ids[9],0);
  add.run(CONTRACT,WALLET,11,ids[10],1);
  const newerId=crypto.randomUUID();
  const upstream=f.env.TAROT_CLAIM_RELAYER!.getByName('tarot-claims:11155111');
  let upgraded=false;
  f.env.TAROT_CLAIM_RELAYER={getByName:()=>({...upstream,async status(scope) {
    assert.equal(scope.indexedWallet,WALLET);
    if (scope.requestId===ids[2]) {
      f.db.prepare('UPDATE passkey_nfc_claims SET request_id=?,pending_code_hash=?,retry_at_ms=? WHERE request_id=?')
        .run(newerId,'ef'.repeat(32),NOW+300_000,ids[2]);
    }
    const saved=await upstream.status(scope);
    if (!saved || !upgraded) return saved;
    store.watchIndexedMint(store.status(scope)!.id,NOW);
    return {...saved,indexedMintObserved:true};
  }})};
  const env=Object.assign(f.env,{ETHEREUM_SEPOLIA_PASSKEYS_ENABLED:'false'}) as Env;
  const lookup=()=>readClaimOperation(env,WALLET,{expectedCollection:CONTRACT,tokenId:1,operationId:ids[0]});
  const holderState=async()=>{
    const operation=await lookup();
    assert.equal(operation.state,'admitted');
    return operation.backendClaim.state;
  };
  const run=(nowMs:number)=>reconcilePasskeyMints(env,new AbortController().signal,{nowMs,fetch:async()=>assert.fail('Unexpected provider call')});
  assert.equal(await holderState(),'recovery-required');
  assert.equal(store.hasMintCheck(legacy.id),false);
  assert.equal((await run(NOW)).attempted,8);
  assert.equal((await run(NOW)).attempted,2);
  assert.equal((await run(NOW)).attempted,0);
  const retry=(id:string)=>f.db.prepare('SELECT retry_at_ms FROM passkey_nfc_claims WHERE request_id=?').get(id)?.retry_at_ms;
  const nextCheck = NOW + TAROT_AUTHORIZATION_TTL_SECONDS * 1000;
  assert.equal(retry(ids[0]),nextCheck);
  assert.equal(retry(ids[1]),nextCheck);
  assert.equal(retry(ids[10]),null);
  assert.equal(retry(newerId),NOW+300_000);
  upgraded=true;
  const late = store.admit({chainId:11155111,contractAddress:CONTRACT,tokenId:2,requestId:ids[1],recipient:WALLET,codeHash:'ab'.repeat(32)},NOW+1000);
  store.settle(late.id,'failed','Late sponsor failure',NOW+2000);
  assert.equal((await run(nextCheck-1)).attempted,0);
  assert.equal((await run(nextCheck)).completed,8);
  assert.equal((await run(nextCheck)).completed,1);
  assert.equal(store.hasMintCheck(late.id),true);
  assert.equal(retry(ids[1]),null);
  assert.equal(retry(ids[0]),null);
  assert.equal(store.hasMintCheck(legacy.id),true);
  assert.equal(await holderState(),'recovery-required');
  store.applyMintObservation(legacy,{kind:'holder',mint:{transactionHash:HASH,blockHash:BLOCK_HASH,blockNumber:12}},NOW);
  assert.equal(store.holderMint(legacy.id),HASH);
  assert.equal(store.mintExecution(legacy.id),null);
  assert.equal(await holderState(),'failed');
  assert.equal((await run(nextCheck+60_000)).attempted,0);
  const replacementId = crypto.randomUUID();
  f.db.prepare('UPDATE passkey_nfc_claims SET request_id=? WHERE request_id=?').run(replacementId, ids[1]);
  assert.equal(retry(replacementId), 0);
  assert.equal((await run(nextCheck+60_000)).deferred,1);
  assert.equal((await run(nextCheck+60_000+TAROT_AUTHORIZATION_TTL_SECONDS*1000)).completed,1);
});

test('retirement settles old mint reservations even with sponsorship off and preserves admitted claim indices', async t => {
  const f = fixture(t);
  const {store} = durableAdmissionFixture(f);
  registerMintWallet(f);
  const codeHash = 'ab'.repeat(32);
  const queue = f.db.prepare(`INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,pending_code_hash,retry_at_ms)
    VALUES ('eip155:11155111',?,?,?,?,?,0)`);
  const reserved = crypto.randomUUID(), admitted = crypto.randomUUID();
  for (const [tokenId, requestId] of [[1,reserved],[777,admitted]] as const) {
    const input = {chainId:11155111 as const, contractAddress:CONTRACT, tokenId, requestId, codeHash, recipient:WALLET, passkey:true as const};
    queue.run(CONTRACT, WALLET, tokenId, requestId, codeHash);
    store.admit(input, NOW, 'reserve');
    if (requestId === admitted) store.admit(input, NOW);
  }
  queue.run(OTHER, WALLET, 1, crypto.randomUUID(), codeHash);
  f.db.prepare('INSERT INTO dmx_retired_sepolia_deployments VALUES (11155111,?,?,?)').run(CONTRACT, OTHER, NOW);
  const env = Object.assign(f.env, {ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS:OTHER, ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED:'false'}) as Env;
  const run = () => reconcilePasskeyMints(env, new AbortController().signal, {nowMs:NOW, fetch:async () => assert.fail('Unexpected chain request')});
  assert.equal((await run()).completed, 2);
  assert.match(String(f.db.prepare('SELECT failure FROM claim_rejections WHERE request_id=?').get(reserved)?.failure), /retired/);
  assert.equal(f.db.prepare('SELECT * FROM passkey_nfc_claims WHERE request_id=?').get(reserved), undefined);
  assert.equal(f.db.prepare('SELECT pending_code_hash FROM passkey_nfc_claims WHERE request_id=?').get(admitted)?.pending_code_hash, null);
  assert.equal(f.db.prepare('SELECT pending_code_hash FROM passkey_nfc_claims WHERE collection=?').get(OTHER)?.pending_code_hash, codeHash);
  assert.equal((await run()).attempted, 0);
});

test('external NFT claims reject registered Safe destinations after ENS resolution and preserve earlier admissions', async t => {
  const f = fixture(t);
  const backend = durableAdmissionFixture(f);
  const earlier = await backend.call(backend.resolve, {...backend.request, recipient: WALLET});
  assert.equal(earlier.status, 200);
  registerMintWallet(f);
  assert.deepEqual(await backend.call(backend.resolve), earlier);
  for (const recipient of [WALLET, 'holder.eth']) {
    const rejected = await backend.call(backend.resolve, {...backend.request, tokenId:777, recipient, requestId:crypto.randomUUID()});
    assert.equal(rejected.status, 400);
    assert.deepEqual((rejected.body.error as {details:unknown}).details, {field:'recipient', claimAccepted:false});
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM claim_attempts').get()?.n, 1);
});

test('a paid failed NFC claim refuses registration and mint intake before spending on Safe deployment', async t => {
  const f = fixture(t);
  const backend = sponsoredFixture(f);
  backend.setLatest({requestId:crypto.randomUUID(), recipient:OTHER, state:'failed', transactionHash:HASH, finalized:true});
  const env = Object.assign(f.env, {PASSKEY_SAFE_SPONSOR:{getByName:() => assert.fail('unexpected Safe sponsorship')}}) as unknown as Env;
  const context = {env, nowMs:NOW, config:tarotConfig(env,true), fetch:f.providerFetch, signal:new AbortController().signal};
  const failure = (error: unknown) => error instanceof EthereumApiError && error.code === 'failed-precondition' &&
    (error.details as {kind:string}).kind === 'sponsorship-limit';
  await assert.rejects(newAccountClaim(context, f.credentials), failure);
  await assert.rejects(claimToWallet(context, registerMintWallet(f), {...f.credentials, requestId:crypto.randomUUID()}), failure);
  assert.equal(f.db.prepare('SELECT count(*) n FROM passkey_nfc_claims').get()?.n, 0);
});

test('an authorized mint survives a closed NFC tab, scopes the reservation, and finishes once the Safe is ready', async t => {
  const f = fixture(t);
  const backend = durableAdmissionFixture(f);
  const holder = registerMintWallet(f);
  let status = 'pending';
  let deployments = 0;
  const env = Object.assign(f.env, {ETHEREUM_SEPOLIA_PASSKEYS_ENABLED:'true', PASSKEY_SAFE_SPONSOR: {getByName:() => ({
    ensureWallet: async () => { deployments++; return {address:WALLET, status}; },
  })}}) as unknown as Env;
  const context = {env, nowMs:NOW, config:tarotConfig(env,true), fetch:f.providerFetch, signal:new AbortController().signal};
  const request = {...f.credentials, requestId:crypto.randomUUID()};
  await assert.rejects(claimToWallet(context, holder, request), /Waiting for Sepolia/);
  const retry = () => reconcilePasskeyMints(env, context.signal, {nowMs: NOW + 61_000, fetch:f.providerFetch});
  const otherRequest = {...backend.request, recipient:OTHER};
  assert.equal((await backend.call(backend.resolve, otherRequest)).status, 409);
  assert.equal((await f.call(TAROT_API_PATHS.prepare, {...f.credentials, wallet:OTHER})).response.status, 409);
  await assert.rejects(claimToWallet(context, {...holder,address:OTHER}, {...request,requestId:crypto.randomUUID()}), /already queued/);
  assert.equal(deployments, 1);
  env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS = OTHER;
  assert.equal((await retry()).attempted, 0);
  env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS = CONTRACT;
  status = 'ready';
  const results = await Promise.all([retry(), retry()]);
  assert.equal(results.reduce((sum, result) => sum + result.completed, 0), 1);
  const attempt = f.db.prepare('SELECT request_id, recipient FROM claim_attempts').get();
  assert.equal(attempt?.request_id, request.requestId);
  assert.equal(attempt?.recipient, WALLET);
  const index = f.db.prepare('SELECT request_id, pending_code_hash, retry_at_ms FROM passkey_nfc_claims').get();
  assert.equal(index?.request_id, request.requestId);
  assert.equal(index?.pending_code_hash, null);
  assert.equal(index?.retry_at_ms, null);
  assert.equal((await retry()).attempted, 0);
});

test('credential revocation cancels a queued mint without deploying or minting', async t => {
  const f = fixture(t);
  durableAdmissionFixture(f);
  const holder = registerMintWallet(f);
  const env = Object.assign(f.env, {ETHEREUM_SEPOLIA_PASSKEYS_ENABLED:'true', PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    ensureWallet:async () => ({address:WALLET, status:'pending'}),
  })}}) as unknown as Env;
  const context = {env, nowMs:NOW, config:tarotConfig(env,true), fetch:f.providerFetch, signal:new AbortController().signal};
  await assert.rejects(claimToWallet(context, holder, {...f.credentials,requestId:crypto.randomUUID()}), /Waiting for Sepolia/);
  f.db.prepare('UPDATE tarot_claim_codes SET revoked_at_ms=? WHERE token_id=1').run(NOW);
  await reconcilePasskeyMints(env, context.signal, {nowMs:NOW+61_000, fetch:f.providerFetch});
  assert.equal(f.db.prepare('SELECT count(*) n FROM passkey_nfc_claims').get()?.n, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM claim_attempts').get()?.n, 0);
});

test('a late sponsor refusal from cron cannot remove the mint another request already admitted', async t => {
  const f = fixture(t);
  durableAdmissionFixture(f);
  const holder = registerMintWallet(f);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const env = Object.assign(f.env, {ETHEREUM_SEPOLIA_PASSKEYS_ENABLED:'true', PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    async ensureWallet() {
      calls++;
      if (calls === 1) return {address:WALLET, status:'pending'};
      if (calls === 2) {
        entered.resolve(); await release.promise;
        throw new EthereumApiError('resource-exhausted', 'Wallet sponsorship is temporarily unavailable.');
      }
      return {address:WALLET, status:'ready'};
    },
  })}}) as unknown as Env;
  const context = {env, nowMs:NOW, config:tarotConfig(env,true), fetch:f.providerFetch, signal:new AbortController().signal};
  const request = {...f.credentials,requestId:crypto.randomUUID()};
  await assert.rejects(claimToWallet(context, holder, request), /Waiting for Sepolia/);
  const scheduled = reconcilePasskeyMints(env, context.signal, {nowMs:NOW+61_000, fetch:f.providerFetch});
  await entered.promise;
  try {
    assert.equal((await claimToWallet(context, holder, {...request,requestId:crypto.randomUUID()})).backendClaim.requestId, request.requestId);
  } finally { release.resolve(); }
  await scheduled;
  const index = f.db.prepare('SELECT request_id,pending_code_hash FROM passkey_nfc_claims').get();
  assert.equal(index?.request_id, request.requestId);
  assert.equal(index?.pending_code_hash, null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM claim_attempts').get()?.n, 1);
});

test('a durable exact rejection is replayed without sponsoring a Safe or leaving a mint reservation', async t => {
  const f = fixture(t);
  durableAdmissionFixture(f);
  const id = crypto.randomUUID();
  const hash = f.db.prepare('SELECT code_hash FROM tarot_claim_codes WHERE token_id=1').get()!.code_hash as string;
  const relayer = f.env.TAROT_CLAIM_RELAYER!.getByName('tarot-claims:11155111');
  await relayer.reject({chainId:11155111,contractAddress:CONTRACT,tokenId:1, requestId:id, codeHash:hash,
    failure:{code:'failed-precondition',message:'Earlier refusal'}});
  const env = Object.assign(f.env, {PASSKEY_SAFE_SPONSOR:{getByName:() => assert.fail('already-rejected request spent on a Safe')}}) as unknown as Env;
  const context = {env, nowMs:NOW, config:tarotConfig(env,true), fetch:f.providerFetch, signal:new AbortController().signal};
  await assert.rejects(claimToWallet(context, registerMintWallet(f), {...f.credentials,requestId:id}), /Earlier refusal/);
  assert.equal(f.db.prepare('SELECT 1 FROM passkey_mint_reservations').get(), undefined);
  assert.equal(f.db.prepare('SELECT 1 FROM passkey_nfc_claims').get(), undefined);
});

for (const winner of ['ordinary','passkey']) test(`the relayer serializes two eligible claim requests when ${winner} wins admission`, async t => {
  const f = fixture(t);
  const backend = durableAdmissionFixture(f);
  const downstream = f.env.TAROT_CLAIM_RELAYER!.getByName('tarot-claims:11155111');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const reserving = Promise.withResolvers<void>(), reserve = Promise.withResolvers<void>();
  f.env.TAROT_CLAIM_RELAYER = {getByName:() => ({...downstream,
    async claim(input) { entered.resolve(); await release.promise; return downstream.claim(input); },
    async reservePasskey(input) { reserving.resolve(); await reserve.promise; return downstream.reservePasskey!(input); },
  })};
  let deployments = 0;
  const env = Object.assign(f.env, {PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    async ensureWallet() { deployments++; return {address:WALLET, status:'pending'}; },
  })}}) as unknown as Env;
  const context = {env, nowMs:NOW, config:tarotConfig(env,true), fetch:f.providerFetch, signal:new AbortController().signal};
  const ordinary = backend.call(backend.resolve, {...backend.request, recipient:OTHER});
  await entered.promise;
  const holder = registerMintWallet(f);
  const request = {...f.credentials,requestId:crypto.randomUUID()};
  const passkey = claimToWallet(context,holder,request);
  await reserving.promise;
  if (winner === 'ordinary') {
    release.resolve();
    assert.equal((await ordinary).status, 200);
    reserve.resolve();
    await assert.rejects(passkey, /already has a recipient/);
    assert.equal(deployments, 0);
    assert.equal(f.db.prepare('SELECT 1 FROM passkey_mint_reservations').get(), undefined);
    assert.equal(f.db.prepare('SELECT 1 FROM passkey_nfc_claims').get(), undefined);
    assert.equal(f.db.prepare('SELECT request_id FROM claim_rejections').get()?.request_id, request.requestId);
    const active = backend.store.status({chainId:11155111,contractAddress:CONTRACT,tokenId:request.tokenId})!;
    backend.store.settle(active.id,'failed','Unsigned winner failed',NOW);
    await assert.rejects(claimToWallet(context,holder,request), /already has a recipient/);
    assert.equal(deployments,0);
    await assert.rejects(claimToWallet(context,holder,{...request,requestId:crypto.randomUUID()}), /Waiting for Sepolia/);
    assert.equal(deployments,1);
  } else {
    reserve.resolve();
    await assert.rejects(passkey, /Waiting for Sepolia/);
    release.resolve();
    assert.equal((await ordinary).status, 409);
    assert.equal(deployments, 1);
    assert.equal(f.db.prepare('SELECT 1 FROM claim_attempts').get(), undefined);
  }
});

for (const testnet of [true,false]) for (const ready of [false,true]) test(`a direct ${testnet?'Sepolia':'mainnet'} signature cannot escape after passkey ${ready ? 'admission' : 'reservation'} completes`, async t => {
  const f = fixture(t,testnet);
  f.env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='true';
  durableAdmissionFixture(f);
  const downstream = f.env.TAROT_CLAIM_RELAYER!.getByName('tarot-claims:11155111');
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.env.TAROT_CLAIM_RELAYER = {getByName:() => ({...downstream, async releaseDirectAuthorization(scope, deadline) {
    entered.resolve(); await release.promise; return downstream.releaseDirectAuthorization!(scope, deadline);
  }})};
  const env = Object.assign(f.env,{PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    ensureWallet:async () => ({address:WALLET,status:ready ? 'ready' : 'pending'}),
  })}}) as unknown as Env;
  const direct = f.call(TAROT_API_PATHS.prepare,{...f.credentials,wallet:OTHER});
  await entered.promise;
  const context = {env,nowMs:NOW,config:tarotConfig(env,testnet),fetch:f.providerFetch,signal:new AbortController().signal};
  try {
    const passkey = claimToWallet(context,registerMintWallet(f),{...f.credentials,requestId:crypto.randomUUID()});
    if (ready) assert.equal((await passkey).backendClaim.state,'submitting');
    else await assert.rejects(passkey,/Waiting for (Sepolia|Ethereum)/);
  } finally { release.resolve(); }
  const result = await direct;
  assert.equal(result.response.status,409);
  assert.equal(result.body.signature,undefined);
});

for (const testnet of [true,false]) test(`a released direct ${testnet?'Sepolia':'mainnet'} grant holds a passkey outbox until finalized chain time reaches its actual deadline`, async t => {
  const f = fixture(t,testnet);
  f.env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='true';
  durableAdmissionFixture(f);
  const grant = await f.call(TAROT_API_PATHS.prepare,{...f.credentials,wallet:OTHER});
  assert.equal(grant.response.status,200);
  const deadline = Number(grant.body.deadline);
  let deployments = 0;
  const env = Object.assign(f.env,{PASSKEY_SAFE_SPONSOR:{getByName:() => ({
    ensureWallet: async () => { deployments++; return {address:WALLET,status:'ready'}; },
  })}}) as unknown as Env;
  const context = {env,nowMs:NOW,config:tarotConfig(env,testnet),fetch:f.providerFetch,signal:new AbortController().signal};
  const holder = registerMintWallet(f);
  const request = {...f.credentials,requestId:crypto.randomUUID()};
  f.state.timestamp = deadline-1;
  await assert.rejects(claimToWallet(context,holder,request),/earlier wallet authorization/);
  assert.equal(deployments,0);
  assert.equal(f.db.prepare('SELECT request_id FROM passkey_nfc_claims').get()?.request_id,request.requestId);
  f.state.timestamp = deadline;
  const result = await claimToWallet(context,holder,request);
  assert.equal(result.backendClaim.requestId,request.requestId);
  assert.equal(deployments,1);
});

function mintOperationFixture(t: TestContext, outcome: 'admit' | 'reject') {
  t.mock.timers.enable({apis: ['Date'], now: NOW});
  const f = fixture(t);
  durableAdmissionFixture(f);
  const sender = f.env.TAROT_CLAIM_RELAYER!.getByName('tarot-claims:11155111');
  const mint = t.mock.fn(sender.claim);
  const reserve = t.mock.fn(sender.reservePasskey!);
  f.env.TAROT_CLAIM_RELAYER = {getByName: () => ({...sender, claim: mint, reservePasskey: reserve})};

  const sponsorEntered = Promise.withResolvers<void>();
  const sponsorRelease = Promise.withResolvers<void>();
  const ensureWallet = t.mock.fn(async () => {
    sponsorEntered.resolve();
    await sponsorRelease.promise;
    if (outcome === 'reject') throw new EthereumApiError('failed-precondition', 'This NFC claim already sponsored a wallet.');
    return {address: WALLET, status: 'ready'};
  });
  const env = Object.assign(f.env, {
    ETHEREUM_SEPOLIA_PASSKEYS_ENABLED: 'true', PASSKEY_SAFE_SPONSOR: {getByName: () => ({ensureWallet})},
  }) as unknown as Env;
  const deferred: Promise<unknown>[] = [];
  const cookies = new Map<string, string>();
  for (const address of [WALLET, OTHER]) {
    const holder = registerMintWallet(f, address);
    const secret = createHash('sha256').update(address).digest('base64url');
    f.db.prepare('INSERT INTO passkey_sessions (secret_hash,credential_id,expires_at_ms) VALUES (?,?,?)')
      .run(createHash('sha256').update(secret).digest('hex'), holder.credential_id, NOW + 3_600_000);
    cookies.set(address, '__Host-mons_passkey=' + secret);
  }
  const post = async (action: 'claim/submit' | 'claim/status', body: object, address = WALLET) => {
    const request = new Request('https://api.mons.shop/passkeys/' + action, {method: 'POST',
      headers: {Origin:'https://mons.shop', 'X-Mons-CSRF':'1', 'Content-Type':'application/json',
        'CF-Connecting-IP':'192.0.2.1', Cookie:cookies.get(address)!}, body:JSON.stringify(body)});
    const response = await handlePasskeyRequest({env, request, dependencies:{providerFetch:f.providerFetch},
      metrics:{upstreamCalls:0,providerDurationMs:0}, defer:(work:Promise<unknown>) => { deferred.push(work); },
    } as Parameters<typeof handlePasskeyRequest>[0], action);
    return {status: response.status, body: await response.json() as Record<string, unknown>};
  };
  const activity = () => ({sponsor:ensureWallet.mock.callCount(), mint:mint.mock.callCount(), reserve:reserve.mock.callCount(),
    rpc:f.calls.length, jobs:deferred.length, changes:f.db.prepare('SELECT total_changes() AS n').get()!.n});
  const finish = async () => { sponsorRelease.resolve(); await Promise.all(deferred); };
  return {f, env, post, activity, entered: sponsorEntered.promise, finish};
}

test('a mismatched passkey admission never returns a successful claim or a safe-to-retry refusal', async t => {
  const { f, post, activity } = mintOperationFixture(t, 'admit');
  const operationId = crypto.randomUUID();
  const scope = { tokenId: 1, expectedCollection: CONTRACT, expectedWallet: WALLET };
  const sender = f.env.TAROT_CLAIM_RELAYER!.getByName('tarot-claims:11155111');
  f.env.TAROT_CLAIM_RELAYER = { getByName: () => ({ ...sender, async readPasskeyClaim() {
    return { state: 'admitted', backendClaim: { requestId: operationId, recipient: OTHER, state: 'pending', transactionHash: HASH } };
  } }) };
  const before = activity();
  const unavailable = { status: 503, body: { ok: false, error: { code: 'unavailable', message: 'Ethereum service is temporarily unavailable.' } } };
  assert.deepEqual(await post('claim/status', { ...scope, operationId }), unavailable);
  assert.deepEqual(await post('claim/submit', { ...scope, ...f.credentials, requestId: operationId }), unavailable);
  assert.deepEqual(activity(), before);
});

test('scoped claim status reads a durable queued or admitted operation without submitting work', async t => {
  const {f, env, post, activity, entered, finish} = mintOperationFixture(t, 'admit');
  const operationId = crypto.randomUUID();
  const operation = {chainId:11155111, operationId, tokenId:1, receiptTokenId:tarotReceiptTokenId(1), collection:CONTRACT, wallet:WALLET};
  const request = {...f.credentials, expectedWallet:WALLET, expectedCollection:CONTRACT, requestId:operationId};
  const scope = {tokenId:1, expectedWallet:WALLET, expectedCollection:CONTRACT, operationId};
  const queued = {...operation, state:'queued'};
  try {
    assert.deepEqual(await post('claim/submit', request), {status:202, body:queued});
    await entered;
    const before = activity();
    assert.equal(before.sponsor, 1);
    assert.equal(before.jobs, 1);
    assert.equal(before.mint, 0);
    assert.deepEqual(await post('claim/submit', request), {status:202, body:queued});

    const alternateId = crypto.randomUUID();
    const conflict = await post('claim/submit', {...request, requestId:alternateId});
    assert.equal(conflict.status, 409);
    assert.deepEqual((conflict.body.error as {details:unknown}).details,
      {claimAccepted:false, requestNotDispatched:true, kind:'passkey-claim-operation-exists', operationId});
    const missing = await post('claim/status', {...scope, operationId:alternateId});
    assert.equal(missing.status, 404);
    assert.deepEqual((missing.body.error as {details:unknown}).details, {kind:'passkey-claim-not-found'});
    assert.deepEqual(await post('claim/status', {...scope, expectedWallet:OTHER}, OTHER), missing);
    assert.deepEqual(await post('claim/status', {...scope, tokenId:777}), missing);
    assert.deepEqual(await post('claim/status', {...scope, expectedCollection:OTHER}), missing);
    const switched = await post('claim/status', scope, OTHER);
    assert.equal(switched.status, 409);
    assert.deepEqual((switched.body.error as {details:unknown}).details, {kind:'passkey-wallet-changed'});
    const occupied = await post('claim/submit', {...request, expectedWallet:OTHER}, OTHER);
    assert.equal(occupied.status, 400);
    assert.equal(JSON.stringify(occupied.body).includes(WALLET), false);

    env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED = 'false';
    env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS = OTHER;
    assert.deepEqual(await post('claim/status', scope), {status:200, body:queued});
    assert.deepEqual(activity(), before);
  } finally {
    env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED = 'true';
    env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS = CONTRACT;
    await finish();
  }
  const admitted = await post('claim/status', scope);
  assert.equal(admitted.status, 200);
  assert.deepEqual(admitted.body, {...operation, state:'admitted', backendClaim:{
    requestId:operationId, recipient:WALLET, state:'submitting', transactionHash:null, finalized:false,
    revision:f.db.prepare('SELECT revision FROM claim_attempts WHERE request_id=?').get(operationId)!.revision,
  }});
  const after = activity();
  assert.equal(after.mint, 1);
  assert.equal(after.jobs, 1);
  assert.equal(after.sponsor, 1);
  assert.deepEqual(await post('claim/submit', request), admitted);
  assert.deepEqual(await post('claim/status', scope), admitted);
  assert.deepEqual(activity(), after);
});

test('a legacy refusal without a wallet ends a replay without revealing its history', async t => {
  const {f, post, activity} = mintOperationFixture(t, 'reject');
  const id = crypto.randomUUID();
  f.db.prepare(`INSERT INTO claim_rejections(request_id,chain_id,contract_address,token_id,code_hash,failure,created_at_ms)
    VALUES(?,11155111,?,1,?,?,?)`).run(id, CONTRACT, 'ab'.repeat(32), JSON.stringify({code:'failed-precondition',message:'Private refusal'}), NOW);
  const before = activity();
  for (const wallet of [WALLET, OTHER]) {
    const pinned = {expectedWallet:wallet, expectedCollection:CONTRACT};
    assert.equal((await post('claim/status', {...pinned, operationId:id, tokenId:1}, wallet)).status, 404);
    const replay = await post('claim/submit', {...f.credentials, ...pinned, requestId:id}, wallet);
    assert.equal(replay.status, 400);
    assert.deepEqual((replay.body.error as {details:unknown}).details,
      {claimAccepted:false, requestNotDispatched:true, kind:'passkey-claim-id-unavailable'});
    assert.ok(!JSON.stringify(replay.body).includes('Private refusal'));
  }
  assert.deepEqual(activity(), before);
});

test('a terminal passkey operation rejection stays scoped and replayable after its D1 reservation is cleared', async t => {
  const {f, post, activity, finish} = mintOperationFixture(t, 'reject');
  const operationId = crypto.randomUUID();
  const request = {...f.credentials, expectedWallet:WALLET, expectedCollection:CONTRACT, requestId:operationId};
  try {
    assert.equal((await post('claim/submit', request)).status, 202);
  } finally { await finish(); }
  const scope = {expectedWallet:WALLET, expectedCollection:CONTRACT, tokenId:1, operationId};
  const refusal = {status:200, body:{chainId:11155111, operationId, tokenId:1, receiptTokenId:tarotReceiptTokenId(1), wallet:WALLET, collection:CONTRACT,
    state:'rejected', error:{code:'failed-precondition', message:'This NFC claim already sponsored a wallet.'}}};
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM passkey_nfc_claims').get()!.n, 0);
  const settled = activity();
  assert.deepEqual(await post('claim/status', scope), refusal);
  assert.deepEqual(await post('claim/submit', request), refusal);
  assert.equal((await post('claim/status', {...scope, expectedWallet:OTHER}, OTHER)).status, 404);
  assert.deepEqual(activity(), settled);
  assert.equal(settled.sponsor, 1);
  assert.equal(settled.mint, 0);
});

for (const reason of ['reserved', 'claimed']) test(`a lost refusal for a ${reason} card can be read by its request ID`, async t => {
  const {f, post, activity, finish} = mintOperationFixture(t, 'admit');
  const request = {...f.credentials, expectedWallet:OTHER, expectedCollection:CONTRACT, requestId:crypto.randomUUID()};
  try {
    if (reason === 'claimed') f.state.claimed = 1;
    else assert.equal((await post('claim/submit', {...request, expectedWallet:WALLET, requestId:crypto.randomUUID()})).status, 202);
    const declined = await post('claim/submit', request, OTHER);
    assert.equal(declined.status, 200);
    assert.equal(declined.body.state, 'rejected');
    const before = activity();
    assert.deepEqual(await post('claim/status', {expectedWallet:OTHER, expectedCollection:CONTRACT,
      tokenId:1, operationId:request.requestId}, OTHER), declined);
    assert.deepEqual(await post('claim/submit', request, OTHER), declined);
    assert.deepEqual(activity(), before);
  } finally { await finish(); }
});

for (const outcome of ['delivered', 'unclaimed', 'late disarm', 'missing history'] as const) {
  test(`a fresh passkey request preserves a historical mint index until its outcome is known: ${outcome}`, async t => {
    const f = fixture(t);
    const {store} = durableAdmissionFixture(f);
    const holder = registerMintWallet(f);
    const originalId = crypto.randomUUID();
    const replacement = {...f.credentials, requestId:crypto.randomUUID()};
    const codeHash = String(f.db.prepare('SELECT code_hash FROM tarot_claim_codes WHERE token_id=1').get()!.code_hash);
    const jobs: Promise<unknown>[] = [];
    const env = Object.assign(f.env, {PASSKEY_SAFE_SPONSOR:{getByName:() => ({
      ensureWallet: async () => ({address:WALLET, status:'pending'}),
      ownership: async ({tokenIds}: {tokenIds:number[]}) => tokenIds,
      prepareSequencedTransfer: async ({tokenId, intentId}: {tokenId:number; intentId:string}) =>
        passkeySafeTransfer(WALLET as `0x${string}`, CONTRACT as `0x${string}`, tokenId, OTHER, '0', intentId).transfer,
    })}}) as unknown as Env;
    const context = {env, config:tarotConfig(env,true), nowMs:NOW, fetch:f.providerFetch, signal:new AbortController().signal};
    const submit = () => submitClaimOperation(context, holder, replacement, work => jobs.push(work));
    const legacy = () => claimToWallet(context, holder, replacement);
    f.db.prepare(`INSERT INTO passkey_nfc_claims(network,collection,wallet,token_id,request_id,pending_code_hash,retry_at_ms)
      VALUES('eip155:11155111',?,?,1,?,?,?)`).run(CONTRACT, WALLET, originalId, outcome === 'late disarm' ? codeHash : null, 0);
    const index = () => f.db.prepare('SELECT request_id, finalized FROM passkey_nfc_claims WHERE wallet=?').get(WALLET);
    if (outcome === 'missing history') {
      await assert.rejects(submit(), /Checking the earlier claim/);
      assert.equal(index()?.request_id, originalId);
      f.db.prepare('UPDATE passkey_nfc_claims SET retry_at_ms=NULL').run();
    } else {
      const attempt = store.admit({chainId:11155111, contractAddress:CONTRACT, recipient:WALLET, tokenId:1, codeHash, requestId:originalId}, NOW);
      store.settle(attempt.id, 'failed', 'Sponsor failed before signing', NOW);
      store.watchIndexedMint(attempt.id, NOW);
      if (outcome === 'late disarm') {
        f.state.afterCall = () => f.db.prepare('UPDATE passkey_nfc_claims SET pending_code_hash=NULL,retry_at_ms=NULL').run();
        await assert.rejects(legacy(), /Could not record this claim/);
        assert.equal(index()?.request_id, originalId);
        return;
      }
      const followsOriginal = (error:unknown) => error instanceof EthereumApiError &&
        (error.details as {operationId?:string})?.operationId === originalId;
      await assert.rejects(submit(), followsOriginal);
      await assert.rejects(legacy(), /earlier NFC mint/);
      assert.equal(index()?.request_id, originalId);
      if (outcome === 'delivered') {
        f.state.claimed = 1;
        store.applyMintObservation(attempt, {kind:'holder', mint:{transactionHash:HASH, blockHash:BLOCK_HASH, blockNumber:12}}, NOW);
        await assert.rejects(submit(), followsOriginal);
        assert.equal((await legacy()).backendClaim.requestId, originalId);
        const assets = await inventory(context, holder);
        assert.deepEqual(assets.assets.map(asset => asset.tokenId), [1, tarotReceiptTokenId(1)]);
        assert.equal(index()?.finalized, 1);
        assert.equal((await prepareTransfer(context, holder, 1, OTHER)).tokenId, 1);
        assert.equal(index()?.request_id, originalId);
        return;
      }
      store.applyMintObservation(attempt, {kind:'unclaimed', from:12, timestamp:NOW/1000+TAROT_AUTHORIZATION_TTL_SECONDS}, NOW);
    }
    assert.equal((await submit()).state, 'queued');
    await Promise.all(jobs);
    assert.equal(index()?.request_id, replacement.requestId);
  });
}
