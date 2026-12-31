import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { getAddress, hexToBytes } from 'viem';
import { TAROT_RECEIPT_OFFSET } from '../ethereum/tarot.ts';
import { isTarotTokenId } from '../ethereum/tarotCard.ts';
import { isEthereumHash, matchesEthereumAddress } from '../ethereum/validation.ts';
import {
  isPasskeySafeNft, passkeySafeTransfer, type PasskeyApprovalReview, type PasskeyChainId, type PasskeyOutstandingApproval,
} from '../passkeySafe.ts';
import { isAuthenticationOptions } from './passkeyAuth.ts';
import { isPasskeyId, isPasskeyWallet, passkeyRoute, validAddress, type PasskeyWallet } from './passkeyRoute.ts';
import { isRecord } from './validation.ts';

type WalletScope = { chainId?: PasskeyChainId; expectedWallet?: string };
export type TicketAsset = { collection?: string; tokenId: number; kind: 'card' | 'receipt' };
export type WalletAsset = TicketAsset & { collection: string };
export type TransferTicket = { operationId: string; asset: TicketAsset; recipient: string };
export type TransferState = {
  operationId: string; state: 'prepared' | 'pending' | 'recovery-required' | 'confirmed' | 'failed';
  transactionHash: string | null; error?: string;
  approvalOutstanding?: true; safeNonceConsumed?: true; privateApprovalClosed?: true; assertionRejected?: true;
};

export type InventoryCursor = { collection: string; tokenId: number };
export type InventoryRequest = WalletScope & (
  { allCollections?: false; cursor?: number } | { allCollections: true; cursor?: InventoryCursor }
);
type Inventory = {
  wallet: PasskeyWallet; credentialId?: string; collection: string | null; assets: TicketAsset[];
  nextCursor: InventoryCursor | number | null;
};
type PrepareRequest = WalletScope & {
  expectedWallet: string; collection: string | null; tokenId: number; recipient: string; digestVersion: 2; reviewVersion: 2;
  approvalReview?: PasskeyApprovalReview; replacingOperationId?: string;
};
type TransferOptions = {
  challengeId: string; options: PublicKeyCredentialRequestOptionsJSON; wallet: PasskeyWallet; credentialId?: string;
  collection: string; tokenId: number; recipient: string; nonce: string; digestVersion: 2; reviewVersion: 2;
};

export class PasskeyWalletChanged extends Error {}
export class PasskeyUpgradeRequired extends Error {}

function validAsset(value: unknown): value is TicketAsset {
  if (!isRecord(value) || typeof value.tokenId !== 'number' || !isPasskeySafeNft(value.tokenId)) return false;
  return value.kind === (value.tokenId > TAROT_RECEIPT_OFFSET ? 'receipt' : 'card') &&
    (value.collection === undefined || validAddress(value.collection) !== null);
}

export function validTransferTicket(value: unknown): value is TransferTicket {
  return isRecord(value) && isPasskeyId(value.operationId) && validAsset(value.asset) && validAddress(value.recipient) !== null;
}

function inventory(value: unknown, request: InventoryRequest): Inventory | null {
  if (!isRecord(value)) return null;
  const { wallet, collection, credentialId, assets, nextCursor } = value;
  if (!isPasskeyWallet(wallet, request.chainId) ||
    (request.expectedWallet && !matchesEthereumAddress(wallet.address, request.expectedWallet))) throw new PasskeyWalletChanged();
  const active = collection === null ? null : validAddress(collection)?.toLowerCase();
  if (active === undefined || !Array.isArray(assets) || (credentialId !== undefined && typeof credentialId !== 'string')) return null;
  const items: TicketAsset[] = [];
  for (const asset of assets) {
    if (!validAsset(asset) || Boolean(asset.collection) !== Boolean(request.allCollections)) return null;
    items.push({ tokenId: asset.tokenId, kind: asset.kind, ...(asset.collection && { collection: asset.collection.toLowerCase() }) });
  }
  let next: Inventory['nextCursor'] = null;
  if (nextCursor !== null) {
    if (request.allCollections) {
      if (!isRecord(nextCursor) || !isTarotTokenId(nextCursor.tokenId)) return null;
      const address = validAddress(nextCursor.collection)?.toLowerCase();
      const previous = request.cursor?.collection.toLowerCase() ?? '';
      if (!address || address < previous || address === previous && nextCursor.tokenId <= (request.cursor?.tokenId ?? 0)) return null;
      next = { collection: address, tokenId: nextCursor.tokenId };
    } else {
      if (!isTarotTokenId(nextCursor) || nextCursor <= (request.cursor ?? 0)) return null;
      next = nextCursor;
    }
  }
  return { wallet, ...(credentialId !== undefined && { credentialId }), collection: active, assets: items, nextCursor: next };
}

function openTransfers(value: unknown, request: WalletScope & { expectedWallet: string; cursor?: string }) {
  if (!isRecord(value) || !Array.isArray(value.tickets)) return null;
  const tickets: TransferTicket[] = [];
  let last = request.cursor ?? '';
  for (const ticket of value.tickets) {
    if (!validTransferTicket(ticket) || !ticket.asset.collection || ticket.operationId <= last) return null;
    last = ticket.operationId;
    tickets.push(ticket);
  }
  if (value.nextCursor !== null && (!tickets.length || value.nextCursor !== last)) return null;
  return { tickets, nextCursor: value.nextCursor };
}

