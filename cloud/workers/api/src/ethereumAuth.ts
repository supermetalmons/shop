import { z } from 'zod';
import { ethereumProfileRoutes as routes } from '../../../../shared/api/ethereumProfile.js';
import { ETHEREUM_AUTH_CHALLENGE_TTL_MS, ethereumSignInMessage } from '../../../../shared/ethereum/signIn.js';
import { ETHEREUM_SESSION_HEADER, isEthereumAuthScope, type EthereumAuthScope } from '../../../../shared/ethereum/api.js';
import { DMX_MAINNET_COLLECTION } from '../../../../shared/ethereum/dmxSale.js';
import { EthereumApiError, readEthereumBody } from './ethereumError.js';
import { ethereumAddress, ethereumConfig, type EthereumContext, type EthereumRequestContext } from './ethereumRuntime.js';
import { verifyEthereumPersonalSignature } from './ethereumPersonalSignature.js';
import { isAllowedProfileOrigin } from './profileReadSupport.js';
import { matchesSha256Hex, randomSessionSecret, sha256Hex } from './sessionSecrets.js';
import { cleanupExpiredOpsRecords, type DueOpsExpiryTables } from './opsExpiryCleanup.js';
import { validatedResult } from './httpResponse.js';

const SESSION_TTL_MS = 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^mons_eth_v1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

type Challenge = {
  challenge_id: string;
  wallet: string;
  chain_id: number;
  drop_id: string;
  origin: string;
  message: string;
  expires_at_ms: number;
  consumed_at_ms: number | null;
};

export type EthereumSession = {
  session_id: string;
  wallet: string;
  chain_id: number;
  drop_id: string;
  origin: string;
  secret_hash: string;
  expires_at_ms: number;
};

export function ethereumRequestOrigin(request: Request, isAllowedOrigin = isAllowedProfileOrigin): string {
  const origin = request.headers.get('Origin') || (request.method === 'GET'
    ? new URL(request.headers.get('Referer') || request.url).origin
    : '');
  if (!origin || !isAllowedOrigin(origin)) throw new EthereumApiError('permission-denied', 'Origin is not allowed.');
  return origin;
}

export async function limitEthereumRequest(request: Request, context: Pick<EthereumContext, 'signal'>, operation: string, limiter: RateLimit,
  isAllowedOrigin = isAllowedProfileOrigin): Promise<void> {
  const origin = ethereumRequestOrigin(request, isAllowedOrigin);
  const ip = request.headers.get('CF-Connecting-IP') || (['localhost', '127.0.0.1'].includes(new URL(origin).hostname) ? 'local' : '');
  if (!ip) throw new EthereumApiError('unavailable', 'Ethereum verification is temporarily unavailable.');
  const key = await sha256Hex(`ethereum:${operation}:${origin}:${ip}`);
  if (!(await limiter.limit({ key })).success) throw new EthereumApiError('resource-exhausted', 'Too many requests. Try again later.');
  context.signal.throwIfAborted();
}

function resolveEthereumAuthScope(context: Pick<EthereumRequestContext, 'env'>, input: { chainId: number; dropId: string }) {
  if (!isEthereumAuthScope(input)) throw new EthereumApiError('invalid-argument', 'Unsupported Ethereum collection or network.');
  if (input.dropId === '111k_devnet') {
    const config = ethereumConfig(context.env);
    if (input.chainId !== config.chainId) throw new EthereumApiError('invalid-argument', 'Connect to the collection test network.');
    return config;
  }
  const contractAddress = ethereumAddress(input.chainId === 1
    ? context.env.ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS : context.env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS);
  if (input.chainId === 1 && contractAddress !== DMX_MAINNET_COLLECTION) {
    throw new EthereumApiError('failed-precondition', 'DMX mainnet collection does not match its release.');
  }
  return { ...input, contractAddress, enabled: true };
}

export async function readEthereumSession(request: Request, context: Pick<EthereumRequestContext, 'env' | 'nowMs'>): Promise<EthereumSession> {
  const token = TOKEN.exec(request.headers.get(ETHEREUM_SESSION_HEADER) || '');
  if (!token) throw new EthereumApiError('unauthenticated', 'Verify your Ethereum wallet to continue.');
  const row = await context.env.OPS_DB.prepare('SELECT * FROM ethereum_auth_sessions WHERE session_id = ?')
    .bind(token[1]).first<EthereumSession>();
  if (!row || row.origin !== ethereumRequestOrigin(request) || row.expires_at_ms <= context.nowMs || !await matchesSha256Hex(token[2], row.secret_hash)) {
    throw new EthereumApiError('unauthenticated', 'Verify your Ethereum wallet to continue.');
  }
  try { resolveEthereumAuthScope(context, { chainId: row.chain_id, dropId: row.drop_id }); }
  catch { throw new EthereumApiError('unauthenticated', 'Verify your Ethereum wallet to continue.'); }
  return row;
}

