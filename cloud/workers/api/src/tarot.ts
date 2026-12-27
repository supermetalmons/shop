import { isIP } from 'node:net';
import { z } from 'zod';
import { tarotRoutes } from '../../../../shared/api/tarot.js';
import { DMX_CLAIM_FENCE } from '../../../../shared/ethereum/dmxSepoliaClaimFence.js';
import {
  TAROT_MAX_CARDS, tarotReceiptTokenId,
  type TarotBackendClaim, type TarotClaimRequest, type TarotClaimResponse, type TarotStatus, type TarotStatusRequest,
} from '../../../../shared/ethereum/tarot.js';
import { ethereumRequestOrigin } from './ethereumAuth.js';
import { EthereumApiError, ethereumErrorResponse, readEthereumBody } from './ethereumError.js';
import { ethereumProviderApiError, RpcProviderError } from './ethereumProvider.js';
import { ProviderBudgetUnavailable } from './ethereumProviderBudget.js';
import { ethereumAddress, ethereumTransactionHash } from './ethereumRuntime.js';
import { apiResponse, jsonResponse } from './httpResponse.js';
import { sha256Hex } from './sessionSecrets.js';
import {
  confirmTarotClaim, createTarotAuthorization, requireClaimSigningAllowed, requireTarotCode, tarotConfig, tarotFinalizedState, tarotSigner, tarotState,
  type TarotContext, type TarotEnvironment,
} from './tarotClaimSupport.js';
import { resolveTarotRecipient } from './tarotClaimChain.js';
import { retryableTarotMintError, tarotClaimRelayerName } from './tarotClaimRelayer.js';
import type { TarotClaimRejection } from './tarotClaimRejection.js';
import { passkeyNetwork } from '../../../../shared/passkeySafe.js';

export type { TarotEnvironment } from './tarotClaimSupport.js';

const requestSchema = z.object({
  tokenId: z.number().int().min(1).max(TAROT_MAX_CARDS), testnet: z.boolean().default(false),
  code: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
}).strict();

async function limitTarotRequest(request: Request, signal: AbortSignal, operation: 'access' | 'confirm' | 'observe', limiter: RateLimit): Promise<void> {
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip || !isIP(ip)) throw new EthereumApiError('unavailable', 'Tarot Cards are temporarily unavailable.');
  const key = await sha256Hex(`tarot:${operation}:${ip.toLowerCase()}`);
  if (!(await limiter.limit({ key })).success) throw new EthereumApiError('resource-exhausted', 'Too many requests. Try again later.');
  signal.throwIfAborted();
}

function relayer(context: TarotContext) {
  return context.env.TAROT_CLAIM_RELAYER?.getByName(tarotClaimRelayerName(context.config.chainId));
}

function scope(context: TarotContext, tokenId: number) {
  return { chainId: context.config.testnet ? 11155111 as const : 1 as const,
    contractAddress: context.config.contractAddress!, tokenId };
}

function activeClaim(claim: TarotBackendClaim | null | undefined): boolean {
  return !!claim && (claim.state !== 'failed' || claim.transactionHash !== null && claim.finalized !== true);
}

async function status(context: TarotContext, {tokenId, requestId, includeFinalized, includeSaleFence}: TarotStatusRequest): Promise<TarotStatus> {
  const sender = relayer(context);
  const input = scope(context, tokenId);
  let readiness: Promise<TarotStatus['saleFence']> | undefined;
  if (includeSaleFence) {
    if (input.chainId !== DMX_CLAIM_FENCE.chainId || input.contractAddress !== DMX_CLAIM_FENCE.collection || !sender?.saleFenceReadiness) {
      throw new EthereumApiError('unavailable', 'The Sepolia signing fence is unavailable.');
    }
    await requireClaimSigningAllowed(context, tokenId);
    readiness = sender.saleFenceReadiness(input);
  }
  const [current, backendClaim, finalizedState, saleFence] = await Promise.all([
    tarotState(context, tokenId, true), sender?.status({ ...input, ...(requestId ? { requestId } : {}) }) ?? null,
    includeFinalized ? tarotFinalizedState(context, tokenId) : undefined,
    readiness,
  ]);
  const signer = tarotSigner(context);
  return { config: { ...context.config, enabled: context.config.enabled && !current.mintingPaused && signer?.address === current.signer },
    ...((context.config.testnet ? context.env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED : context.env.ETHEREUM_MAINNET_PASSKEYS_ENABLED) === 'true' &&
      (context.config.testnet ? context.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED : context.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED) === 'true' && sender ? { passkeyEnabled: true } : {}),
    tokenId, receiptTokenId: tarotReceiptTokenId(tokenId), claimed: current.claimed,
    observedBlock: current.blockNumber, observedTimestamp: current.timestamp, blockHash: current.blockHash,
    ...(finalizedState ? { finalizedState } : {}), ...(saleFence ? {saleFence} : {}),
    ...(context.env.TAROT_CLAIM_RELAYER ? { backendClaim } : {}) };
}

