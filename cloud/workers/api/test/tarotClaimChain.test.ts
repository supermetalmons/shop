import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { encodeErrorResult, keccak256, parseTransaction, recoverTransactionAddress, type Hex } from 'viem';
import { mainnet } from 'viem/chains';
import { decodeReturn, encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { ethereumSignerAddress, recoverEthereumAddress } from '../../../../shared/ethereum/crypto.ts';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.ts';
import { TAROT_CLAIMED_TOPIC, tarotClaimDigest } from '../../../../shared/ethereum/tarotCrypto.ts';
import { tarotCodeHashInput } from '../../../../shared/ethereum/tarot.ts';
import { createTarotClaimChain, resolveTarotRecipient, type TarotRelayerEnvironment } from '../src/tarotClaimChain.ts';
import { EthereumApiError } from '../src/ethereumError.ts';
import type { TarotClaimInput, TarotSignedAttempt, TarotSignedClaim } from '../src/tarotClaimRelayer.ts';
import { tarotRelayerNonceReadiness } from '../src/tarotRelayerNonceReadiness.ts';
import { d1Database } from './commerceD1Harness.ts';
import { activateDmxPaidAllocation } from '../src/dmxPaidClaimActivation.ts';
import { DMX_MAINNET_CLAIM_FENCE, mainnetSaleRevokedAtMs } from '../../../../shared/ethereum/dmxMainnetClaimFence.ts';
import { DMX_CLAIM_FENCE, DMX_SEPOLIA_SALE_REVOKED_AT_MS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';

const NOW = 2_000_000_000_000;
const CONTRACT = `0x${'11'.repeat(20)}`;
const RECIPIENT = `0x${'22'.repeat(20)}`;
const SIGNER_KEY = `0x${'33'.repeat(32)}`;
const RELAYER_KEY = `0x${'44'.repeat(32)}`;
const SIGNER = ethereumSignerAddress(SIGNER_KEY);
const RELAYER = ethereumSignerAddress(RELAYER_KEY);
const BLOCK = `0x${'bb'.repeat(32)}`;
const CODE = '11111111-1111-4111-8111-111111111111';
const CHAIN = 11155111;
const codeHash = createHash('sha256').update(tarotCodeHashInput({ chainId: CHAIN, contractAddress: CONTRACT, tokenId: 1, code: CODE })).digest('hex');
const input: TarotClaimInput = { chainId: CHAIN, contractAddress: CONTRACT, tokenId: 1,
  recipient: RECIPIENT, requestId: '22222222-2222-4222-8222-222222222222', codeHash };
type Rpc = { jsonrpc: string; id: number; method: string; params: unknown[] };

function fixture(t: TestContext, paid = false, chainId: 1 | 11155111 = CHAIN) {
  const contract = paid ? (chainId === 1 ? DMX_MAINNET_CLAIM_FENCE.collection : DMX_CLAIM_FENCE.collection) : CONTRACT;
  const tokenId = paid ? 777 : 1;
  const scopedInput = {...input, chainId, contractAddress: contract, tokenId, codeHash: createHash('sha256')
    .update(tarotCodeHashInput({chainId, contractAddress: contract, tokenId, code: CODE})).digest('hex')};
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const name of ['0014_tarot_claim_codes.sql', '0017_dmx_sepolia_retirement.sql', '0018_dmx_paid_claim_activations.sql']) {
    db.exec(readFileSync(`cloud/workers/api/ops-migrations/${name}`, 'utf8'));
  }
  if (chainId === 1) {
    for (const name of ['0015_dmx_mainnet_claim_staging.sql', '0016_dmx_mainnet_bound_claim_codes.sql', '0020_dmx_mainnet_paid_claim_activations.sql']) {
      db.exec(readFileSync(`cloud/workers/api/ops-migrations/${name}`, 'utf8'));
    }
    const batch = '44444444-4444-4444-8444-444444444444';
    db.prepare(`INSERT INTO dmx_mainnet_claim_batches VALUES (?,1,'dmx-mainnet-v1','bound',?,777,?,1,1,1)`)
      .run(batch, contract, 'a'.repeat(64));
    db.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?,1,?,?,?,?,?)')
      .run(batch, contract, tokenId, scopedInput.codeHash, 1, paid ? mainnetSaleRevokedAtMs(tokenId) : null);
  } else db.prepare('INSERT INTO tarot_claim_codes VALUES (?, ?, ?, ?, ?, ?)')
    .run(chainId, contract, tokenId, scopedInput.codeHash, paid ? 1 : NOW, paid ? DMX_SEPOLIA_SALE_REVOKED_AT_MS : null);
  const limiter = { limit: async () => ({ success: true }) };
  const env: TarotRelayerEnvironment = {
    OPS_DB: d1Database(db), ALCHEMY_MI_NOTE_API_KEY: 'test', ETHEREUM_111K_RPC_URL: '',
    ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: contract, ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK: '1',
    ETHEREUM_TAROT_SEPOLIA_ENABLED: 'true', ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: SIGNER_KEY,
    ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET: RELAYER_KEY, ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED: 'true',
    ...(chainId === 1 ? {ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: contract, ETHEREUM_TAROT_MAINNET_DEPLOYMENT_BLOCK: '1',
      ETHEREUM_TAROT_MAINNET_ENABLED: 'true', ETHEREUM_TAROT_MAINNET_SIGNER_SECRET: SIGNER_KEY,
      ETHEREUM_TAROT_MAINNET_RELAYER_SECRET: RELAYER_KEY, ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED: 'true'} : {}),
    TAROT_ACCESS_IP_RATE_LIMITER: limiter, TAROT_PREPARE_RATE_LIMITER: limiter, TAROT_CONFIRM_IP_RATE_LIMITER: limiter,
  };
  const calls: Rpc[] = [];
  let onRpc: ((rpc: Rpc) => void) | null = null;
  const state = { now: NOW, gas: 130_000n, baseFee: 1_000_000_000n, reward: 100_000_000n, balance: 1_000_000_000_000_000_000n,
    claimed: false, paused: false, signer: SIGNER, blockNumber: 102, chainId, latestNonce: 4n, pendingNonce: 5n,
    blockTimestamp: null as number | null,
    finalizedBlock: { number: '0x63', hash: BLOCK } as unknown,
    blockOverrides: new Map<string, unknown>(),
    estimateError: null as { code: number; message: string } | null,
    sendError: null as { code: number; message: string } | null,
    sendResult: null as string | null, receipt: null as Record<string, unknown> | null,
    transaction: null as Record<string, unknown> | null, canonicalHash: BLOCK };
  const result = (rpc: Rpc): unknown => {
    if (rpc.method === 'eth_chainId') return ethereumHexQuantity(state.chainId);
    if (rpc.method === 'eth_getBlockByNumber' && rpc.params[0] === 'finalized') return state.finalizedBlock && typeof state.finalizedBlock === 'object'
      ? { timestamp: ethereumHexQuantity(state.blockTimestamp ?? Math.floor(state.now / 1000)), ...state.finalizedBlock } : state.finalizedBlock;
    if (rpc.method === 'eth_getBlockByNumber' && state.blockOverrides.has(String(rpc.params[0]))) return state.blockOverrides.get(String(rpc.params[0]));
    if (rpc.method === 'eth_getBlockByNumber') return { number: ethereumHexQuantity(rpc.params[0] === 'latest' ? state.blockNumber : Number(rpc.params[0])),
      hash: state.canonicalHash, timestamp: ethereumHexQuantity(state.blockTimestamp ?? Math.floor(state.now / 1000)) };
    if (rpc.method === 'eth_blockNumber') return ethereumHexQuantity(state.blockNumber);
    if (rpc.method === 'eth_estimateGas') return ethereumHexQuantity(state.gas);
    if (rpc.method === 'eth_feeHistory') return { baseFeePerGas: Array(6).fill(ethereumHexQuantity(state.baseFee)),
      reward: Array.from({ length: 5 }, () => [ethereumHexQuantity(state.reward)]) };
    if (rpc.method === 'eth_getBalance') return ethereumHexQuantity(state.balance);
    if (rpc.method === 'eth_getTransactionCount') return ethereumHexQuantity(rpc.params[1] === 'pending' ? state.pendingNonce : state.latestNonce);
    if (rpc.method === 'eth_getTransactionReceipt') return state.receipt;
    if (rpc.method === 'eth_getTransactionByHash') return state.transaction;
    if (rpc.method === 'eth_sendRawTransaction') return state.sendResult ?? keccak256(rpc.params[0] as Hex);
    assert.equal(rpc.method, 'eth_call');
    const transaction = rpc.params[0] as { to: string; data: string };
    assert.equal(transaction.to, contract);
    const reads: Record<string, [string, unknown]> = {
      [encodeCall('MAX_CARDS()', [], [])]: ['uint256', 999_999],
      [encodeCall('INITIAL_CARDS()', [], [])]: ['uint256', 777],
      [encodeCall('RECEIPT_OFFSET()', [], [])]: ['uint256', 999_999],
      [encodeCall('MAX_AUTHORIZATION_LIFETIME()', [], [])]: ['uint256', 600],
      [encodeCall('quoteSigner()', [], [])]: ['address', state.signer],
      [encodeCall('claimed(uint256)', ['uint256'], [tokenId])]: ['uint256', Number(state.claimed)],
      [encodeCall('mintingPaused()', [], [])]: ['uint256', Number(state.paused)],
    };
    const read = reads[transaction.data];
    assert.ok(read, `Unexpected calldata ${transaction.data}`);
    return encodeAbi([read[0]], [read[1]]);
  };
  const providerFetch: typeof fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body)) as Rpc | Rpc[];
    const respond = (rpc: Rpc) => {
      onRpc?.(rpc);
      calls.push(rpc);
      const error = rpc.method === 'eth_sendRawTransaction' ? state.sendError : rpc.method === 'eth_estimateGas' ? state.estimateError : null;
      return { id: rpc.id, jsonrpc: '2.0', ...(error ? { error } : { result: result(rpc) }) };
    };
    return Response.json(Array.isArray(payload) ? payload.map(respond) : respond(payload));
  };
  const chain = createTarotClaimChain(env, { fetch: providerFetch, nowMs: () => state.now });
  const attempt = (signed: TarotSignedClaim): TarotSignedAttempt => ({ ...scopedInput, id: 1, state: 'pending', createdAtMs: NOW,
    updatedAtMs: NOW, lastBroadcastAtMs: NOW, lastCheckedAtMs: null, broadcastAccepted: false, error: null, signed,
    receiptBlockNumber: null, receiptBlockHash: null, finalized: false, revision: 0 });
  const mined = (signed: TarotSignedClaim, successful = false, blockNumber = 100, blockHash = BLOCK) => {
    const data = parseTransaction(signed.rawTransaction as `0x02${string}`).data;
    const word = (value: number | string) => encodeAbi([typeof value === 'number' ? 'uint256' : 'address'], [value]);
    const log = (topics: string[]) => ({ address: CONTRACT, transactionHash: signed.transactionHash,
      blockNumber: ethereumHexQuantity(blockNumber), blockHash, removed: false, data: '0x', topics });
    const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const logs = successful ? [log([TAROT_CLAIMED_TOPIC, word(RECIPIENT), word(1), word(1_000_000)]),
      ...[1, 1_000_000].map(token => log([transfer, word(0), word(RECIPIENT), word(token)]))] : [];
    state.receipt = { transactionHash: signed.transactionHash, from: RELAYER, to: CONTRACT,
      blockNumber: ethereumHexQuantity(blockNumber), blockHash, status: successful ? '0x1' : '0x0', logs };
    state.transaction = { hash: signed.transactionHash, from: RELAYER, to: CONTRACT, value: '0x0',
      blockNumber: ethereumHexQuantity(blockNumber), blockHash, chainId: ethereumHexQuantity(chainId), input: data };
  };
  return { db, env, state, calls, chain, attempt, mined, input: scopedInput,
    beforeRpc: (value: ((rpc: Rpc) => void) | null) => { onRpc = value; } };
}

