import { isIP } from 'node:net';
import { z } from 'zod';
import { tarotPasskeyRoutes } from '../../../../shared/api/tarot.js';
import { TAROT_MAX_CARDS } from '../../../../shared/ethereum/tarot.js';
import { EthereumApiError, ethereumErrorResponse, readEthereumBody } from './ethereumError.js';
import { ethereumAddress } from './ethereumRuntime.js';
import { RpcProviderError, ethereumProviderApiError } from './ethereumProvider.js';
import { ProviderBudgetUnavailable } from './ethereumProviderBudget.js';
import { apiResponse, jsonResponse } from './httpResponse.js';
import { sha256Hex } from './sessionSecrets.js';
import { tarotConfig } from './tarotClaimSupport.js';
import { trackProviderFetch } from './providerMetrics.js';
import { exactRoute, type WorkerRouteContext } from './workerRoutes/support.js';
import { requirePasskeysEnabled } from './passkeySupport.js';
import {
  loginOptions, loginVerify, logout, PASSKEY_ORIGIN, provisionWallet, registerOptions, registerVerify, sessionIdentity, sessionSummary,
} from './passkeyAuth.js';
import { claimToWallet, readClaimOperation, submitClaimOperation, finishTransfer, inventory, newAccountClaim, openTransfers, prepareTransfer, requireExpectedWallet, validAsset } from './passkeyWallet.js';

