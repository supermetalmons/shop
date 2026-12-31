import { announcePasskeySessionChange } from './sessionChanges';
import { abortScope } from '../lib/abortScope';
import {
  startAuthentication, startRegistration, WebAuthnAbortService, type AuthenticationResponseJSON, type RegistrationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { passkeyAuthRoutes as auth, type UnprovisionedSession } from '../../shared/api/passkeyAuth';
import type { PasskeyWallet } from '../../shared/api/passkeyRoute';
import {
  outstandingApprovals, PasskeyUpgradeRequired, PasskeyWalletChanged, passkeyWalletRoutes as routes,
  type InventoryCursor, type WalletAsset,
} from '../../shared/api/passkeyWallet';
import type { ApiRoute } from '../../shared/api/validatedRoute';
import { ethereumRetryAfterMs } from '../ethereum/retryAfter';
import type { PasskeyApprovalReview, PasskeyOutstandingApproval, PasskeyChainId } from '../../shared/passkeySafe';
import { TAROT_RECEIPT_OFFSET, type TarotRequest } from '../../shared/ethereum/tarot';
import { passkeyRequestScope } from './network';

export type { UnprovisionedSession } from '../../shared/api/passkeyAuth';
export { validAddress, type PasskeyWallet } from '../../shared/api/passkeyRoute';
export { validTransferTicket, type TicketAsset, type TransferState, type TransferTicket, type WalletAsset } from '../../shared/api/passkeyWallet';

export const assetName = (asset: Pick<WalletAsset, 'kind' | 'tokenId'>) => asset.kind === 'card'
  ? `Mutating Card #${asset.tokenId}` : `NFC Card Receipt #${asset.tokenId - TAROT_RECEIPT_OFFSET}`;

export type RegistrationProof = { challengeId: string; response: RegistrationResponseJSON; expiresAt: number; chainId?: PasskeyChainId };

export class PasskeyError extends Error {
  constructor(message: string, readonly status: number, readonly kind?: string, readonly code?: string,
    readonly retryAfterMs: number | null = null, readonly approvalReview?: {nonce:string; approvals: PasskeyOutstandingApproval[]}) { super(message); }
  get needsSignIn() { return this.status === 401 || this.kind === 'passkey-wallet-changed'; }
}

export function actionError(error: unknown): string {
  if (error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError' ||
      ('code' in error && (error.code === 'ERROR_CEREMONY_ABORTED' || error.code === 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY' &&
        error.cause instanceof Error && error.cause.name === 'NotAllowedError')))) return 'Passkey request canceled. You can try again.';
  return error instanceof PasskeyError ? error.message : 'Couldn’t complete the request. Please try again.';
}

function invalid(): never { throw new PasskeyError('Couldn’t verify the wallet response. Please try again.', 502); }

async function post<Request extends object, Result extends object>(
  route: ApiRoute<`/passkeys/${string}`, Request, Result> & { method: 'POST' }, body: NoInfer<Request>, signal: AbortSignal,
): Promise<Result> {
  const scope = abortScope([signal], route.timeoutMs);
  try {
    const response = await fetch('/api' + route.path, {
      method: route.method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Mons-CSRF': '1' },
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      body: JSON.stringify(body), signal: scope.signal,
    });
    const data = await response.json().catch(() => null);
    if (response.ok) return route.decode(data, body) ?? invalid();
    const details = data?.error?.details;
    const kind = details?.kind === 'passkey-transfer-not-found' && !('expectedWallet' in body) ? undefined : details?.kind;
    const review = route.path === routes['transfer/prepare'].path && response.status === 409 && kind === 'passkey-outstanding-approvals'
      ? outstandingApprovals(details) ?? invalid() : undefined;
    throw new PasskeyError(typeof data?.error?.message === 'string' ? data.error.message : 'The wallet is temporarily unavailable.',
      response.status, kind, data?.error?.code, ethereumRetryAfterMs(response.headers.get('Retry-After'), details?.retryAfterMs), review);
  } finally { scope.dispose(); }
}

function waitForInventoryRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const until = Date.now() + delayMs;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const wait = () => {
      const remaining = until - Date.now();
      if (remaining > 0) timer = setTimeout(wait, Math.min(remaining, 2_147_483_647));
      else { signal.removeEventListener('abort', abort); resolve(); }
    };
    signal.addEventListener('abort', abort, {once: true});
    wait();
  });
}

async function ceremony<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  const abort = () => WebAuthnAbortService.cancelCeremony();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const response = await run();
    signal.throwIfAborted();
    return response;
  } finally { signal.removeEventListener('abort', abort); }
}