for (const chainId of [1, 11155111] as const) test(`paid claims on chain ${chainId} bind the verified allocation through signing and recheck it before broadcast`, async t => {
  const f = fixture(t, true, chainId);
  await assert.rejects(f.chain.validate(f.input), /invalid/);
  const allocation = {controllerAddress: CONTRACT, orderId: `0x${'ab'.repeat(32)}`};
  await activateDmxPaidAllocation(f.env.OPS_DB, {chainId, collectionAddress: f.input.contractAddress,
    ...allocation, stripeSessionId: chainId === 1 ? 'cs_live_chain' : 'cs_test_chain', quantity: 1, cardIds: [777], transactionHash: `0x${'cd'.repeat(32)}`,
    blockNumber: 90, blockHash: BLOCK, finalized: true}, NOW);
  await f.chain.validate(f.input);
  const signed = await f.chain.prepare(f.input, '5', '0');
  assert.deepEqual(signed.paidAllocation, allocation);
  await assert.rejects(f.chain.broadcast(f.attempt({...signed, paidAllocation: undefined})), /allocation is no longer valid/);
  await f.chain.broadcast(f.attempt(signed));
  const sent = f.calls.filter(call => call.method === 'eth_sendRawTransaction').length;
  f.db.prepare(`DELETE FROM ${chainId === 1 ? 'dmx_mainnet_paid_claim_activations' : 'dmx_paid_claim_activations'} WHERE token_id=777`).run();
  await assert.rejects(f.chain.broadcast(f.attempt(signed)), /reserved/);
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, sent);
});

