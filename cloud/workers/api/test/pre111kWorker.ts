import assert from 'node:assert/strict';
import { pre111kRoutes as contracts } from '../../../../shared/api/pre111k.ts';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { ethereumSignerAddress, signDigest } from '../../../../shared/ethereum/crypto.ts';
import {
  PRE111K_API_PATHS, PRE111K_MAX_RELICS, PRE111K_TREASURY, encodePre111kReservation, resolvePre111kConfig,
  type Pre111kNetwork, type Pre111kPrepareResponse,
} from '../../../../shared/ethereum/pre111k.ts';
import { PRE111K_RESERVED_TOPIC, pre111kReservationDigest } from '../../../../shared/ethereum/pre111kCrypto.ts';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.ts';
import { handlePre111kRequest, type Pre111kEnvironment } from '../src/pre111k.ts';

export const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
export const NOW = 2_000_000_000_000;
export const CONTRACT = `0x${'11'.repeat(20)}`;
export const WALLET = `0x${'22'.repeat(20)}`;
export const OTHER = `0x${'33'.repeat(20)}`;
const KEY = `0x${'44'.repeat(32)}`;
export const SIGNER = ethereumSignerAddress(KEY);
export const HASH = `0x${'aa'.repeat(32)}`;
export const BLOCK_HASH = `0x${'bb'.repeat(32)}`;
export const ACCESS_CODE = 'TESTACCESS';
export const SECOND_ACCESS_CODE = 'OTHERACCESS';
export const prices = { mainnet: '2230000000000000000', devnet: '3330000000000000' };