function validNonce(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]{0,76})$/.test(value);
}

export function outstandingApprovals(value: unknown) {
  if (!isRecord(value) || !validNonce(value.nonce) || !Array.isArray(value.approvals) || !value.approvals.length) return null;
  const hashes = new Set<string>();
  const approvals: PasskeyOutstandingApproval[] = [];
  for (const item of value.approvals) {
    if (!isRecord(item) || !isEthereumHash(item.hash) || !validNonce(item.nonce) || BigInt(item.nonce) < BigInt(value.nonce) ||
      typeof item.tokenId !== 'number' || !isPasskeySafeNft(item.tokenId)) return null;
    const collection = validAddress(item.collection);
    const recipient = validAddress(item.recipient);
    if (!collection || !recipient) return null;
    const hash = item.hash.toLowerCase() as PasskeyOutstandingApproval['hash'];
    if (hashes.has(hash)) return null;
    hashes.add(hash);
    approvals.push({ hash, nonce: item.nonce, collection, tokenId: item.tokenId, recipient });
  }
  return { nonce: value.nonce, approvals };
}

function prepare(value: unknown, request: PrepareRequest): TransferOptions | null {
  if (!isRecord(value)) return null;
  const { digestVersion, reviewVersion, challengeId, wallet, credentialId, nonce, options, tokenId, collection, recipient } = value;
  if (digestVersion !== 2 || reviewVersion !== 2) throw new PasskeyUpgradeRequired();
  if (!isPasskeyId(challengeId) || !isPasskeyWallet(wallet, request.chainId) ||
    !matchesEthereumAddress(wallet.address, request.expectedWallet) ||
    !matchesEthereumAddress(collection, request.collection) || tokenId !== request.tokenId ||
    !matchesEthereumAddress(recipient, request.recipient) || !validNonce(nonce) ||
    (request.approvalReview && nonce !== request.approvalReview.nonce) ||
    (credentialId !== undefined && typeof credentialId !== 'string') ||
    !isAuthenticationOptions(options)) return null;
  try {
    const { transfer } = passkeySafeTransfer(getAddress(wallet.address), getAddress(collection), tokenId, recipient, nonce, challengeId, wallet.chainId);
    const challenge = btoa(String.fromCharCode(...hexToBytes(transfer.hash))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    if (options.challenge !== challenge) return null;
  } catch { return null; }
  return { challengeId, options, wallet, ...(credentialId !== undefined && { credentialId }), collection, tokenId, recipient, nonce, digestVersion, reviewVersion };
}

function transfer(value: unknown, operationId: string): TransferState | null {
  if (!isRecord(value) || !isPasskeyId(operationId) || value.operationId !== operationId) return null;
  const { state, transactionHash, error, approvalOutstanding, safeNonceConsumed, privateApprovalClosed, assertionRejected } = value;
  if ((state !== 'prepared' && state !== 'pending' && state !== 'recovery-required' && state !== 'confirmed' && state !== 'failed') ||
    (transactionHash !== null && !isEthereumHash(transactionHash)) || (state === 'confirmed' && !transactionHash) ||
    (state === 'prepared' && transactionHash !== null) || (error !== undefined && typeof error !== 'string') ||
    (approvalOutstanding !== undefined && (approvalOutstanding !== true || state !== 'recovery-required')) ||
    (safeNonceConsumed !== undefined && (safeNonceConsumed !== true || state !== 'failed')) ||
    (privateApprovalClosed !== undefined && (privateApprovalClosed !== true || state !== 'failed' || transactionHash !== null || safeNonceConsumed)) ||
    (assertionRejected !== undefined && (assertionRejected !== true || !privateApprovalClosed))) return null;
  if (state === 'failed' && !safeNonceConsumed && !privateApprovalClosed) {
    return { operationId, transactionHash, state: 'recovery-required', error: 'Checking whether the earlier approval can still send this NFT.' };
  }
  return { operationId, state, transactionHash, ...(error !== undefined && { error }),
    ...(approvalOutstanding && { approvalOutstanding }), ...(safeNonceConsumed && { safeNonceConsumed }),
    ...(privateApprovalClosed && { privateApprovalClosed }), ...(assertionRejected && { assertionRejected }) };
}

export const passkeyWalletRoutes = {
  inventory: passkeyRoute('/passkeys/inventory', inventory),
  'transfer/open': passkeyRoute('/passkeys/transfer/open', openTransfers),
  'transfer/prepare': passkeyRoute('/passkeys/transfer/prepare', prepare),
  'transfer/submit': passkeyRoute('/passkeys/transfer/submit',
    (value, request: WalletScope & { challengeId: string; response: AuthenticationResponseJSON }) => transfer(value, request.challengeId)),
  'transfer/status': passkeyRoute('/passkeys/transfer/status',
    (value, request: WalletScope & { operationId: string }) => transfer(value, request.operationId)),
};