test('sponsored claim signs the exact recipient-bound claimTo with an exclusive relayer and estimated bounded fees', async t => {
  const f = fixture(t);
  await f.chain.validate(input);
  assert.equal(f.chain.relayerAddress(CHAIN), RELAYER);
  assert.deepEqual(await f.chain.nonce(input), { latest: '4', pending: '5' });
  const signed = await f.chain.prepare(input, '5', '0');
  const raw = signed.rawTransaction as `0x02${string}`;
  const parsed = parseTransaction(raw);
  assert.equal(parsed.to, CONTRACT);
  assert.equal(parsed.chainId, CHAIN);
  assert.equal(parsed.nonce, 5);
  assert.equal(parsed.gas, 156_000n);
  assert.equal(parsed.maxFeePerGas, 2_100_000_000n);
  assert.equal(parsed.maxPriorityFeePerGas, 100_000_000n);
  const estimate = f.calls.find(call => call.method === 'eth_estimateGas')!.params[0] as Record<string, unknown>;
  assert.equal(estimate.maxFeePerGas, ethereumHexQuantity(parsed.maxFeePerGas!));
  assert.equal(estimate.maxPriorityFeePerGas, ethereumHexQuantity(parsed.maxPriorityFeePerGas!));
  assert.ok(f.calls.findIndex(call => call.method === 'eth_feeHistory') < f.calls.findIndex(call => call.method === 'eth_estimateGas'));
  assert.equal(signed.maximumFeeWei, '327600000000000');
  assert.equal(signed.transactionHash, keccak256(raw));
  assert.equal((await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase(), RELAYER);
  const [recipient, tokenId, deadline, signature] = decodeReturn(['address', 'uint256', 'uint256', 'bytes'], `0x${parsed.data!.slice(10)}`);
  assert.equal(recipient, RECIPIENT);
  assert.equal(tokenId, 1n);
  assert.equal(deadline, BigInt(NOW / 1000 + 600));
  assert.equal(recoverEthereumAddress(tarotClaimDigest({ chainId: CHAIN, contractAddress: CONTRACT,
    tokenId: 1, wallet: RECIPIENT, deadline: deadline as bigint }), String(signature)), SIGNER);
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('a recipient that rejects paid execution fails fee-aware estimation before a transaction is signed', async t => {
  const f = fixture(t);
  f.beforeRpc(rpc => {
    if (rpc.method !== 'eth_estimateGas') return;
    const transaction = rpc.params[0] as Record<string, string>;
    if (BigInt(transaction.maxFeePerGas ?? '0x0') > 0n) {
      f.state.estimateError = { code: 3, message: 'execution reverted: paid callbacks rejected' };
    }
  });
  await assert.rejects(f.chain.prepare(input, '5', '0'), error => error instanceof EthereumApiError && error.code === 'unavailable');
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('fee ceiling, gas ceiling and outstanding fee commitments prevent signing', async t => {
  const f = fixture(t);
  f.state.baseFee = 10_000_000_000n;
  await assert.rejects(f.chain.prepare(input, '5', '0'), /fees are too high/);
  f.state.baseFee = 1_000_000_000n;
  f.state.gas = 500_000n;
  const boundary = await f.chain.prepare(input, '5', '0');
  assert.equal(parseTransaction(boundary.rawTransaction as `0x02${string}`).gas, 600_000n);
  f.state.gas = 500_001n;
  await assert.rejects(f.chain.prepare(input, '5', '0'), /gas limit/);
  f.state.gas = 130_000n;
  f.state.balance = 400_000_000_000_000n;
  await assert.rejects(f.chain.prepare(input, '5', '100000000000000'), /temporarily unavailable/);
  f.env.ETHEREUM_TAROT_SEPOLIA_MAX_CLAIM_FEE_WEI = '1';
  await assert.rejects(f.chain.prepare(input, '5', '0'), /fees are too high/);
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('the observed live Sepolia claim estimate retains twenty percent headroom within the unchanged fee ceiling', async t => {
  const f = fixture(t);
  f.state.gas = 485_395n;
  const signed = await f.chain.prepare(input, '5', '0');
  const parsed = parseTransaction(signed.rawTransaction as `0x02${string}`);
  assert.equal(parsed.gas, 582_474n);
  assert.equal(signed.maximumFeeWei, '1223195400000000');
  assert.ok(BigInt(signed.maximumFeeWei) <= 1_500_000_000_000_000n);
  f.state.baseFee = 2_000_000_000n;
  await assert.rejects(f.chain.prepare(input, '5', '0'), /fees are too high/);
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('the authorization signer cannot also fund sponsored transactions', async t => {
  const f = fixture(t);
  f.env.ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET = SIGNER_KEY;
  const configurationFailure = (error: unknown) => error instanceof EthereumApiError && error.code === 'failed-precondition' &&
    typeof error.details === 'object' && error.details !== null && 'kind' in error.details && error.details.kind === 'relayer-configuration';
  await assert.rejects(f.chain.validate(input), configurationFailure);
  await assert.rejects(f.chain.prepare(input, '5', '0'), configurationFailure);
  assert.equal(f.calls.length, 0);
});

test('replays send precisely the persisted transaction and accept an already-known response', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  await f.chain.broadcast(f.attempt(signed));
  f.state.sendError = { code: -32000, message: 'already known' };
  await f.chain.broadcast(f.attempt(signed));
  const broadcasts = f.calls.filter(call => call.method === 'eth_sendRawTransaction');
  assert.equal(broadcasts.length, 2);
  assert.deepEqual(broadcasts.map(call => call.params), [[signed.rawTransaction], [signed.rawTransaction]]);
  f.state.sendError = null;
  f.state.sendResult = `0x${'ab'.repeat(32)}`;
  await assert.rejects(f.chain.broadcast(f.attempt(signed)), /unavailable/);
});

test('fence readiness can observe the pinned payer while both claiming and sponsorship are disabled', async t => {
  const f = fixture(t);
  f.env.ETHEREUM_TAROT_SEPOLIA_ENABLED = 'false';
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'false';
  delete f.env.ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET;
  f.state.pendingNonce = f.state.latestNonce;
  f.state.blockOverrides.set('latest', { number: '0x66', hash: BLOCK, parentHash: `0x${'aa'.repeat(32)}`, transactions: [] });
  const readiness = await tarotRelayerNonceReadiness(input, f.chain, { next: null, finalized: null, active: [] }, RELAYER);
  assert.equal(readiness.nonceStatus, 'ready');
  assert.equal(readiness.latestNonce, '4');
  assert.ok(f.calls.some(call => call.method === 'eth_getTransactionCount' && call.params[0] === RELAYER));
  await assert.rejects(f.chain.prepare(input, '4', '0'), /temporarily unavailable/);
});

test('disabled sponsorship is retryable and resuming sends the saved transaction', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const callsBeforePause = f.calls.length;
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'false';
  const unavailable = (error: unknown) => error instanceof EthereumApiError && error.code === 'unavailable';
  await assert.rejects(f.chain.validate(input), unavailable);
  await assert.rejects(f.chain.prepare(input, '5', '0'), unavailable);
  await assert.rejects(f.chain.broadcast(f.attempt(signed)), unavailable);
  assert.equal(f.calls.length, callsBeforePause);
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'true';
  await f.chain.broadcast(f.attempt(signed));
  assert.deepEqual(f.calls.filter(call => call.method === 'eth_sendRawTransaction').map(call => call.params), [[signed.rawTransaction]]);
});

test('broadcast rejects saved authorizations revoked by quote signer rotation while inspection continues', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  const nextSignerKey = `0x${'55'.repeat(32)}`;
  f.env.ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET = nextSignerKey;
  f.state.signer = ethereumSignerAddress(nextSignerKey);
  await assert.rejects(f.chain.broadcast(attempt), (error: unknown) => error instanceof EthereumApiError &&
    error.code === 'failed-precondition' && /authorization is no longer valid/.test(error.message));
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'pending', blockNumber: null, blockHash: null, finalized: false });
});

test('broadcast refuses revoked credentials, expired signatures and tampered transactions', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  f.db.prepare('UPDATE tarot_claim_codes SET revoked_at_ms = ?').run(NOW);
  await assert.rejects(f.chain.broadcast(attempt), /link is invalid/);
  f.db.prepare('UPDATE tarot_claim_codes SET revoked_at_ms = NULL').run();
  f.state.now = (signed.authorizationDeadline + 1) * 1000;
  await assert.rejects(f.chain.broadcast(attempt), /expired/);
  f.state.now = NOW;
  await assert.rejects(f.chain.broadcast(f.attempt({ ...signed, transactionHash: `0x${'ab'.repeat(32)}` })), /unavailable/);
  await assert.rejects(f.chain.broadcast({ ...attempt, recipient: `0x${'55'.repeat(20)}` }), /unavailable/);
  await assert.rejects(f.chain.broadcast(f.attempt({ ...signed, authorizationDeadline: signed.authorizationDeadline + 1 })), /unavailable/);
  await assert.rejects(f.chain.broadcast(f.attempt({ ...signed, maximumFeeWei: '1' })), /unavailable/);
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('broadcast can replay an already-included claim while its receipt is being observed', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  f.state.claimed = true;
  await f.chain.broadcast(f.attempt(signed));
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 1);
});

test('broadcast rejects an authorization that expires during preflight even when the observed block is older', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  f.state.now = (signed.authorizationDeadline - 1) * 1000;
  f.state.blockTimestamp = signed.authorizationDeadline - 1;
  f.beforeRpc(rpc => { if (rpc.method === 'eth_call') f.state.now = signed.authorizationDeadline * 1000; });
  await assert.rejects(f.chain.broadcast(f.attempt(signed)), (error: unknown) => error instanceof EthereumApiError &&
    error.code === 'failed-precondition' && /expired/.test(error.message));
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('broadcast rejects an authorization expired at the observed chain timestamp while the local clock is behind', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  f.state.now = (signed.authorizationDeadline - 1) * 1000;
  f.state.blockTimestamp = signed.authorizationDeadline;
  await assert.rejects(f.chain.broadcast(f.attempt(signed)), (error: unknown) => error instanceof EthereumApiError &&
    error.code === 'failed-precondition' && /expired/.test(error.message));
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('broadcast rejects expiry while awaiting provider capacity without sending the saved transaction', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  f.state.now = (signed.authorizationDeadline - 1) * 1000;
  let submissionGrant = false;
  f.env.ETHEREUM_PROVIDER_CONTROL_ENABLED = 'true';
  f.env.ETHEREUM_PROVIDER_BUDGET = { getByName: () => ({
    grant: async request => {
      if (request.minimum === 40) {
        submissionGrant = true;
        f.state.now = signed.authorizationDeadline * 1000;
      }
      const now = Date.now();
      return { granted: request.wanted, issuedAtMs: now, expiresAtMs: now + 1000, retryAfterMs: 0 };
    },
    reportThrottle: async () => {},
  }) };
  await assert.rejects(f.chain.broadcast(f.attempt(signed)), (error: unknown) => error instanceof EthereumApiError &&
    error.code === 'failed-precondition' && /expired/.test(error.message));
  assert.equal(submissionGrant, true);
  assert.equal(f.calls.filter(call => call.method === 'eth_sendRawTransaction').length, 0);
});

test('inspection verifies reverted relayer calls and canonical confirmations without requiring current keys', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  f.mined(signed);
  delete f.env.ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET;
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED = 'false';
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'failed', blockNumber: 100, blockHash: BLOCK, finalized: false });
  f.state.blockNumber = 99;
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'pending', blockNumber: 100, blockHash: BLOCK, finalized: false });
  f.state.blockNumber = 102;
  f.state.canonicalHash = `0x${'ab'.repeat(32)}`;
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'pending', blockNumber: null, blockHash: null, finalized: false });
  f.state.canonicalHash = BLOCK;
  f.state.transaction!.input = '0x1234';
  await assert.rejects(f.chain.inspect(attempt), /does not match the backend claim/);
});