type RpcRequest = { id: number; method: string; params: unknown[] };
export function pre111kWorker(network: Pre111kNetwork = 'devnet') {
  const config = resolvePre111kConfig(network, { contractAddress: CONTRACT, enabled: true, deploymentBlock: 1, priceWei: prices[network] });
  const limiter: RateLimit = { limit: async () => ({ success: true }) };
  const env: Pre111kEnvironment = {
    ALCHEMY_MI_NOTE_API_KEY: 'test', ETHEREUM_111K_RPC_URL: '', PUBLIC_SHOP_RATE_LIMITER: limiter,
    PREORDER_PREPARE_RATE_LIMITER: limiter, PREORDER_PREPARE_IP_RATE_LIMITER: limiter,
    ETHEREUM_PRE111K_ACCESS_CODES: JSON.stringify([ACCESS_CODE, SECOND_ACCESS_CODE]),
    ETHEREUM_PRE111K_MAINNET_CONTRACT_ADDRESS: CONTRACT, ETHEREUM_PRE111K_MAINNET_DEPLOYMENT_BLOCK: '1', ETHEREUM_PRE111K_MAINNET_ENABLED: 'true',
    ETHEREUM_PRE111K_SEPOLIA_CONTRACT_ADDRESS: CONTRACT, ETHEREUM_PRE111K_SEPOLIA_DEPLOYMENT_BLOCK: '1', ETHEREUM_PRE111K_SEPOLIA_ENABLED: 'true',
    ETHEREUM_PRE111K_MAINNET_PRICE_WEI: prices.mainnet, ETHEREUM_PRE111K_SEPOLIA_PRICE_WEI: prices.devnet,
    ETHEREUM_PRE111K_MAINNET_SIGNER_SECRET: KEY, ETHEREUM_PRE111K_SEPOLIA_SIGNER_SECRET: KEY,
  };
  const state = {
    chainId: config.chainId, blockNumber: 100, canonicalHash: BLOCK_HASH, timestamp: NOW / 1000,
    total: 4, reserved: 2, treasury: PRE111K_TREASURY, maximum: PRE111K_MAX_RELICS, signer: String(SIGNER),
    lifetime: 600, receipt: null as Record<string, unknown> | null, transaction: null as Record<string, unknown> | null,
    calls: [] as RpcRequest[], urls: [] as string[], afterCall: null as (() => void) | null,
  };
  function result(payload: RpcRequest): unknown {
    state.calls.push(payload);
    if (payload.method === 'eth_chainId') return ethereumHexQuantity(state.chainId);
    if (payload.method === 'eth_blockNumber') return ethereumHexQuantity(state.blockNumber);
    if (payload.method === 'eth_getBlockByNumber') return { hash: state.canonicalHash,
      number: payload.params[0] === 'latest' ? ethereumHexQuantity(state.blockNumber) : payload.params[0], timestamp: ethereumHexQuantity(state.timestamp) };
    if (payload.method === 'eth_getTransactionReceipt') return state.receipt;
    if (payload.method === 'eth_getTransactionByHash') return state.transaction;
    assert.equal(payload.method, 'eth_call');
    const transaction = payload.params[0] as { to: string; data: string };
    assert.equal(transaction.to, CONTRACT);
    const signature = (name: string) => encodeCall(`${name}()`, [], []);
    const values: Record<string, [string, unknown]> = {
      [signature('treasury')]: ['address', state.treasury],
      [signature('MAX_RELICS')]: ['uint256', state.maximum], [signature('MAX_AUTHORIZATION_LIFETIME')]: ['uint256', state.lifetime],
      [signature('quoteSigner')]: ['address', state.signer], [signature('totalReserved')]: ['uint256', state.total],
      [encodeCall('reservedRelics(address)', ['address'], [WALLET])]: ['uint256', state.reserved],
      [encodeCall('reservedRelics(address)', ['address'], [ZERO_ADDRESS])]: ['uint256', 0],
    };
    const value = values[transaction.data];
    assert.ok(value, 'Unexpected reservation contract read');
    const encoded = encodeAbi([value[0]], [value[1]]);
    state.afterCall?.();
    return encoded;
  }
  const providerFetch: typeof fetch = async (input, init) => {
    state.urls.push(String(input));
    const body = JSON.parse(String(init?.body)) as RpcRequest | RpcRequest[];
    const respond = (payload: RpcRequest) => ({ jsonrpc: '2.0', id: payload.id, result: result(payload) });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(respond) : respond(body)), { headers: { 'Content-Type': 'application/json' } });
  };
  function dispatch(request: Request, fetch = providerFetch) {
    return handlePre111kRequest(request, env, new URL(request.url).pathname, { nowMs: () => NOW, fetch });
  }
  async function call(path: string, body?: unknown, options: { origin?: string; csrf?: string; method?: string; fetch?: typeof fetch } = {}) {
    const request = new Request(`https://api.mons.shop${path}`, {
      method: options.method || (body === undefined ? 'GET' : 'POST'),
      headers: { Origin: options.origin || 'https://mons.shop', 'CF-Connecting-IP': '192.0.2.1',
        'Content-Type': 'application/json', 'X-Mons-CSRF': options.csrf ?? '1' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const response = await dispatch(request, options.fetch);
    return { response, body: await response.json() as Record<string, unknown> };
  }
  async function prepared() {
    const result = await call(PRE111K_API_PATHS.prepare, { network, wallet: WALLET, code: ACCESS_CODE });
    assert.equal(result.response.status, 200);
    const quote = contracts.prepare.decode(result.body, { network, wallet: WALLET, nowMs: NOW });
    assert.ok(quote);
    assert.deepEqual(quote, result.body);
    return quote;
  }
  function historicalQuote(): Pre111kPrepareResponse {
    const nonce = state.reserved;
    const deadline = NOW / 1000 + 600;
    const signature = signDigest(KEY, pre111kReservationDigest({ chainId: config.chainId,
      contractAddress: CONTRACT, wallet: WALLET, nonce, deadline, priceWei: config.priceWei }));
    return { network, wallet: WALLET, nonce, deadline, expiresAtMs: deadline * 1000, signature,
      transaction: { to: CONTRACT, chainId: config.chainId, value: ethereumHexQuantity(BigInt(config.priceWei)),
        data: encodePre111kReservation(nonce, deadline, signature) } };
  }
  async function mined(status = '0x1', historical?: Pre111kPrepareResponse) {
    const quote = historical ?? await prepared();
    state.transaction = { hash: HASH, from: WALLET, to: CONTRACT, input: quote.transaction.data, value: quote.transaction.value,
      chainId: ethereumHexQuantity(config.chainId), blockNumber: '0x62', blockHash: BLOCK_HASH };
    state.receipt = { transactionHash: HASH, from: WALLET, to: CONTRACT, blockNumber: '0x62', blockHash: BLOCK_HASH, status,
      logs: status === '0x1' ? [{ address: CONTRACT, blockNumber: '0x62', blockHash: BLOCK_HASH, transactionHash: HASH,
        topics: [PRE111K_RESERVED_TOPIC, encodeAbi(['address'], [WALLET]), encodeAbi(['uint256'], [quote.nonce])],
        data: encodeAbi(['uint256'], [state.total + 1]), logIndex: '0x0' }] : [] };
    return quote;
  }
  const confirm = () => call(PRE111K_API_PATHS.confirm, { network, wallet: WALLET, transactionHash: HASH });
  return { env, config, state, dispatch, call, prepared, historicalQuote, mined, confirm };
}
