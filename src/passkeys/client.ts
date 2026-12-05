import { announcePasskeySessionChange } from './sessionChanges';
import { abortScope } from '../lib/abortScope';
import {
  startAuthentication, startRegistration, WebAuthnAbortService, type AuthenticationResponseJSON, type RegistrationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { getAddress, hexToBytes, type Address, type Hex } from 'viem';
import { ethereumRetryAfterMs } from '../ethereum/retryAfter';
import { isPasskeySafeNft, passkeySafeTransfer, type PasskeyApprovalReview, type PasskeyOutstandingApproval, type PasskeyChainId } from '../../shared/passkeySafe';
import type { TarotRequest } from '../../shared/ethereum/tarot';
import { TAROT_RECEIPT_OFFSET, TAROT_MAX_CARDS } from '../../shared/ethereum/tarot';
import { passkeyRequestScope } from './network';

export type PasskeyWallet = { address: string; chainId: PasskeyChainId };
export type WalletAsset = { collection: string; tokenId: number; kind: 'card' | 'receipt' };
export type TicketAsset = Omit<WalletAsset, 'collection'> & { collection?: string };
export type TransferTicket = { operationId: string; asset: TicketAsset; recipient: string };
type OpenTransfers = { tickets: TransferTicket[]; nextCursor: string | null };
export const assetName = (asset: Pick<WalletAsset, 'kind' | 'tokenId'>) => asset.kind === 'card'
  ? `Mutating Card #${asset.tokenId}` : `NFC Card Receipt #${asset.tokenId - TAROT_RECEIPT_OFFSET}`;

export type TransferState = { operationId: string; state: 'prepared' | 'pending' | 'recovery-required' | 'confirmed' | 'failed'; transactionHash: string | null; error?: string; approvalOutstanding?: true; safeNonceConsumed?: true; privateApprovalClosed?: true; assertionRejected?: true };
export type RegistrationProof = { challengeId: string; response: RegistrationResponseJSON; expiresAt: number; chainId?: PasskeyChainId };
type WalletSession = { wallet: PasskeyWallet; credentialId: string };
export type UnprovisionedSession = { wallet: null; credentialId: string; chainId: PasskeyChainId; needsProvisioning: true };
type Session = WalletSession | UnprovisionedSession;
type InventoryCursor = { collection: string; tokenId: number };
type Inventory = { wallet: PasskeyWallet; collection: string | null; assets: (Omit<WalletAsset, 'collection'> & { collection?: string })[];
  nextCursor: InventoryCursor | number | null };
type TransferOptions = { challengeId: string; options: PublicKeyCredentialRequestOptionsJSON; wallet: PasskeyWallet;
  collection: string; tokenId: number; recipient: string; nonce: string; digestVersion: 2; reviewVersion: 2 };

const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const zero = /^0x0{40}$/i;

export function validAddress(value: string): string | null {
  if (!/^0x[\da-f]{40}$/i.test(value) || zero.test(value)) return null;
  try {
    const normalized = getAddress(value);
    const digits = value.slice(2);
    if (digits !== digits.toLowerCase() && digits !== digits.toUpperCase() && normalized !== value) return null;
    return normalized;
  } catch { return null; }
}

export function validTransferTicket(value: unknown): value is TransferTicket {
  if (!value || typeof value !== 'object') return false;
  const { operationId, asset, recipient } = value as Partial<TransferTicket>;
  if (typeof operationId !== 'string' || !uuid.test(operationId) || !asset || (asset.kind !== 'card' && asset.kind !== 'receipt') ||
      (asset.collection !== undefined && !validAddress(asset.collection)) || typeof recipient !== 'string' || !validAddress(recipient)) return false;
  const id = asset.kind === 'card' ? asset.tokenId : asset.tokenId - TAROT_RECEIPT_OFFSET;
  return Number.isSafeInteger(asset.tokenId) && id >= 1 && id <= TAROT_MAX_CARDS;
}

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

function readOutstandingApprovals(value: unknown, currentNonce: string): PasskeyOutstandingApproval[] {
  if (!Array.isArray(value) || !value.length) invalid();
  const hashes = new Set<string>();
  return value.map(item => {
    if (!item || typeof item.hash !== 'string' || !/^0x[\da-f]{64}$/i.test(item.hash) ||
      typeof item.nonce !== 'string' || !/^(?:0|[1-9][0-9]{0,76})$/.test(item.nonce) || BigInt(item.nonce) < BigInt(currentNonce) ||
      !Number.isSafeInteger(item.tokenId) || !isPasskeySafeNft(item.tokenId) ||
      typeof item.collection !== 'string' || !validAddress(item.collection) ||
      typeof item.recipient !== 'string' || !validAddress(item.recipient)) invalid();
    const hash = item.hash.toLowerCase() as Hex;
    if (hashes.has(hash)) invalid();
    hashes.add(hash);
    return { hash, nonce: item.nonce, collection: getAddress(item.collection), tokenId: item.tokenId, recipient: getAddress(item.recipient) };
  });
}

async function post<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const scope = abortScope([signal], 30_000);
  try { return await postRequest<T>(path, body, scope.signal); }
  finally { scope.dispose(); }
}