test('a relayed claim confirms only when both recipient mints are present and the network matches', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  f.mined(signed, true);
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'confirmed', blockNumber: 100, blockHash: BLOCK, finalized: false });
  f.state.receipt!.logs = (f.state.receipt!.logs as unknown[]).slice(0, 2);
  await assert.rejects(f.chain.inspect(attempt), /card and receipt claim/i);
  f.state.chainId = 1;
  await assert.rejects(f.chain.prepare(input, '6', '0'), /wrong network/);
});

for (const successful of [true, false]) test(`${successful ? 'successful' : 'reverted'} receipts remain provisional until canonical finality covers them`, async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  f.mined(signed, successful);
  const provisional = { status: successful ? 'confirmed' : 'failed', blockNumber: 100, blockHash: BLOCK, finalized: false };
  assert.deepEqual(await f.chain.inspect(attempt), provisional);
  f.state.finalizedBlock = { number: '0x64', hash: BLOCK };
  assert.deepEqual(await f.chain.inspect(attempt), { ...provisional, finalized: true });
  f.state.receipt = null;
  const calls = f.calls.length;
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'pending', blockNumber: null, blockHash: null, finalized: false });
  assert.ok(!f.calls.slice(calls).some(call => call.method === 'eth_getBlockByNumber' && call.params[0] === 'finalized'));
});