async function requireMintDestination(context: TarotContext, tokenId: number, recipient: string, passkey?: {requestId: string; codeHash: string}) {
  const db = context.env.OPS_DB;
  const network = passkeyNetwork(context.config.testnet ? 11155111 : 1);
  if (!passkey && await db.prepare('SELECT 1 FROM passkey_wallets WHERE network = ? AND address = ?').bind(network, recipient).first()) {
    throw new EthereumApiError('invalid-argument', 'Use Claim with a passkey to send these NFTs to a Mons wallet.', {field:'recipient'});
  }
  const reserved = await db.prepare(`SELECT wallet, request_id, pending_code_hash FROM passkey_nfc_claims WHERE network = ?
    AND collection = ? AND token_id = ? AND pending_code_hash IS NOT NULL`)
    .bind(network, context.config.contractAddress, tokenId).first<{wallet:string; request_id:string; pending_code_hash:string}>();
  if (passkey) {
    if (reserved?.wallet !== recipient || reserved.request_id !== passkey.requestId || reserved.pending_code_hash !== passkey.codeHash) {
      throw new EthereumApiError('failed-precondition', 'This NFC claim reservation has changed.');
    }
  } else if (reserved) throw new EthereumApiError('failed-precondition', 'This NFC claim is already queued for a passkey wallet.');
}

async function prepare(context: TarotContext, tokenId: number, wallet: string) {
  const key = await sha256Hex(`tarot:prepare:${context.config.chainId}:${context.config.contractAddress}:${tokenId}:${wallet}`);
  if (!(await context.env.TAROT_PREPARE_RATE_LIMITER.limit({ key })).success) {
    throw new EthereumApiError('resource-exhausted', 'Too many requests. Try again later.');
  }
  if (activeClaim(await relayer(context)?.status(scope(context, tokenId)))) {
    throw new EthereumApiError('failed-precondition', 'This card already has a backend claim.');
  }
  const authorization = await createTarotAuthorization(context, tokenId, wallet);
  await requireMintDestination(context, tokenId, wallet);
  const sender = relayer(context);
  if (!sender?.releaseDirectAuthorization) throw new EthereumApiError('unavailable', 'Wallet claiming is temporarily unavailable.');
  if (!await sender.releaseDirectAuthorization(scope(context, tokenId), authorization.deadline)) {
    throw new EthereumApiError('failed-precondition', 'This card cannot receive a wallet authorization right now.');
  }
  return authorization;
}

export async function claim(context: TarotContext, request: Pick<TarotClaimRequest, 'requestId' | 'tokenId' | 'recipient'>, codeHash: string, destination: 'external' | 'passkey' = 'external'): Promise<TarotClaimResponse> {
  const sender = relayer(context);
  if (!sender) throw new EthereumApiError('unavailable', 'Backend claiming is temporarily unavailable.');
  const input = scope(context, request.tokenId);
  const prior = await sender.status({ ...input, requestId: request.requestId });
  const current = prior ?? await sender.status(input);
  const result = (outcome: TarotBackendClaim | TarotClaimRejection): TarotClaimResponse => {
    if ('rejection' in outcome) {
      const failure = outcome.rejection;
      throw new EthereumApiError(failure.code, failure.message, {
        ...(failure.details && typeof failure.details === 'object' ? failure.details : {}), claimAccepted: false,
      });
    }
    return { tokenId: request.tokenId, receiptTokenId: tarotReceiptTokenId(request.tokenId), backendClaim: outcome };
  };
  if (prior || activeClaim(current)) return result((prior ?? current)!);
  let recipient: string;
  try {
    await requireClaimSigningAllowed(context, request.tokenId);
    const enabled = context.config.testnet ? context.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED
      : context.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED;
    if (enabled !== 'true' || !context.config.enabled) {
      throw new EthereumApiError('unavailable', 'Backend claiming is temporarily unavailable.');
    }
    const key = await sha256Hex(`tarot:sponsored:${input.chainId}:${input.contractAddress}:${input.tokenId}`);
    if (!(await context.env.TAROT_PREPARE_RATE_LIMITER.limit({ key })).success) {
      throw new EthereumApiError('resource-exhausted', 'Too many requests. Try again later.');
    }
    recipient = await resolveTarotRecipient(context.env, request.recipient, context.signal, { fetch: context.fetch });
    await requireMintDestination(context, request.tokenId, recipient, destination === 'passkey' ? {requestId: request.requestId, codeHash} : undefined);
    context.signal.throwIfAborted();
  } catch (error) {
    const failure = error instanceof EthereumApiError ? error : ethereumProviderApiError(error);
    if (destination === 'passkey' && retryableTarotMintError(failure)) throw failure;
    return result(await sender.reject({ ...input, requestId: request.requestId, codeHash,
      ...(destination === 'passkey' ? {passkeyWallet:request.recipient} : {}),
      failure: { code: failure.code, message: failure.message, ...(failure.details === undefined ? {} : { details: failure.details }) } }));
  }
  return result(await sender.claim({ ...input, requestId: request.requestId, recipient, codeHash,
    ...(destination === 'passkey' ? {passkey:true} : {}) }));
}

