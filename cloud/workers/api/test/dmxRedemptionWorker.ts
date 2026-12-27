import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { encodeAbi, encodeCall, decodeReturn, ETHEREUM_EVENT_TOPICS } from '../../../../shared/ethereum/abi.ts';
import { ethereumSignerAddress } from '../../../../shared/ethereum/crypto.ts';
import { dmxRedemptionReceiptTokenId } from '../../../../shared/ethereum/dmx.ts';
import { dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.ts';
import { DMX_REDEEMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.ts';
import { dmxRedemptionContext, handleDmxRedemptionRequest } from '../src/dmxRedemption.ts';
import { DMX_REDEMPTION_PATHS, type DmxRedemptionPrepareRequest, type DmxRedemptionPrepareResponse } from '../../../../shared/ethereum/dmxRedemption.ts';
import { sha256Hex } from '../src/sessionSecrets.ts';
import { findDmxRedemptionRequest, type DmxRedemptionRow } from '../src/dmxRedemptionStore.ts';
import type { EthereumLog, EthereumReceipt } from '../src/ethereumRead.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';
import { createCommerceD1Harness, d1Database } from './commerceD1Harness.ts';
import { saveEthereumProfileAddress } from '../src/ethereumProfileStore.ts';
import { D1CommerceRepository, commerceKeys } from '../src/commerceRepository.ts';

const secret = `0x${'a11ce'.padStart(64, '0')}`;
export const wallet = `0x${'11'.repeat(20)}`;
export const transactionHash = `0x${'33'.repeat(32)}`;
export const nowMs = 1_800_000_000_000;
export const hashAt = (height: number) => '0x' + height.toString(16).padStart(64, '0');
export const hex = (value: number) => '0x' + value.toString(16);
const ZERO = `0x${'00'.repeat(20)}`;
type RpcRequest = { id: number; method: string; params: unknown[] };
type RpcProvider = 'alchemy' | 'quicknode';

export function receiptFor(row: DmxRedemptionRow, blockNumber = 101): EthereumReceipt {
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

export async function dmxRedemptionWorker(t: TestContext, chainId: 1 | 11155111 = 11155111, addressChainId = chainId) {
  const commerce = createCommerceD1Harness();
  const ops = createOpsTestDatabase();
  t.after(() => { commerce.database.close(); ops.close(); });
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
  const session = { token: `mons_eth_v1.${sessionId}.${sessionSecret}`, address: wallet, chainId, dropId: network.dropId, expiresAtMs: nowMs + 3_600_000 };
  const dispatch = (request: Request) => handleDmxRedemptionRequest(request, env,
    new URL(request.url).pathname, { fetch: providerFetch, nowMs: () => state.nowMs });
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) => dispatch(
    new Request('https://api.mons.shop' + path, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { Origin: 'https://mons.shop', 'CF-Connecting-IP': '198.51.100.2', 'Content-Type': 'application/json',
        'X-Mons-CSRF': '1', 'X-Mons-Ethereum-Session': session.token, ...headers } }));
  const prepare = async (body: DmxRedemptionPrepareRequest): Promise<DmxRedemptionPrepareResponse> => {
    const response = await call(DMX_REDEMPTION_PATHS.prepare, body);
    const value = await response.json() as DmxRedemptionPrepareResponse & { error?: { message: string } };
    if (response.status !== 200) throw new Error(value.error?.message ?? 'Request failed');
    return value;
  };
  return { ...commerce, env, state, context, request, load, order, repository, providerFetch, network, call, prepare, session, dispatch };
}