for (const successful of [true, false]) test(`${successful ? 'successful' : 'reverted'} receipts cannot finalize against a different hash at the same height`, async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  f.mined(signed, successful);
  const finalizedHash = `0x${'aa'.repeat(32)}`;
  f.state.finalizedBlock = { number: '0x64', hash: finalizedHash };
  let readsAtReceiptHeight = 0;
  f.beforeRpc(rpc => {
    if (rpc.method === 'eth_getBlockByNumber' && rpc.params[0] === '0x64') {
      readsAtReceiptHeight++;
      f.state.canonicalHash = readsAtReceiptHeight === 5 ? finalizedHash : BLOCK;
    }
  });
  assert.deepEqual(await f.chain.inspect(f.attempt(signed)), {
    status: successful ? 'confirmed' : 'failed', blockNumber: 100, blockHash: BLOCK, finalized: false,
  });
  assert.equal(readsAtReceiptHeight, 4);
});

test('unavailable finality preserves an expired authorization’s included receipt and still rechecks for a reorg', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  f.mined(signed, true);
  f.state.now = (signed.authorizationDeadline + 1) * 1000;
  let removeReceipt = false;
  f.beforeRpc(rpc => {
    if (rpc.method === 'eth_getBlockByNumber' && rpc.params[0] === 'finalized') {
      if (removeReceipt) f.state.receipt = null;
      throw new Error('Finalized tag is unavailable.');
    }
  });
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'confirmed', blockNumber: 100, blockHash: BLOCK, finalized: false });
  assert.equal(f.calls.filter(call => call.method === 'eth_getTransactionReceipt').length, 2);
  removeReceipt = true;
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'pending', blockNumber: null, blockHash: null, finalized: false });
});