export const passkeyApi = {
  async prepareRegistration(request: TarotRequest & { expectedCollection: string }, signal: AbortSignal): Promise<RegistrationProof> {
    const startedAt = Date.now();
    const { challengeId, options } = await post(auth['register/options'], request, signal);
    const response = await ceremony(signal, () => startRegistration({ optionsJSON: options }));
    return { challengeId, response, expiresAt: startedAt + (options.timeout ?? 300_000), ...(request.testnet ? {} : {chainId: 1 as const}) };
  },
  async verifyRegistration({ challengeId, response, chainId = 11155111 }: RegistrationProof, signal: AbortSignal) {
    return post(auth['register/verify'], { challengeId, response, ...passkeyRequestScope(chainId) }, signal);
  },
  async login(signal: AbortSignal, credentialId?: string, expectedWallet?: string, chainId: PasskeyChainId = 11155111) {
    const scope = { ...(expectedWallet ? { expectedWallet } : {}), ...passkeyRequestScope(chainId) };
    const { challengeId, options } = await post(auth['login/options'], { ...(credentialId ? { credentialId } : {}), ...scope }, signal);
    const response = await ceremony(signal, () => startAuthentication({ optionsJSON: options }));
    if (credentialId && response.id !== credentialId) invalid();
    return post(auth['login/verify'], { challengeId, response, ...scope }, signal).finally(announcePasskeySessionChange);
  },
  async session(signal: AbortSignal, chainId: PasskeyChainId = 11155111) {
    try {
      return await post(auth.session, passkeyRequestScope(chainId), signal);
    } catch (error) {
      if (!(error instanceof PasskeyError && error.status === 401)) throw error;
      return null;
    }
  },
  async provision(session: UnprovisionedSession, signal: AbortSignal) {
    return post(auth['wallet/provision'], {
      chainId: session.chainId, expectedCredentialId: session.credentialId,
    }, signal).finally(announcePasskeySessionChange);
  },
  async logout(signal: AbortSignal, identity: PasskeyWallet | UnprovisionedSession) {
    const body = 'credentialId' in identity ? { expectedCredentialId: identity.credentialId } : { expectedWallet: identity.address };
    await post(auth.logout, { ...body, ...passkeyRequestScope(identity.chainId) }, signal).finally(announcePasskeySessionChange);
  },
  async inventory(wallet: PasskeyWallet, signal: AbortSignal) {
    const assets = new Map<string, WalletAsset>();
    const scope = { allCollections: true as const, expectedWallet: wallet.address, ...passkeyRequestScope(wallet.chainId) };
    let cursor: InventoryCursor | undefined;
    let activeCollection: string | null | undefined;
    for (;;) {
      signal.throwIfAborted();
      let page;
      try {
        page = await post(routes.inventory, { ...scope, cursor }, signal);
      } catch (error) {
        if (error instanceof PasskeyWalletChanged) {
          throw new PasskeyError('Your active wallet changed. Sign in again to continue.', 409, 'passkey-wallet-changed');
        }
        if (!(error instanceof PasskeyError) || error.status !== 429) throw error;
        await waitForInventoryRetry(Math.max(1_000, error.retryAfterMs ?? 60_000), signal);
        continue;
      }
      if (activeCollection !== undefined && activeCollection !== page.collection) invalid();
      activeCollection = page.collection;
      for (const asset of page.assets) {
        const collection = asset.collection ?? invalid();
        assets.set(collection + ':' + asset.tokenId, { ...asset, collection });
      }
      if (page.nextCursor === null) break;
      cursor = typeof page.nextCursor === 'number' ? invalid() : page.nextCursor;
    }
    return { collection: activeCollection, assets: [...assets.values()].sort((a, b) => a.tokenId - b.tokenId || a.collection.localeCompare(b.collection)) };
  },
  openTransfers(wallet: PasskeyWallet, signal: AbortSignal, cursor?: string) {
    return post(routes['transfer/open'], { expectedWallet: wallet.address, cursor, ...passkeyRequestScope(wallet.chainId) }, signal);
  },
  async prepare(wallet: PasskeyWallet, collection: string, tokenId: number, recipient: string, signal: AbortSignal, review?: PasskeyApprovalReview, replacingOperationId?: string) {
    try {
      return await post(routes['transfer/prepare'], {
        expectedWallet: wallet.address, tokenId, recipient, collection, digestVersion: 2, reviewVersion: 2,
        ...passkeyRequestScope(wallet.chainId), approvalReview: review, replacingOperationId,
      }, signal);
    } catch (error) {
      if (error instanceof PasskeyUpgradeRequired || error instanceof PasskeyError && error.status === 400 && error.code === 'invalid-argument') {
        throw new PasskeyError('Refresh the wallet and try again after the transfer service updates.', 409);
      }
      throw error;
    }
  },
  approve(options: PublicKeyCredentialRequestOptionsJSON, signal: AbortSignal) {
    return ceremony(signal, () => startAuthentication({ optionsJSON: options }));
  },
  submit(challengeId: string, response: AuthenticationResponseJSON, wallet: PasskeyWallet, signal: AbortSignal) {
    return post(routes['transfer/submit'], {
      challengeId, response, expectedWallet: wallet.address, ...passkeyRequestScope(wallet.chainId),
    }, signal);
  },
  status(operationId: string, wallet: PasskeyWallet, signal: AbortSignal) {
    return post(routes['transfer/status'], {
      operationId, expectedWallet: wallet.address, ...passkeyRequestScope(wallet.chainId),
    }, signal);
  },
};