export async function verifyEthereumSession(request: Request,
  context: Pick<EthereumRequestContext, 'env' | 'nowMs'> & { config: EthereumAuthScope }): Promise<EthereumSession> {
  const row = await readEthereumSession(request, context);
  if (row.chain_id !== context.config.chainId || row.drop_id !== context.config.dropId) {
    throw new EthereumApiError('unauthenticated', 'Verify your Ethereum wallet to continue.');
  }
  return row;
}

export async function ethereumAuth(request: Request, context: EthereumRequestContext, path: string) {
  const origin = ethereumRequestOrigin(request);
  if (path === routes.authChallenge.path) {
    const body = await readEthereumBody(request, context.signal, z.object({
      dropId: z.enum(['111k_devnet', 'divination_machina_x_testnet', 'divination_machina_x']), address: z.string(), chainId: z.number().int(),
    }).strict());
    resolveEthereumAuthScope(context, body);
    const wallet = ethereumAddress(body.address);
    await limitEthereumRequest(request, context, 'challenge', context.env.STAFF_AUTH_CHALLENGE_RATE_LIMITER);
    const challengeId = crypto.randomUUID();
    const message = ethereumSignInMessage({ wallet, chainId: body.chainId, dropId: body.dropId, origin, challengeId, nowMs: context.nowMs });
    await context.env.OPS_DB.prepare(`INSERT INTO ethereum_auth_challenges
      (challenge_id, wallet, chain_id, drop_id, origin, message, issued_at_ms, expires_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(challengeId, wallet, body.chainId, body.dropId, origin,
      message, context.nowMs, context.nowMs + ETHEREUM_AUTH_CHALLENGE_TTL_MS).run();
    return validatedResult(routes.authChallenge, body, { challengeId, message, expiresAtMs: context.nowMs + ETHEREUM_AUTH_CHALLENGE_TTL_MS });
  }
  if (path === routes.authVerify.path) {
    const body = await readEthereumBody(request, context.signal, z.object({
      challengeId: z.string().regex(UUID), signature: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).max(8194),
    }).strict());
    await limitEthereumRequest(request, context, 'verify', context.env.STAFF_AUTH_SESSION_RATE_LIMITER);
    const challenge = await context.env.OPS_DB.prepare('SELECT * FROM ethereum_auth_challenges WHERE challenge_id = ?')
      .bind(body.challengeId).first<Challenge>();
    if (!challenge || challenge.origin !== origin || challenge.consumed_at_ms !== null || challenge.expires_at_ms <= context.nowMs) {
      throw new EthereumApiError('failed-precondition', 'This sign-in request expired or was already used.');
    }
    const config = resolveEthereumAuthScope(context, { chainId: challenge.chain_id, dropId: challenge.drop_id });
    if (!await verifyEthereumPersonalSignature({ ...context, config }, challenge.wallet, challenge.message, body.signature)) {
      throw new EthereumApiError('unauthenticated', 'The signature does not match this wallet.');
    }
    const sessionId = crypto.randomUUID();
    const secret = randomSessionSecret();
    const secretHash = await sha256Hex(secret);
    const expiresAtMs = context.nowMs + SESSION_TTL_MS;
    const results = await context.env.OPS_DB.batch([
      context.env.OPS_DB.prepare(`INSERT INTO ethereum_auth_sessions
        (session_id, challenge_id, secret_hash, wallet, chain_id, drop_id, origin, created_at_ms, expires_at_ms)
        SELECT ?, challenge_id, ?, wallet, chain_id, drop_id, origin, ?, ? FROM ethereum_auth_challenges
        WHERE challenge_id = ? AND consumed_at_ms IS NULL AND expires_at_ms > ?`)
        .bind(sessionId, secretHash, context.nowMs, expiresAtMs, body.challengeId, context.nowMs),
      context.env.OPS_DB.prepare(`UPDATE ethereum_auth_challenges SET consumed_at_ms = ?
        WHERE challenge_id = ? AND consumed_at_ms IS NULL AND expires_at_ms > ?`)
        .bind(context.nowMs, body.challengeId, context.nowMs),
    ]);
    if (results.some((result) => result.meta.changes !== 1)) throw new EthereumApiError('failed-precondition', 'This sign-in request was already used.');
    return validatedResult(routes.authVerify, body, { token: `mons_eth_v1.${sessionId}.${secret}`, address: challenge.wallet,
      chainId: challenge.chain_id, dropId: config.dropId, expiresAtMs });
  }
  const body = await readEthereumBody(request, context.signal, z.object({}).strict());
  const session = await readEthereumSession(request, context);
  await context.env.OPS_DB.prepare('DELETE FROM ethereum_auth_sessions WHERE session_id = ?').bind(session.session_id).run();
  return validatedResult(routes.authLogout, body, { ok: true });
}

export async function cleanupEthereumAuth(db: D1Database, nowMs: number, due?: DueOpsExpiryTables): Promise<{
  sessionsDeleted: number; challengesDeleted: number; limitReached: boolean; hasMore: boolean;
}> {
  const { deletedCounts: [sessionsDeleted, challengesDeleted], limitReached, hasMore } =
    await cleanupExpiredOpsRecords(db, ['ethereumAuthSessions', 'ethereumAuthChallenges'], nowMs, due);
  return { sessionsDeleted, challengesDeleted, limitReached, hasMore };
}