for (const change of ['missing', 'orphaned', 'reincluded'] as const) test(`finality inspection revalidates a receipt ${change} during the finalized read`, async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  f.mined(signed);
  f.state.finalizedBlock = { number: '0x64', hash: BLOCK };
  const replacementHash = `0x${'cc'.repeat(32)}`;
  f.beforeRpc(rpc => {
    if (rpc.method !== 'eth_getBlockByNumber' || rpc.params[0] !== 'finalized') return;
    if (change === 'missing') f.state.receipt = null;
    else {
      f.state.canonicalHash = replacementHash;
      if (change === 'reincluded') f.mined(signed, false, 101, replacementHash);
    }
  });
  assert.deepEqual(await f.chain.inspect(attempt), { status: change === 'reincluded' ? 'failed' : 'pending',
    blockNumber: change === 'reincluded' ? 101 : null, blockHash: change === 'reincluded' ? replacementHash : null, finalized: false });
});

test('malformed or noncanonical finalized blocks cannot retire an observed receipt', async t => {
  const f = fixture(t);
  const signed = await f.chain.prepare(input, '5', '0');
  const attempt = f.attempt(signed);
  f.mined(signed);
  for (const value of [null, {}, { number: 'invalid', hash: BLOCK }, { number: '0x64', hash: '0x1234' },
    { number: '0x64', hash: `0x${'cc'.repeat(32)}` }]) {
    f.state.finalizedBlock = value;
    assert.deepEqual(await f.chain.inspect(attempt), { status: 'failed', blockNumber: 100, blockHash: BLOCK, finalized: false });
  }
  f.state.blockNumber = 110;
  f.state.finalizedBlock = { number: '0x69', hash: BLOCK };
  f.state.blockOverrides.set('0x69', { number: '0x68', hash: BLOCK });
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'failed', blockNumber: 100, blockHash: BLOCK, finalized: false });
  f.state.blockOverrides.clear();
  f.beforeRpc(rpc => {
    if (rpc.method === 'eth_getBlockByNumber' && rpc.params[0] === '0x69') throw new Error('Finalized block verification unavailable.');
  });
  assert.deepEqual(await f.chain.inspect(attempt), { status: 'failed', blockNumber: 100, blockHash: BLOCK, finalized: false });
});