export async function handleTarotRequest(request: Request, env: TarotEnvironment, path: string, dependencies: {
  nowMs?: () => number; fetch?: typeof fetch;
} = {}): Promise<Response> {
  try {
    const route = Object.values(tarotRoutes).find(route => route.path === path);
    if (!route) throw new EthereumApiError('not-found', 'Unknown Tarot Cards request.');
    if (request.method !== route.method) return jsonResponse({ ok: false, error: { code: 'invalid-argument', message: 'Method not allowed.' } }, 405,
      { headers: { Allow: 'POST, OPTIONS' } });
    ethereumRequestOrigin(request);
    if (request.headers.get('X-Mons-CSRF') !== '1') throw new EthereumApiError('permission-denied', 'Invalid Tarot Cards request.');
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(route.timeoutMs)]);
    const confirmation = route === tarotRoutes.confirm;
    const schema = route === tarotRoutes.status ? requestSchema.extend({
      requestId: z.uuidv4().optional(), includeFinalized: z.boolean().optional(), background: z.boolean().optional(), includeSaleFence: z.boolean().optional(),
    }).strict() : confirmation
      ? requestSchema.extend({ wallet: z.string(), transactionHash: z.string(), includeFinalized: z.boolean().optional() }).strict()
      : route === tarotRoutes.claim ? requestSchema.extend({
        recipient: z.string().trim().min(1).max(255), requestId: z.uuidv4(),
      }).strict() : requestSchema.extend({ wallet: z.string() }).strict();
    const body = await readEthereumBody<z.infer<typeof schema>>(request, signal, schema).catch(async error => {
      await limitTarotRequest(request, signal, confirmation ? 'confirm' : 'access',
        confirmation ? env.TAROT_CONFIRM_IP_RATE_LIMITER : env.TAROT_ACCESS_IP_RATE_LIMITER);
      throw error;
    });
    const observation = route === tarotRoutes.status &&
      ('background' in body && body.background === true || 'includeFinalized' in body && body.includeFinalized === true);
    await limitTarotRequest(request, signal, confirmation ? 'confirm' : observation ? 'observe' : 'access',
      confirmation || observation ? env.TAROT_CONFIRM_IP_RATE_LIMITER : env.TAROT_ACCESS_IP_RATE_LIMITER);
    const wallet = 'wallet' in body ? ethereumAddress(body.wallet) : null;
    const config = tarotConfig(env, body.testnet);
    const context: TarotContext = { env, config, signal, nowMs: (dependencies.nowMs || Date.now)(),
      fetch: dependencies.fetch || ((input, init) => fetch(input, init)) };
    const codeHash = await requireTarotCode(context, body.tokenId, body.code);
    if ('recipient' in body) return apiResponse(tarotRoutes.claim, body, await claim(context, body, codeHash));
    if (!wallet) return apiResponse(tarotRoutes.status, body, await status(context, body));
    if ('transactionHash' in body) {
      const transactionHash = ethereumTransactionHash(body.transactionHash);
      const includeFinalized = 'includeFinalized' in body && body.includeFinalized === true;
      return apiResponse(tarotRoutes.confirm, { ...body, wallet, transactionHash, includeFinalized },
        await confirmTarotClaim(context, body.tokenId, wallet, transactionHash, { includeFinalized }));
    }
    return apiResponse(tarotRoutes.prepare, { ...body, wallet, contractAddress: config.contractAddress, nowMs: context.nowMs },
      await prepare(context, body.tokenId, wallet));
  } catch (error) {
    if (request.signal.aborted) throw request.signal.reason;
    if (error instanceof RpcProviderError || error instanceof ProviderBudgetUnavailable) return ethereumErrorResponse(ethereumProviderApiError(error));
    if (!(error instanceof EthereumApiError)) console.error({ event: 'tarot_request_failed', path,
      errorName: error instanceof Error ? error.name : 'UnknownError' });
    return ethereumErrorResponse(error);
  }
}
