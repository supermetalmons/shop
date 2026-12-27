import { z } from 'zod';
import { dmxRedemptionRoutes as routes } from '../../../../shared/api/dmxRedemption.js';
import type { ProfileAddress } from '../../../../shared/contracts.js';
import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { ethereumSignerAddress, signDigest } from '../../../../shared/ethereum/crypto.js';
import { encodeDmxRedeem } from '../../../../shared/ethereum/dmx.js';
import { DMX_REDEMPTION_MAX_ITEMS, DMX_REDEMPTION_MAX_ORDER_ID, isDmxRedemptionRequestId, isDmxRedemptionTokenId,
  type DmxRedemptionConfirmRequest, type DmxRedemptionPrepareRequest, type DmxRedemptionPrepareResponse,
  type DmxRedemptionStatus } from '../../../../shared/ethereum/dmxRedemption.js';
import { dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.js';
import { dmxRedemptionDigest } from '../../../../shared/ethereum/tarotCrypto.js';
import type { DmxSaleChainId } from '../../../../shared/ethereum/dmxSale.js';
import { loadCommerceAuthorityControl } from './commerceRepository.js';
import { ethereumRequestOrigin, limitEthereumRequest, verifyEthereumSession } from './ethereumAuth.js';
import { EthereumApiError, ethereumErrorResponse, readEthereumBody } from './ethereumError.js';
import { ethereumBlockSnapshot, ethereumCallBatch, withEthereumReadProvider } from './ethereumRuntime.js';
import { loadEthereumProfileAddress } from './ethereumProfileStore.js';
import { ethereumProviderApiError } from './ethereumProvider.js';
import { dmxCollectionAddress } from './dmxSaleState.js';
import { dmxFinalizedSnapshot, inspectDmxRedemption, verifyDmxFinalizedSnapshot, type DmxRedemptionContext } from './dmxRedemptionChain.js';
import { acknowledgeDmxRedemption, blockingDmxRedemptions, dmxRedemptionTokenIds, findDmxRedemption,
  findDmxRedemptionRequest, insertDmxRedemption, recordDmxRedemptionProof, recordDmxRedemptionScan,
  type DmxRedemptionRow } from './dmxRedemptionStore.js';
import { publishDmxRedemption } from './dmxRedemptionPublication.js';
import { apiResponse, jsonResponse } from './httpResponse.js';

const requestId = z.string().refine(isDmxRedemptionRequestId);
const chainId = z.union([z.literal(1), z.literal(11155111)]);
const tokenId = z.string().refine(isDmxRedemptionTokenId);
const prepareSchema = z.object({ chainId, tokenIds: z.array(tokenId).min(1).max(DMX_REDEMPTION_MAX_ITEMS),
  addressId: z.string().regex(/^[A-Za-z0-9]{20}$/), requestId }).strict();
const confirmSchema = z.object({ chainId, orderId: z.number().int().min(1).max(DMX_REDEMPTION_MAX_ORDER_ID),
  transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).strict();
const statusSchema = z.object({ chainId, requestId });

async function redemptionRequest(request: Request, path: string, signal: AbortSignal):
  Promise<DmxRedemptionPrepareRequest | DmxRedemptionConfirmRequest | Pick<DmxRedemptionStatus, 'chainId' | 'requestId'>> {
  if (path === routes.prepare.path) return readEthereumBody(request, signal, prepareSchema);
  if (path === routes.confirm.path) return readEthereumBody(request, signal, confirmSchema);
  const params = new URL(request.url).searchParams;
  const query = statusSchema.safeParse({ chainId: Number(params.get('chainId')), requestId: params.get('requestId') });
  if (params.size !== 2 || !query.success) throw new EthereumApiError('invalid-argument', 'Invalid redemption query.');
  return query.data;
}

export function dmxRedemptionContext(env: Env, chain: DmxSaleChainId, signal: AbortSignal,
  providerFetch: typeof fetch = fetch, nowMs = Date.now()): DmxRedemptionContext {
  const collectionAddress = dmxCollectionAddress(env, chain);
  const network = dmxStripeNetwork(chain);
  if (collectionAddress !== network.collectionAddress) throw new EthereumApiError('unavailable', 'DMX redemption collection is not configured.');
  return { env, signal, fetch: providerFetch, nowMs, config: { chainId: chain, contractAddress: collectionAddress,
    dropId: network.dropId, enabled: true, metadataBaseUri: 'https://cdn.mons.shop/dmx/', deploymentBlock: 0 } };
}

function status(row: DmxRedemptionRow): DmxRedemptionStatus {
  return { chainId: row.chain_id, orderId: row.order_id, requestId: row.request_id, tokenIds: dmxRedemptionTokenIds(row),
    state: row.status, transactionHash: row.transaction_hash, expiresAtMs: row.deadline * 1000,
    finalized: row.status === 'confirmed' || row.status === 'failed', orderPublished: row.published_at_ms !== null };
}

async function reload(context: DmxRedemptionContext, row: DmxRedemptionRow): Promise<DmxRedemptionRow> {
  const current = await findDmxRedemption(context.env.COMMERCE_DB, row.chain_id, row.contract_address, row.order_id);
  if (!current) throw new EthereumApiError('not-found', 'DMX redemption not found.');
  return current;
}

export async function reconcileDmxRedemption(context: DmxRedemptionContext, original: DmxRedemptionRow,
  reportedHash?: string): Promise<DmxRedemptionRow> {
  if (original.status === 'failed' || original.published_at_ms !== null) return original;
  const authority = await loadCommerceAuthorityControl(context.env.COMMERCE_DB);
  if (authority.state !== 'd1') throw new EthereumApiError('unavailable', 'Commerce is temporarily paused.');
  const result = await withEthereumReadProvider(context, selected => inspectDmxRedemption(selected, original, reportedHash));
  if ('proof' in result) await recordDmxRedemptionProof(context.env.COMMERCE_DB, original, result.proof, result.finalized, context.nowMs);
  else await recordDmxRedemptionScan(context.env.COMMERCE_DB, original, result.nextBlock, result.expired, context.nowMs);
  const row = await reload(context, original);
  if (row.status === 'confirmed' && row.published_at_ms === null && 'proof' in result && result.finalized &&
    row.transaction_hash === result.proof.transactionHash && row.block_hash === result.proof.blockHash) {
    const addressSnapshot = JSON.parse(row.address_json) as ProfileAddress;
    await publishDmxRedemption({ db: context.env.COMMERCE_DB, nowMs: context.nowMs, proof: result.proof,
      wallet: row.wallet, addressId: row.address_id, addressSnapshot, requestId: row.request_id,
      createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms });
    await acknowledgeDmxRedemption(context.env.COMMERCE_DB, row, context.nowMs);
    return reload(context, row);
  }
  return row;
}

async function signingState(context: DmxRedemptionContext, wallet: string, ids: string[]) {
  const [head, finalized] = await Promise.all([
    ethereumBlockSnapshot(context, 'latest', { timestamp: true, requireLowercaseHash: true,
      unavailable: () => { throw new EthereumApiError('unavailable', 'Ethereum block time is unavailable.'); } }),
    dmxFinalizedSnapshot(context),
  ]);
  const values = await ethereumCallBatch(context, [encodeCall('quoteSigner()', [], []), encodeCall('redemptionsPaused()', [], []),
    ...ids.map(id => encodeCall('ownerOf(uint256)', ['uint256'], [id]))], head.blockHash);
  const [signer] = decodeReturn(['address'], values[0]);
  const [paused] = decodeReturn(['bool'], values[1]);
  if (paused) throw new EthereumApiError('unavailable', 'DMX redemptions are temporarily paused.');
  if (values.slice(2).some(value => decodeReturn(['address'], value)[0] !== wallet)) {
    throw new EthereumApiError('permission-denied', 'Only your owned DMX cards can be redeemed.');
  }
  const secret = (context.config.chainId === 1 ? context.env.ETHEREUM_TAROT_MAINNET_SIGNER_SECRET
    : context.env.ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET)?.trim();
  let actual: string | undefined;
  try { actual = secret ? ethereumSignerAddress(secret) : undefined; } catch {}
  if (!secret || actual !== signer) throw new EthereumApiError('unavailable', 'DMX redemption signing is unavailable.');
  const now = Math.floor(context.nowMs / 1000);
  const chainTime = head.timestamp;
  const deadline = Math.min(now, chainTime) + 600;
  if (deadline <= now || deadline <= chainTime) throw new EthereumApiError('unavailable', 'Ethereum block time is stale.');
  await verifyDmxFinalizedSnapshot(context, finalized);
  return { secret, deadline, blockNumber: finalized.blockNumber };
}

async function prepareDmxRedemption(context: DmxRedemptionContext, wallet: string,
  input: DmxRedemptionPrepareRequest): Promise<DmxRedemptionPrepareResponse> {
  const ids = [...input.tokenIds].sort((a, b) => Number(a) - Number(b));
  if (new Set(ids).size !== ids.length) throw new EthereumApiError('invalid-argument', 'Choose distinct DMX cards.');
  const db = context.env.COMMERCE_DB;
  const contractAddress = context.config.contractAddress;
  let row = await findDmxRedemptionRequest(db, context.config.chainId, contractAddress, wallet, input.requestId);
  if (row && (row.token_ids_json !== JSON.stringify(ids) || row.address_id !== input.addressId)) {
    throw new EthereumApiError('failed-precondition', 'This request already belongs to a different selection or address.');
  }
  if (row && row.deadline <= Math.floor(context.nowMs / 1000)) row = await reconcileDmxRedemption(context, row);
  if (row && (row.status !== 'prepared' || row.deadline <= Math.floor(context.nowMs / 1000))) {
    throw new EthereumApiError('failed-precondition', row.status === 'failed'
      ? 'This redemption expired. Select your cards to start again.' : 'This redemption is already being processed.',
    { blockingRequestId: row.request_id, expiresAtMs: row.deadline * 1000 });
  }
  const { secret, deadline, blockNumber } = await withEthereumReadProvider(context, selected => signingState(selected, wallet, ids));
  if (!row) {
    const address = await loadEthereumProfileAddress(context.env.OPS_DB, context.config.chainId, wallet, input.addressId, context.signal);
    if (!address?.email) throw new EthereumApiError('failed-precondition', 'Add a shipping address and email before redeeming.');
    const blockers = await blockingDmxRedemptions(db, context.config.chainId, contractAddress, ids);
    for (const blocker of blockers.slice(0, 4)) {
      if (blocker.deadline <= Math.floor(context.nowMs / 1000) && blocker.status !== 'confirmed') await reconcileDmxRedemption(context, blocker);
    }
    for (let attempt = 0; attempt < 8 && !row; attempt++) {
      const orderId = (crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fff_ffff) || 1;
      const [usedResult] = await withEthereumReadProvider(context, selected =>
        ethereumCallBatch(selected, [encodeCall('usedRedemptionOrders(uint256)', ['uint256'], [orderId])]));
      if (decodeReturn(['bool'], usedResult)[0]) continue;
      await insertDmxRedemption(db, { chain_id: context.config.chainId, contract_address: contractAddress, order_id: orderId,
        request_id: input.requestId, wallet, address_id: input.addressId, address_json: JSON.stringify(address), token_ids_json: JSON.stringify(ids),
        deadline, created_block: blockNumber, next_block: blockNumber, status: 'prepared', transaction_hash: null,
        block_number: null, block_hash: null, published_at_ms: null, checked_at_ms: 0, created_at_ms: context.nowMs, updated_at_ms: context.nowMs },
      context.config.dropId);
      row = await findDmxRedemptionRequest(db, context.config.chainId, contractAddress, wallet, input.requestId);
      if (!row) {
        const [blocking] = await blockingDmxRedemptions(db, context.config.chainId, contractAddress, ids);
        if (blocking) throw new EthereumApiError('failed-precondition', 'Some selected cards already have a pending redemption.',
          blocking.wallet === wallet ? { blockingRequestId: blocking.request_id, expiresAtMs: blocking.deadline * 1000 } : undefined);
      }
    }
  }
  if (!row) throw new EthereumApiError('unavailable', 'DMX redemption preparation is unavailable.');
  if (row.wallet !== wallet || row.token_ids_json !== JSON.stringify(ids) || row.address_id !== input.addressId || row.status !== 'prepared') {
    throw new EthereumApiError('failed-precondition', 'This request already belongs to a different redemption.');
  }
  const quote = { orderId: row.order_id, wallet, recipient: wallet, fee: 0 as const, deadline: row.deadline, configId: 0 as const };
  if ((await loadCommerceAuthorityControl(db)).state !== 'd1') throw new EthereumApiError('unavailable', 'Commerce is temporarily paused.');
  const signature = signDigest(secret, dmxRedemptionDigest({ ...quote, chainId: row.chain_id, contractAddress,
    inputCardIds: ids.map(Number), outputCardIds: [] }));
  return { orderId: row.order_id, requestId: row.request_id, expiresAtMs: row.deadline * 1000, quote, signature,
    transaction: { to: contractAddress, chainId: row.chain_id, value: '0x0', data: encodeDmxRedeem(ids.map(Number), [], quote, signature) } };
}

export async function handleDmxRedemptionRequest(request: Request, env: Env, path: string,
  dependencies: { fetch?: typeof fetch; nowMs?: () => number } = {}): Promise<Response> {
  try {
    const route = Object.values(routes).find(candidate => candidate.path === path);
    if (!route || request.method !== route.method) return jsonResponse({ ok: false, error: { code: 'invalid-argument', message: 'Method not allowed.' } }, 405);
    ethereumRequestOrigin(request);
    if (route.method === 'POST' && request.headers.get('X-Mons-CSRF') !== '1') throw new EthereumApiError('permission-denied', 'Invalid Ethereum request.');
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]);
    const body = await redemptionRequest(request, path, signal);
    const context = dmxRedemptionContext(env, body.chainId, signal, dependencies.fetch, dependencies.nowMs?.());
    const session = await verifyEthereumSession(request, context);
    await limitEthereumRequest(request, context, `dmx-redemption:${session.wallet}`, env.STAFF_AUTH_SESSION_RATE_LIMITER);
    const authority = await loadCommerceAuthorityControl(env.COMMERCE_DB);
    if (authority.state !== 'd1') throw new EthereumApiError('unavailable', 'Commerce is temporarily paused.');
    if ('tokenIds' in body) {
      const result = await prepareDmxRedemption(context, session.wallet, body);
      return apiResponse(routes.prepare, { ...body, wallet: session.wallet, collectionAddress: context.config.contractAddress }, result);
    }
    const row = 'orderId' in body ? await findDmxRedemption(env.COMMERCE_DB, body.chainId, context.config.contractAddress, body.orderId)
      : await findDmxRedemptionRequest(env.COMMERCE_DB, body.chainId, context.config.contractAddress, session.wallet, body.requestId);
    if (!row || row.wallet !== session.wallet) throw new EthereumApiError('not-found', 'DMX redemption not found.');
    const current = await reconcileDmxRedemption(context, row, 'transactionHash' in body ? body.transactionHash.toLowerCase() : undefined);
    const tokenIds = dmxRedemptionTokenIds(row);
    return 'orderId' in body
      ? apiResponse(routes.confirm, { ...body, requestId: row.request_id, tokenIds }, status(current))
      : apiResponse(routes.status, { ...body, tokenIds }, status(current));
  } catch (error) {
    if (request.signal.aborted) throw request.signal.reason;
    return ethereumErrorResponse(ethereumProviderApiError(error));
  }
}