test('recipient addresses are trimmed and validated before any provider request', async () => {
  const noFetch: typeof fetch = async () => { assert.fail('Address parsing must not fetch.'); };
  const signal = new AbortController().signal;
  assert.equal(await resolveTarotRecipient({}, ` ${RECIPIENT} `, signal, { fetch: noFetch }), RECIPIENT);
  assert.equal(await resolveTarotRecipient({}, '0x52908400098527886E0F7030069857D2E4169EE7', signal, { fetch: noFetch }),
    '0x52908400098527886e0f7030069857d2e4169ee7');
  for (const value of ['', '0x0000000000000000000000000000000000000000', '0x52908400098527886e0F7030069857D2E4169EE7',
    '0xabc', 'not-a-name', 'bad name.eth']) {
    await assert.rejects(resolveTarotRecipient({}, value, signal, { fetch: noFetch }), (error: unknown) =>
      error instanceof EthereumApiError && error.code === 'invalid-argument' &&
      typeof error.details === 'object' && error.details !== null && 'field' in error.details && error.details.field === 'recipient');
  }
});

test('ENS resolves normalized names through mainnet and reports missing records separately from transport failures', async () => {
  const calls: { url: string; rpc: Rpc }[] = [];
  let absent = false;
  let unavailable = false;
  const providerFetch: typeof fetch = async (url, init) => {
    if (unavailable) throw new Error('Provider unavailable');
    const rpc = JSON.parse(String(init?.body)) as Rpc;
    calls.push({ url: String(url), rpc });
    return Response.json({ id: rpc.id, jsonrpc: '2.0', result: rpc.method === 'eth_chainId' ? '0x1'
      : encodeAbi(['bytes', 'address'], [encodeAbi(['bytes'], [absent ? '0x' : RECIPIENT]), RECIPIENT]) });
  };
  const env = { ALCHEMY_MI_NOTE_API_KEY: 'test' };
  const signal = new AbortController().signal;
  assert.equal(await resolveTarotRecipient(env, 'Example.ETH', signal, { fetch: providerFetch }), RECIPIENT);
  assert.equal(await resolveTarotRecipient(env, 'example.eth', signal, { fetch: providerFetch }), RECIPIENT);
  assert.ok(calls.every(call => new URL(call.url).hostname === 'eth-mainnet.g.alchemy.com'));
  const lookups = calls.filter(call => call.rpc.method === 'eth_call');
  assert.deepEqual(lookups[0].rpc.params, lookups[1].rpc.params);
  absent = true;
  await assert.rejects(resolveTarotRecipient(env, 'missing.eth', signal, { fetch: providerFetch }), /no Ethereum address/);
  unavailable = true;
  await assert.rejects(resolveTarotRecipient(env, 'example.eth', signal, { fetch: providerFetch }), error =>
    error instanceof EthereumApiError && error.code === 'unavailable');
});