async function postRequest<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch('/api/passkeys/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Mons-CSRF': '1' },
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    body: JSON.stringify(body), signal,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const details = data?.error?.details;
    const scoped = body !== null && typeof body === 'object' && 'expectedWallet' in body;
    const kind = details?.kind === 'passkey-transfer-not-found' && !scoped ? undefined : details?.kind;
    let review;
    if (path === 'transfer/prepare' && response.status === 409 && kind === 'passkey-outstanding-approvals') {
      if (typeof details.nonce !== 'string' || !/^(?:0|[1-9][0-9]{0,76})$/.test(details.nonce)) invalid();
      review = { nonce: details.nonce, approvals: readOutstandingApprovals(details.approvals, details.nonce) };
    }
    throw new PasskeyError(typeof data?.error?.message === 'string' ? data.error.message : 'The wallet is temporarily unavailable.',
      response.status, kind, data?.error?.code, ethereumRetryAfterMs(response.headers.get('Retry-After'), details?.retryAfterMs), review);
  }
  if (!data || typeof data !== 'object') invalid();
  return data;
}

async function postCompatible<T>(path: string, body: unknown, legacy: unknown, signal: AbortSignal, chainId: PasskeyChainId): Promise<T> {
  try { return await post<T>(path, body, signal); }
  catch (error) {
    if (chainId !== 11155111 || !(error instanceof PasskeyError && error.status === 400 && error.code === 'invalid-argument')) throw error;
    return post<T>(path, legacy, signal);
  }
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

function checkedWalletSession(value: WalletSession, chainId: PasskeyChainId): WalletSession {
  if (value.wallet?.chainId !== chainId || !validAddress(value.wallet.address) || typeof value.credentialId !== 'string' || !value.credentialId) invalid();
  return value;
}

function checkedSession(value: Session, chainId: PasskeyChainId): Session {
  if (value.wallet === null) {
    if (value.needsProvisioning !== true || value.chainId !== chainId || typeof value.credentialId !== 'string' || !value.credentialId) invalid();
    return value;
  }
  return checkedWalletSession(value, chainId);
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

function transfer(value: TransferState, operationId: string): TransferState {
  if (!uuid.test(operationId) || value.operationId !== operationId ||
      !['prepared', 'pending', 'recovery-required', 'confirmed', 'failed'].includes(value.state) ||
      !(value.transactionHash === null || /^0x[\da-f]{64}$/i.test(value.transactionHash)) ||
      (value.state === 'confirmed' && !value.transactionHash) || (value.error !== undefined && typeof value.error !== 'string') ||
      (value.approvalOutstanding !== undefined && (value.approvalOutstanding !== true || value.state !== 'recovery-required')) ||
      (value.safeNonceConsumed !== undefined && (value.safeNonceConsumed !== true || value.state !== 'failed')) ||
      (value.privateApprovalClosed !== undefined && (value.privateApprovalClosed !== true || value.state !== 'failed' || value.transactionHash !== null)) ||
      (value.assertionRejected !== undefined && (value.assertionRejected !== true || !value.privateApprovalClosed))) invalid();
  if (value.state === 'failed' && !value.safeNonceConsumed && !value.privateApprovalClosed) {
    return { ...value, state: 'recovery-required', error: 'Checking whether the earlier approval can still send this NFT.' };
  }
  return value;
}

export const passkeyApi = {
  async prepareRegistration(request: TarotRequest & { expectedCollection: string }, signal: AbortSignal): Promise<RegistrationProof> {
    const startedAt = Date.now();
    const { challengeId, options } = await post<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>(
      'register/options', request, signal);
    if (!uuid.test(challengeId) || !options?.challenge) invalid();
    const response = await ceremony(signal, () => startRegistration({ optionsJSON: options }));
    return { challengeId, response, expiresAt: startedAt + (options.timeout ?? 300_000), ...(request.testnet ? {} : {chainId: 1 as const}) };
  },
  async verifyRegistration({ challengeId, response, chainId = 11155111 }: RegistrationProof, signal: AbortSignal) {
    const result = checkedWalletSession(await post<WalletSession>('register/verify', { challengeId, response, ...passkeyRequestScope(chainId) }, signal), chainId);
    if (result.credentialId !== response.id) invalid();
    return result;
  },
  async login(signal: AbortSignal, credentialId?: string, expectedWallet?: string, chainId: PasskeyChainId = 11155111) {
    const { challengeId, options } = await post<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }>('login/options',
      { ...(credentialId ? {credentialId} : {}), ...(expectedWallet ? {expectedWallet} : {}), ...passkeyRequestScope(chainId) }, signal);
    if (!uuid.test(challengeId) || !options?.challenge) invalid();
    const response = await ceremony(signal, () => startAuthentication({ optionsJSON: options }));
    if (credentialId && response.id !== credentialId) invalid();
    const result = checkedSession(await post<Session>('login/verify', { challengeId, response, ...(expectedWallet ? {expectedWallet} : {}), ...passkeyRequestScope(chainId) }, signal)
      .finally(announcePasskeySessionChange), chainId);
    if (result.credentialId !== response.id || expectedWallet && result.wallet?.address.toLowerCase() !== expectedWallet.toLowerCase()) invalid();
    return result;
  },
  async session(signal: AbortSignal, chainId: PasskeyChainId = 11155111) {
    try {
      return checkedSession(await post<Session>('session', passkeyRequestScope(chainId), signal), chainId);
    }
    catch (error) {
      if (!(error instanceof PasskeyError && error.status === 401)) throw error;
      return null;
    }
  },
  async provision(session: UnprovisionedSession, signal: AbortSignal) {
    const result = checkedWalletSession(await post<WalletSession>('wallet/provision', {
      chainId: session.chainId, expectedCredentialId: session.credentialId,
    }, signal).finally(announcePasskeySessionChange), session.chainId);
    if (result.credentialId !== session.credentialId) invalid();
    return result;
  },
  async logout(signal: AbortSignal, identity: PasskeyWallet | UnprovisionedSession) {
    const body = 'credentialId' in identity ? { expectedCredentialId: identity.credentialId } : { expectedWallet: identity.address };
    await post('logout', { ...body, ...passkeyRequestScope(identity.chainId) }, signal).finally(announcePasskeySessionChange);
  },
  async inventory(wallet: PasskeyWallet, signal: AbortSignal) {
    const assets = new Map<string, WalletAsset>();
    let cursor: InventoryCursor | number | null = null;
    let activeCollection: string | null | undefined;
    let legacy = false;
    for (;;) {
      signal.throwIfAborted();
      const pageBody: { cursor?: InventoryCursor | number } = cursor === null ? {} : { cursor };
      let page: Inventory;
      try {
        page = await post<Inventory>('inventory', legacy ? pageBody : { ...pageBody, allCollections: true, expectedWallet: wallet.address, ...passkeyRequestScope(wallet.chainId) }, signal);
      } catch (error) {
        if (error instanceof PasskeyError && error.status === 429) {
          await waitForInventoryRetry(Math.max(1_000, error.retryAfterMs ?? 60_000), signal);
          continue;
        }
        if (wallet.chainId !== 11155111 || legacy || cursor !== null || !(error instanceof PasskeyError && error.status === 400 && error.code === 'invalid-argument')) throw error;
        legacy = true;
        continue;
      }
      if (page.wallet?.chainId !== wallet.chainId || page.wallet?.address?.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new PasskeyError('Your active wallet changed. Sign in again to continue.', 409, 'passkey-wallet-changed');
      }
      const collection = page.collection === null ? null : validAddress(page.collection)?.toLowerCase();
      if (collection === undefined || activeCollection !== undefined && activeCollection !== collection || !Array.isArray(page.assets)) invalid();
      activeCollection = collection;
      for (const asset of page.assets) {
        const cardId = asset?.kind === 'receipt' ? asset.tokenId - TAROT_RECEIPT_OFFSET : asset?.tokenId;
        const contract = asset?.collection === undefined ? collection : validAddress(asset.collection)?.toLowerCase();
        if (!contract || !asset || (asset.kind !== 'card' && asset.kind !== 'receipt') || !Number.isSafeInteger(asset.tokenId) ||
          !Number.isInteger(cardId) || cardId < 1 || cardId > TAROT_MAX_CARDS) invalid();
        assets.set(contract + ':' + asset.tokenId, { collection: contract, kind: asset.kind, tokenId: asset.tokenId });
      }
      if (page.nextCursor === null) break;
      const next = page.nextCursor;
      if (typeof next === 'number') {
        if (cursor !== null && typeof cursor !== 'number' || !Number.isSafeInteger(next) || next <= (cursor ?? 0) || next > TAROT_MAX_CARDS) invalid();
        legacy = true;
        cursor = next;
      } else {
        const contract = next && validAddress(next.collection)?.toLowerCase();
        if (legacy || !contract || !Number.isSafeInteger(next.tokenId) || next.tokenId < 1 || next.tokenId > TAROT_MAX_CARDS ||
          cursor !== null && (typeof cursor === 'number' || contract < cursor.collection || contract === cursor.collection && next.tokenId <= cursor.tokenId)) invalid();
        cursor = { collection: contract, tokenId: next.tokenId };
      }
    }
    return { collection: activeCollection, assets: [...assets.values()].sort((a, b) => a.tokenId - b.tokenId || a.collection.localeCompare(b.collection)) };
  },
  async openTransfers(wallet: PasskeyWallet, signal: AbortSignal, cursor?: string) {
    const page: OpenTransfers = await post('transfer/open', { expectedWallet: wallet.address, cursor, ...passkeyRequestScope(wallet.chainId) }, signal);
    if (!Array.isArray(page.tickets)) invalid();
    let last = cursor ?? '';
    for (const ticket of page.tickets) {
      if (!validTransferTicket(ticket) || !ticket.asset.collection || ticket.operationId <= last) invalid();
      last = ticket.operationId;
    }
    if (page.nextCursor !== null && (!page.tickets.length || page.nextCursor !== last)) invalid();
    return page;
  },
  async prepare(wallet: PasskeyWallet, collection: string, tokenId: number, recipient: string, signal: AbortSignal, review?: PasskeyApprovalReview, replacingOperationId?: string) {
    const body = { expectedWallet: wallet.address, tokenId, recipient, collection, digestVersion: 2, reviewVersion: 2, ...passkeyRequestScope(wallet.chainId),
      ...(review ? { approvalReview: review } : {}), ...(replacingOperationId ? {replacingOperationId} : {}) };
    const upgrade = () => new PasskeyError('Refresh the wallet and try again after the transfer service updates.', 409);
    const data = await post<TransferOptions>('transfer/prepare', body, signal).catch(error => {
      if (error instanceof PasskeyError && error.status === 400 && error.code === 'invalid-argument') throw upgrade();
      throw error;
    });
    if (data.digestVersion !== 2 || data.reviewVersion !== 2) throw upgrade();
    if (review && data.nonce !== review.nonce) invalid();
    if (!uuid.test(data.challengeId) || !data.options || !/^[\w-]{43}$/.test(data.options.challenge) ||
        data.wallet?.chainId !== wallet.chainId || data.wallet.address.toLowerCase() !== wallet.address.toLowerCase() ||
        data.collection?.toLowerCase() !== collection.toLowerCase() || data.tokenId !== tokenId ||
        data.recipient?.toLowerCase() !== recipient.toLowerCase()) invalid();
    const { transfer } = passkeySafeTransfer(wallet.address as Address, collection as Address, tokenId, recipient, data.nonce, data.challengeId, wallet.chainId);
    const challenge = btoa(String.fromCharCode(...hexToBytes(transfer.hash))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    if (data.options.challenge !== challenge || data.options.userVerification !== 'required') invalid();
    return data;
  },
  approve(options: PublicKeyCredentialRequestOptionsJSON, signal: AbortSignal) {
    return ceremony(signal, () => startAuthentication({ optionsJSON: options }));
  },
  async submit(challengeId: string, response: AuthenticationResponseJSON, wallet: PasskeyWallet, signal: AbortSignal) {
    const body = { challengeId, response };
    return transfer(await postCompatible<TransferState>('transfer/submit', { ...body, expectedWallet: wallet.address, ...passkeyRequestScope(wallet.chainId) }, body, signal, wallet.chainId), challengeId);
  },
  async status(operationId: string, wallet: PasskeyWallet, signal: AbortSignal) {
    return transfer(await postCompatible<TransferState>('transfer/status', { operationId, expectedWallet: wallet.address, ...passkeyRequestScope(wallet.chainId) }, { operationId }, signal, wallet.chainId), operationId);
  },
};