const empty = z.object({}).strict();
const id = z.uuidv4();
const bytes = z.string().min(1).max(16384).regex(/^[A-Za-z0-9_-]+$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const chain = z.union([z.literal(1), z.literal(11155111)]);
const nfc = z.object({ testnet: z.boolean(), expectedCollection: addr, code: id, tokenId: z.int().min(1).max(TAROT_MAX_CARDS) }).strict();
const publicCredential = z.object({
  id: bytes.max(2048), rawId: bytes.max(2048), type: z.literal('public-key'),
  clientExtensionResults: z.record(z.string(), z.unknown()),
}).passthrough();
const registration = z.object({ challengeId: id, response: publicCredential.extend({
  response: z.object({ clientDataJSON: bytes, attestationObject: bytes }).passthrough(),
}) }).strict();
const authentication = z.object({ challengeId: id, response: publicCredential.extend({
  response: z.object({ clientDataJSON: bytes, signature: bytes, authenticatorData: bytes, userHandle: bytes.nullish() })
    .transform(({ userHandle, ...assertion }) => ({ ...assertion, ...(userHandle ? { userHandle } : {}) })),
}) }).strict();

type PasskeyPolicy = Readonly<{
  route?: (typeof tarotPasskeyRoutes)[keyof typeof tarotPasskeyRoutes];
  rateLimit: 'read' | 'write';
  networkSource: 'chainId' | 'testnet';
  requiresSponsor: boolean;
  commerceMutation: boolean;
  claimIntake: 'none' | 'opt-in' | 'always';
}>;

const walletRead = {
  rateLimit: 'read', networkSource: 'chainId', requiresSponsor: false, commerceMutation: false, claimIntake: 'none',
} as const;
const walletWrite = { ...walletRead, rateLimit: 'write' } as const;
const sponsored = { ...walletWrite, requiresSponsor: true } as const;
const nfcRequest = { ...sponsored, networkSource: 'testnet' } as const;

const policies = {
  'register/options': nfcRequest,
  'register/verify': sponsored,
  'login/options': walletWrite,
  'login/verify': walletWrite,
  session: walletRead,
  logout: walletWrite,
  'wallet/provision': sponsored,
  claim: { ...nfcRequest, route: tarotPasskeyRoutes.claim, commerceMutation: true, claimIntake: 'opt-in' },
  'claim/submit': { ...nfcRequest, route: tarotPasskeyRoutes.submit, commerceMutation: true, claimIntake: 'always' },
  'claim/status': { ...walletRead, route: tarotPasskeyRoutes.status },
  inventory: walletRead,
  'transfer/open': walletRead,
  'transfer/prepare': sponsored,
  'transfer/submit': { ...walletWrite, commerceMutation: true },
  'transfer/status': { ...walletRead, commerceMutation: true },
} satisfies Record<string, PasskeyPolicy>;
type Action = keyof typeof policies;

function claimIntake(request: Request, mode: PasskeyPolicy['claimIntake']) {
  if (mode === 'always' || (mode === 'opt-in' && request.headers.get('X-Mons-Claim-Intake') === '1')) {
    return { claimAccepted: false, requestNotDispatched: true };
  }
}

function requirePinnedCollection(expected: string, active: string | null) {
  if (expected.toLowerCase() !== active) {
    throw new EthereumApiError('failed-precondition', 'The NFC collection changed. Reopen the card to continue.', {
      kind: 'passkey-collection-changed', claimAccepted: false, requestNotDispatched: true,
    });
  }
}

export async function handlePasskeyRequest({ request, env, dependencies, metrics, defer }: WorkerRouteContext, action: Action): Promise<Response> {
  const policy: PasskeyPolicy = policies[action];
  let intake = claimIntake(request, policy.claimIntake);
  try {
    if (request.method !== (policy.route?.method ?? 'POST')) return jsonResponse({ ok: false, error: { code: 'invalid-argument', message: 'Method not allowed.', details: intake } },
      405, { headers: { Allow: 'POST' } });
    if (request.headers.get('Origin') !== PASSKEY_ORIGIN || request.headers.get('X-Mons-CSRF') !== '1') {
      throw new EthereumApiError('permission-denied', 'Open mons.shop to use your passkey.');
    }
    const ip = request.headers.get('CF-Connecting-IP');
    if (!ip || !isIP(ip)) throw new EthereumApiError('unavailable', 'Passkey service is unavailable.');
    const limiter = policy.rateLimit === 'read' ? env.TAROT_CONFIRM_IP_RATE_LIMITER : env.TAROT_ACCESS_IP_RATE_LIMITER;
    if (!(await limiter.limit({ key: await sha256Hex(`passkeys:${policy.rateLimit}:${ip.toLowerCase()}`) })).success) {
      throw new EthereumApiError('resource-exhausted', 'Too many requests. Try again later.');
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(policy.route?.timeoutMs ?? 30_000)]);
    const {chainId: selectedChain, ...payload} = await readEthereumBody(request, signal, z.object({chainId:chain.optional()}).passthrough());
    const chainId = policy.networkSource === 'testnet' ? payload.testnet === false ? 1 : 11155111 : selectedChain ?? 11155111;
    if (selectedChain !== undefined && selectedChain !== chainId) {
      throw new EthereumApiError('invalid-argument', 'The claim network does not match the selected wallet.');
    }
    const body = async <T>(schema: z.ZodType<T>): Promise<T> => {
      const parsed = schema.safeParse(payload);
      if (!parsed.success) throw new EthereumApiError('invalid-argument', 'Invalid Ethereum request.');
      return parsed.data;
    };
    if (policy.requiresSponsor) {
      requirePasskeysEnabled(env, chainId);
      if (!env.PASSKEY_SAFE_SPONSOR) throw new EthereumApiError('unavailable', 'Passkey wallets are temporarily unavailable.');
    }
    if (action === 'session') {
      await body(empty);
      return jsonResponse(await sessionSummary(request, env, Date.now(), chainId), 200);
    }
    if (action === 'logout') {
      const {expectedWallet,expectedCredentialId} = await body(z.object({expectedWallet: addr.optional(),expectedCredentialId:bytes.max(2048).optional()}).strict());
      return await logout(request, env, expectedWallet, chainId, expectedCredentialId);
    }
    if (action === 'wallet/provision') {
      const {expectedCredentialId} = await body(z.object({expectedCredentialId:bytes.max(2048).optional()}).strict());
      return jsonResponse(await provisionWallet(request, env, Date.now(), chainId, expectedCredentialId), 200);
    }
    if (action === 'claim/status') {
      const row = await sessionIdentity(request, env, Date.now(), chainId);
      const input = await body(z.object({ operationId:id, tokenId:z.int().min(1).max(TAROT_MAX_CARDS),
        expectedCollection:addr, expectedWallet:addr }).strict());
      requireExpectedWallet(row, input.expectedWallet);
      return apiResponse(tarotPasskeyRoutes.status, { ...input, chainId }, await readClaimOperation(env, row.address, input, chainId));
    }
    const context = { env, nowMs: Date.now(), signal, config: tarotConfig(env, chainId === 11155111),
      fetch: trackProviderFetch(dependencies.providerFetch, metrics) };
    switch (action) {
      case 'register/options': {
        const input = await body(nfc);
        requirePinnedCollection(input.expectedCollection, context.config.contractAddress);
        await newAccountClaim(context, input);
        return jsonResponse(await registerOptions(env, context.nowMs, chainId), 200);
      }
      case 'login/options': {
        const { credentialId, expectedWallet } = await body(z.object({ credentialId: bytes.max(2048).optional(), expectedWallet: addr.optional() }).strict());
        return jsonResponse(await loginOptions(env, credentialId, context.nowMs, expectedWallet, chainId), 200);
      }
      case 'register/verify': {
        const input = await body(registration);
        return jsonResponse(await registerVerify(env, input.challengeId, input.response, context.nowMs, chainId), 200);
      }
      case 'login/verify': {
        const input = await body(authentication.extend({expectedWallet:addr.optional()}));
        return await loginVerify(env, input.challengeId, input.response, context.nowMs, input.expectedWallet, chainId);
      }
    }
    const row = await sessionIdentity(request, env, context.nowMs, chainId);
    switch (action) {
      case 'claim':
      case 'claim/submit': {
        const input = await body(nfc.extend({ requestId: id, expectedWallet: addr }).strict());
        requireExpectedWallet(row, input.expectedWallet);
        requirePinnedCollection(input.expectedCollection, context.config.contractAddress);
        const { code, tokenId, testnet, requestId } = input;
        intake = undefined;
        if (action === 'claim/submit') {
          const operation = await submitClaimOperation(context, row, {code, tokenId, testnet, requestId}, defer);
          return apiResponse(tarotPasskeyRoutes.submit, { ...input, chainId }, operation, operation.state === 'queued' ? 202 : 200);
        }
        return apiResponse(tarotPasskeyRoutes.claim, { ...input, chainId }, await claimToWallet(context, row, { code, tokenId, testnet, requestId }));
      }
      case 'inventory': {
        const filter = await body(z.union([
          z.object({ allCollections: z.literal(true), expectedWallet: addr.optional(),
            cursor: z.object({collection: addr, tokenId: z.int().min(1).max(TAROT_MAX_CARDS)}).strict().optional() }).strict(),
          z.object({ allCollections: z.literal(false).optional(), expectedWallet: addr.optional(),
            cursor: z.int().min(0).max(TAROT_MAX_CARDS).optional() }).strict(),
        ]));
        if (filter.expectedWallet) requireExpectedWallet(row, filter.expectedWallet);
        return jsonResponse(await inventory(context, row, filter), 200);
      }
      case 'transfer/open': {
        const input = await body(z.object({ expectedWallet: addr, cursor: id.optional() }).strict());
        requireExpectedWallet(row, input.expectedWallet);
        return jsonResponse(await openTransfers(context.env.OPS_DB, row, input.cursor), 200);
      }
      case 'transfer/prepare': {
        const input = await body(z.object({ expectedWallet: addr, recipient: addr, tokenId: z.int().refine(validAsset), collection: addr.optional(),
          digestVersion: z.literal(2).optional(), reviewVersion: z.literal(2).optional(), replacingOperationId: id.optional(),
          approvalReview: z.object({nonce: z.string().regex(/^(?:0|[1-9][0-9]{0,76})$/), digest: z.string().regex(/^0x[0-9a-f]{64}$/)}).strict().optional() }).strict());
        if (input.digestVersion !== 2 || input.reviewVersion !== 2) throw new EthereumApiError('failed-precondition', 'Refresh the wallet to prepare a new transfer.');
        requireExpectedWallet(row, input.expectedWallet);
        return jsonResponse(await prepareTransfer(context, row, input.tokenId, ethereumAddress(input.recipient),
          input.collection?.toLowerCase(), input.approvalReview, input.replacingOperationId), 200);
      }
      case 'transfer/submit': {
        const input = await body(authentication.extend({ expectedWallet: addr.optional() }));
        return jsonResponse(await finishTransfer(context, row, input.challengeId, input.response, input.expectedWallet), 200);
      }
      case 'transfer/status': {
        const { operationId, expectedWallet } = await body(z.object({ operationId: id, expectedWallet: addr.optional() }).strict());
        return jsonResponse(await finishTransfer(context, row, operationId, undefined, expectedWallet), 200);
      }
    }
  } catch (error) {
    if (request.signal.aborted) throw request.signal.reason;
    const cause = error instanceof RpcProviderError || error instanceof ProviderBudgetUnavailable ? ethereumProviderApiError(error) : error;
    if (!intake) return ethereumErrorResponse(cause);
    const failure = cause instanceof EthereumApiError ? cause : new EthereumApiError('unavailable', 'Passkey service is unavailable.');
    const details = failure.details && typeof failure.details === 'object' ? failure.details : {};
    return ethereumErrorResponse(new EthereumApiError(failure.code, failure.message, {
      ...details, ...intake, ...(failure.code === 'unauthenticated' ? { kind: 'passkey-session-required' } : {}),
    }));
  }
}

export const passkeyRoutes = (Object.keys(policies) as Action[]).map(action => {
  const policy: PasskeyPolicy = policies[action];
  return exactRoute(policy.route?.path ?? '/passkeys/' + action, {
    commerceMutation: policy.commerceMutation, cors: 'none', profileOriginGate: false, staff: 'skip', unexpectedError: 'profile',
    commerceMaintenanceError: policy.claimIntake === 'none' ? undefined : request => {
      const details = claimIntake(request, policy.claimIntake);
      return details && { code: 'unavailable', message: 'NFC claiming is temporarily unavailable.', details };
    },
  }, async context => ({ response: await handlePasskeyRequest(context, action) }));
});