test('ENS supports bounded HTTPS CCIP reads and rejects private gateway targets', async () => {
  const resolver = mainnet.contracts.ensUniversalResolver.address;
  let gateway = 'https://ens.example.com/{sender}/{data}';
  let gatewayCalls = 0;
  const offchainLookup = [{ type: 'error', name: 'OffchainLookup', inputs: [
    { name: 'sender', type: 'address' }, { name: 'urls', type: 'string[]' }, { name: 'callData', type: 'bytes' },
    { name: 'callbackFunction', type: 'bytes4' }, { name: 'extraData', type: 'bytes' },
  ] }] as const;
  const providerFetch: typeof fetch = async (url, init) => {
    if (new URL(String(url)).hostname === 'ens.example.com') {
      gatewayCalls++;
      assert.equal(init?.method, 'GET');
      assert.equal(init?.redirect, 'error');
      return Response.json({ data: '0x1234' });
    }
    assert.equal(new URL(String(url)).hostname, 'eth-mainnet.g.alchemy.com');
    const rpc = JSON.parse(String(init?.body)) as Rpc;
    const transaction = rpc.params[0] as { data?: string } | undefined;
    if (rpc.method === 'eth_call' && !transaction?.data?.startsWith('0x11223344')) {
      return Response.json({ id: rpc.id, jsonrpc: '2.0', error: { code: 3, message: 'execution reverted',
        data: encodeErrorResult({ abi: offchainLookup, errorName: 'OffchainLookup',
          args: [resolver, [gateway], '0xabcd', '0x11223344', '0x'] }) } });
    }
    return Response.json({ id: rpc.id, jsonrpc: '2.0', result: rpc.method === 'eth_chainId' ? '0x1'
      : encodeAbi(['bytes', 'address'], [encodeAbi(['bytes'], [RECIPIENT]), RECIPIENT]) });
  };
  const env = { ALCHEMY_MI_NOTE_API_KEY: 'test' };
  const signal = new AbortController().signal;
  assert.equal(await resolveTarotRecipient(env, 'example.eth', signal, { fetch: providerFetch }), RECIPIENT);
  assert.equal(gatewayCalls, 1);
  gateway = 'https://127.0.0.1/{data}';
  await assert.rejects(resolveTarotRecipient(env, 'example.eth', signal, { fetch: providerFetch }), /resolve this ENS name/);
  assert.equal(gatewayCalls, 1);
});

test('a passkey mint waits for canonical consumption during validation and the fresh preparation read', async t => {
  const f = fixture(t);
  const saved = {...f.input,passkey:true as const};
  const finalHash = '0x'+'fc'.repeat(32);
  const final = {number:'0x63',hash:finalHash,timestamp:ethereumHexQuantity(NOW/1000)};
  f.state.finalizedBlock = final;
  f.state.blockOverrides.set('0x63',final);
  const selector = encodeCall('claimed(uint256)',['uint256'],[saved.tokenId]);
  let latestClaimed = true;
  let finalizedClaimed = false;
  f.beforeRpc(rpc => {
    const [call,block] = rpc.params as [{data?:string},{blockHash?:string}];
    if (rpc.method === 'eth_call' && call.data === selector) f.state.claimed = block.blockHash === finalHash ? finalizedClaimed : latestClaimed;
  });
  const temporarily = (e: unknown) => e instanceof EthereumApiError && e.code === 'unavailable';
  await assert.rejects(f.chain.validate(saved),temporarily);
  await assert.rejects(f.chain.prepare(saved,'4','0'),temporarily);
  latestClaimed = false;
  await f.chain.validate(saved);
  await assert.rejects(f.chain.prepare(saved,'4','0'), /durable authorization/);
  let stored = '';
  const prepared = await f.chain.prepare(saved,'4','0',(hash) => { stored = hash; });
  assert.equal(stored,keccak256(parseTransaction(prepared.rawTransaction as Hex).data!));
  latestClaimed = finalizedClaimed = true;
  await assert.rejects(f.chain.prepare(saved,'4','0'), (e:unknown) => e instanceof EthereumApiError && e.code === 'failed-precondition');
  f.env.ETHEREUM_TAROT_SEPOLIA_ENABLED = 'false';
  await assert.rejects(f.chain.validate(saved),temporarily);
  await assert.rejects(f.chain.prepare(saved,'4','0'),temporarily);
  f.env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS = RECIPIENT;
  await assert.rejects(f.chain.validate(saved),(e:unknown) => e instanceof EthereumApiError && e.code === 'failed-precondition');
});

test('retired unsigned passkey mints terminate before disabled sponsorship and collection gates',async t => {
  const f=fixture(t);
  f.env.ETHEREUM_TAROT_SEPOLIA_ENABLED='false';
  f.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED='false';
  f.db.prepare('INSERT INTO dmx_retired_sepolia_deployments VALUES (11155111,?,?,?)').run(CONTRACT,RECIPIENT,NOW);
  const claim={...f.input,passkey:true as const};
  const retired=(e:unknown) => e instanceof EthereumApiError && e.code==='failed-precondition' && e.message.includes('retired');
  await assert.rejects(f.chain.validate(claim),retired);
  await assert.rejects(f.chain.prepare(claim,'0','0'),retired);
  assert.equal(f.calls.length,0);
});
