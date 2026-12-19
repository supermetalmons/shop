import { Buffer } from 'node:buffer';
import { getAddress } from 'viem';
import { generateAuthenticationOptions, type AuthenticationResponseJSON } from '@simplewebauthn/server';
import { TAROT_AUTHORIZATION_TTL_SECONDS, TAROT_RECEIPT_OFFSET, tarotReceiptTokenId, type TarotRequest, type TarotBackendClaim, type PasskeyClaimOperation } from '../../../../shared/ethereum/tarot.js';
import { isPasskeySafeNft, passkeyNetwork, passkeySequenceReviewDigest, passkeySafeTransfer, type PasskeyChainId, type PasskeyApprovalReview, type PasskeySafeTransferStatus, type PasskeySafeAssertion, type PasskeySafeKey } from '../../../../shared/passkeySafe.js';
import { EthereumApiError } from './ethereumError.js';
import { checkPaidFailure, passkeySponsorRpc } from './passkeySponsorRpc.js';
import { claim as claimTarot } from './tarot.js';
import { emptyReconciliationResult, reconciliationErrorSummary, reconciliationLogger, recordReconciliationOutcome,
  reportReconciliationResult, type ReconciliationOptions } from './reconciliationResult.js';
import { retryableTarotMintError, tarotClaimRelayerName } from './tarotClaimRelayer.js';
import { requireClaimSigningAllowed, requireTarotCode, requireTarotCodeHash, tarotConfig, tarotFinalizedState, tarotState, type TarotContext } from './tarotClaimSupport.js';
import {
  freshPasskeyCounter, recordAcceptedCounter, PASSKEY_CHALLENGE_MS, PASSKEY_RPID,
  verifyPasskeyAssertion, walletSummary, type PasskeyIdentity,
} from './passkeyAuth.js';
import { identityChainId, passkeysEnabled, requirePasskeysEnabled } from './passkeySupport.js';
import { DUE_PASSKEY_TRANSFERS_SQL, PASSKEY_TRANSFER_BATCH_SIZE, PASSKEY_TRANSFER_WORK_SQL } from './passkeyTransferQueries.js';

type Context = TarotContext & { env: Env };
type ClaimEntry = { collection: string; token_id: number; request_id: string; finalized: number };
type Intent = { intent_id: string; collection: string; token_id: number; recipient: string; safe_nonce: string;
  safe_hash: string; authorization: string | null; deadline_ms: number; digest_version: number;
  reconcile_at_ms: number | null; terminal_result: string | null; acknowledged_approvals: string | null; approval_tracking: number; network: string };
type InventoryPage = { allCollections?: false; cursor?: number } |
  { allCollections: true; cursor?: { collection: string; tokenId: number } };
const PAGE_SIZE = 16;
const PASSKEY_CHAINS = [11155111, 1] as const;
const FAILED_TRANSFER = 'This transfer failed onchain. Choose another recipient, or retry after a different transaction from this wallet succeeds.';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function contextChainId(context: Context): PasskeyChainId {
  return context.config.testnet ? 11155111 : 1;
}

function requireWalletNetwork(context: Context, row: PasskeyIdentity) {
  if (identityChainId(row) !== contextChainId(context)) {
    throw new EthereumApiError('failed-precondition', 'Your active wallet network changed. Please try again.', {kind:'passkey-wallet-changed'});
  }
}

function key(row: PasskeySafeKey) {
  return { x: row.x, y: row.y };
}

function sourceCard(tokenId: number) {
  return tokenId > TAROT_RECEIPT_OFFSET ? tokenId - TAROT_RECEIPT_OFFSET : tokenId;
}

export const validAsset = isPasskeySafeNft;

export function requireExpectedWallet(row: PasskeyIdentity, address: string) {
  if (row.address !== address.toLowerCase()) throw new EthereumApiError('failed-precondition', 'Your active wallet changed. Please try again.', {kind: 'passkey-wallet-changed'});
}

const MINT_NOT_DISPATCHED = {claimAccepted: false, requestNotDispatched: true} as const;

function beforeMintFailure(error: unknown): never {
  if (error instanceof EthereumApiError && ['invalid-argument', 'unauthenticated', 'permission-denied', 'failed-precondition'].includes(error.code)) {
    throw new EthereumApiError(error.code, error.message, MINT_NOT_DISPATCHED);
  }
  throw error;
}

function claimRelayer(context: Context) {
  const sender = context.env.TAROT_CLAIM_RELAYER?.getByName(tarotClaimRelayerName(contextChainId(context)));
  if (!sender) throw new EthereumApiError('unavailable', 'NFC claiming is temporarily unavailable.');
  return sender;
}

async function requireSponsorship(context: Context, tokenId: number) {
  const chainId = contextChainId(context);
  const sponsorship = chainId === 1 ? context.env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED : context.env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED;
  if (!context.config.enabled || sponsorship !== 'true' || chainId === 1 && !passkeysEnabled(context.env, chainId)) {
    throw new EthereumApiError('unavailable', 'NFC claiming is temporarily unavailable.', MINT_NOT_DISPATCHED);
  }
  await requireClaimSigningAllowed(context, tokenId);
}

export async function newAccountClaim(context: Context, request: TarotRequest) {
  await requireTarotCode(context, request.tokenId, request.code);
  await requireSponsorship(context, request.tokenId);
  const chainId = contextChainId(context);
  const prior = await claimRelayer(context).status({chainId, contractAddress:context.config.contractAddress!, tokenId:request.tokenId});
  checkPaidFailure(prior);
  const reserved = await context.env.OPS_DB.prepare(`SELECT 1 FROM passkey_nfc_claims WHERE network = ? AND collection = ?
    AND token_id = ? AND pending_code_hash IS NOT NULL`).bind(passkeyNetwork(chainId), context.config.contractAddress, request.tokenId).first();
  if (reserved || prior && (prior.state !== 'failed' || prior.transactionHash)) {
    throw new EthereumApiError('failed-precondition', 'This NFC claim already has a recipient.');
  }
  const current = await tarotState(context, request.tokenId);
  if (current.mintingPaused || current.claimed) throw new EthereumApiError('failed-precondition', 'This NFC claim is unavailable.');
}

export async function claimToWallet(context: Context, row: PasskeyIdentity, request: TarotRequest & { requestId: string }) {
  requireWalletNetwork(context, row);
  const codeHash = await requireTarotCode(context, request.tokenId, request.code).catch(beforeMintFailure);
  const result = await advanceMint(context, row, request.tokenId, request.requestId, codeHash, false);
  if (!result) throw new EthereumApiError('unavailable', 'Could not record this claim.');
  return result;
}

type MintWallet = PasskeySafeKey & { address: string };
type ClaimOperationScope = { tokenId: number; operationId: string; expectedCollection: string };

function existingMint(operationId: string): never {
  throw new EthereumApiError('failed-precondition', 'This wallet already has an NFC claim for this card.', {
    ...MINT_NOT_DISPATCHED, kind: 'passkey-claim-operation-exists', operationId,
  });
}

async function lookupClaimOperation(env: Env, wallet: string, input: ClaimOperationScope, submitting = false, chainId: PasskeyChainId = 11155111): Promise<PasskeyClaimOperation | null> {
  const { operationId, tokenId } = input;
  const collection = input.expectedCollection.toLowerCase();
  const index = await env.OPS_DB.prepare(`SELECT pending_code_hash, retry_at_ms, finalized FROM passkey_nfc_claims WHERE network=? AND collection=?
    AND wallet=? AND token_id=? AND request_id=?`).bind(passkeyNetwork(chainId), collection, wallet, tokenId, operationId)
    .first<{pending_code_hash:string|null; retry_at_ms:number|null; finalized:number}>();
  const sender = env.TAROT_CLAIM_RELAYER?.getByName(tarotClaimRelayerName(chainId));
  if (!sender?.readPasskeyClaim) throw new EthereumApiError('unavailable', 'Could not read the claim service.');
  const saved = await sender.readPasskeyClaim({
    chainId, contractAddress: collection, tokenId, recipient: wallet, requestId: operationId, indexed: !!index,
    ...(index?.pending_code_hash === null && index.finalized === 0 && index.retry_at_ms !== null ? {historicalCheck:true} : {}),
  });
  if (saved?.state === 'occupied') {
    if (submitting) throw new EthereumApiError('invalid-argument', 'This claim request ID is unavailable. Start a new claim.', {
      ...MINT_NOT_DISPATCHED, kind: 'passkey-claim-id-unavailable',
    });
    return null;
  }
  if (saved) return { chainId, operationId, tokenId, receiptTokenId: tarotReceiptTokenId(tokenId), wallet, collection, ...saved };
  if (index && (index.finalized || index.retry_at_ms !== null) && !(submitting && index.pending_code_hash)) {
    throw new EthereumApiError('unavailable', 'Could not verify the saved claim. Try again.');
  }
  return null;
}

export async function readClaimOperation(env: Env, wallet: string, input: ClaimOperationScope, chainId: PasskeyChainId = 11155111): Promise<PasskeyClaimOperation> {
  const saved = await lookupClaimOperation(env, wallet, input, false, chainId);
  if (saved) return saved;
  throw new EthereumApiError('not-found', 'Claim operation not found.', {kind: 'passkey-claim-not-found'});
}

export async function submitClaimOperation(context: Context, row: PasskeyIdentity, request: TarotRequest & {requestId: string},
  defer: (work: Promise<unknown>) => void): Promise<PasskeyClaimOperation> {
  requireWalletNetwork(context, row);
  const chainId = contextChainId(context);
  const { requestId: operationId, tokenId } = request;
  const collection = context.config.contractAddress!;
  const scope = { expectedCollection: collection, operationId, tokenId };
  const previous = await lookupClaimOperation(context.env, row.address, scope, true, chainId);
  if (previous) return previous;

  const codeHash = await requireTarotCode(context, tokenId, request.code).catch(beforeMintFailure);
  const enqueue = () => {
    const background = { ...context, signal: AbortSignal.timeout(30_000), providerLane: 'background' as const };
    defer(advanceMint(background, row, tokenId, operationId, codeHash, true).catch(error => {
      if (!(error instanceof EthereumApiError)) {
        console.error({event: 'passkey_nfc_mint_retry_deferred', errorName: error instanceof Error ? error.name : 'UnknownError'});
      }
    }));
  };
  try {
    await advanceMint(context, row, tokenId, operationId, codeHash, false, enqueue);
  } catch (error) {
    const details = error instanceof EthereumApiError ? error.details : null;
    if (!(error instanceof EthereumApiError) || !details || typeof details !== 'object' ||
      !('claimAccepted' in details) || details.claimAccepted !== false ||
      ('requestNotDispatched' in details && details.requestNotDispatched === true)) throw error;
    await claimRelayer(context).reject({
      chainId, contractAddress: collection, tokenId, requestId: operationId, codeHash, passkeyWallet: row.address,
      failure: {code: error.code, message: error.message, details},
    });
  }
  return readClaimOperation(context.env, row.address, scope, chainId);
}

type MintEntry = ClaimEntry & { pending_code_hash: string | null; retry_at_ms: number | null };

function queuedMint(message = 'Waiting for Sepolia to finalize your wallet before claiming your NFTs.', recovery = false): never {
  throw new EthereumApiError('unavailable', message, {
    walletDeploying: true, mintQueued: true, ...(recovery ? {walletRecoveryRequired:true} : {}), retryAfterMs: recovery ? 30_000 : 2500,
  });
}

async function advanceMint(context: Context, row: MintWallet, tokenId: number, requestId: string, codeHash: string, background: boolean, enqueue?:()=>void) {
  const contractAddress = context.config.contractAddress!;
  const chainId = contextChainId(context);
  const network = passkeyNetwork(chainId);
  const scope = { chainId, contractAddress, tokenId };
  const db = context.env.OPS_DB;
  const sender = claimRelayer(context);
  const indexKey = [network, contractAddress, row.address, tokenId] as const;
  const where = 'network = ? AND collection = ? AND wallet = ? AND token_id = ?';
  const readEntry = () => db.prepare(`SELECT * FROM passkey_nfc_claims WHERE ${where}`).bind(...indexKey).first<MintEntry>();
  const [prior, entry] = await Promise.all([sender.status(scope), readEntry()]);
  if (background && (entry?.request_id !== requestId || entry.pending_code_hash !== codeHash)) return;
  if (!background && entry?.pending_code_hash === null) {
    const previous = await sender.status({...scope, requestId:entry.request_id, indexedWallet:row.address});
    const original = previous?.requestId === entry.request_id && previous.recipient.toLowerCase() === row.address ? previous : null;
    const sameRequest = entry.request_id === requestId;
    if (original && (sameRequest || entry.finalized || !original.indexedMintRetryable)) {
      if (enqueue && !sameRequest) existingMint(entry.request_id);
      if (!sameRequest && original.state === 'failed' && !original.indexedMintFinalized) {
        checkPaidFailure(original);
        return queuedMint('Checking whether your earlier NFC mint finalized.');
      }
      return {tokenId, receiptTokenId:tarotReceiptTokenId(tokenId), backendClaim:original};
    }
    if (!original && (entry.finalized || entry.retry_at_ms !== null)) {
      throw new EthereumApiError('unavailable', 'Checking the earlier claim for this wallet.', MINT_NOT_DISPATCHED);
    }
  }
  if (enqueue && entry && entry.request_id !== requestId && (entry.finalized || entry.pending_code_hash ||
    prior?.requestId === entry.request_id && prior.recipient.toLowerCase() === row.address && prior.state !== 'failed')) existingMint(entry.request_id);
  const clear = (id: string) => db.prepare(`DELETE FROM passkey_nfc_claims WHERE ${where} AND request_id = ?
    AND (pending_code_hash = ? OR pending_code_hash IS NULL) AND finalized = 0`).bind(...indexKey, id, codeHash).run();
  const disarm = (id: string) => db.prepare(`UPDATE passkey_nfc_claims SET pending_code_hash = NULL, retry_at_ms = NULL
    WHERE ${where} AND request_id = ? AND pending_code_hash IS NOT NULL`).bind(...indexKey, id).run();
  const accepted = async (claim: TarotBackendClaim) => {
    await disarm(claim.requestId);
    return {tokenId, receiptTokenId:tarotReceiptTokenId(tokenId), backendClaim:claim};
  };
  const reject = async (indexedId: string, error: EthereumApiError) => {
    let failure = error;
    for (const id of new Set([indexedId,requestId])) {
      const result = await sender.reject({...scope, requestId:id, codeHash, passkeyWallet:row.address,
        failure:{code:failure.code, message:failure.message, details:failure.details}});
      if (!('rejection' in result)) {
        if (result.requestId === id && result.recipient.toLowerCase() === row.address && (await readEntry())?.request_id === id) {
          return accepted(result);
        }
        if (result.requestId === id && result.recipient.toLowerCase() !== row.address) await clear(id);
        throw new EthereumApiError('failed-precondition','This NFC claim already has a recipient.', MINT_NOT_DISPATCHED);
      }
      const {code,message,details} = result.rejection;
      if (details && typeof details === 'object' && 'requestNotDispatched' in details && details.requestNotDispatched === true) {
        throw new EthereumApiError(code,message, MINT_NOT_DISPATCHED);
      }
      await clear(id);
      failure = new EthereumApiError(code,message,{...(details && typeof details === 'object' ? details : {}), claimAccepted:false});
    }
    throw failure;
  };
  const done = (claim: TarotBackendClaim, id?: string) => claim.recipient.toLowerCase() === row.address && claim.requestId === id
    ? accepted(claim) : reject(id ?? requestId, new EthereumApiError('failed-precondition','This NFC claim already has a recipient.'));
  if (prior && (prior.state !== 'failed' || prior.transactionHash && !prior.finalized ||
    requestId === prior.requestId && entry?.request_id === prior.requestId)) return done(prior, entry?.request_id);
  if (prior?.state === 'failed' && prior.finalized && prior.transactionHash && entry?.pending_code_hash) {
    if (entry.request_id === prior.requestId && prior.recipient.toLowerCase() === row.address) await disarm(entry.request_id);
    else await clear(entry.request_id);
  }
  checkPaidFailure(prior);
  if (background) {
    try { await requireTarotCodeHash(context, tokenId, codeHash); }
    catch (error) {
      if (error instanceof EthereumApiError && error.code === 'unauthenticated') return reject(requestId, error);
      throw error;
    }
  }
  try { await requireSponsorship(context, tokenId); }
  catch (error) {
    if (entry?.pending_code_hash) return queuedMint('Your NFC claim is queued until sponsorship is available.');
    return beforeMintFailure(error);
  }
  const state = await tarotState(context, tokenId);
  if (state.claimed || state.mintingPaused) {
    if (state.claimed && (entry?.pending_code_hash || enqueue) && (await tarotFinalizedState(context, tokenId))?.claimed) {
      return reject(entry?.pending_code_hash ? entry.request_id : requestId, new EthereumApiError('failed-precondition', 'This NFC claim is unavailable.'));
    }
    if (entry?.pending_code_hash) {
      return queuedMint('Your NFC claim is queued while minting is unavailable.');
    }
    throw new EthereumApiError('failed-precondition', 'This NFC claim is unavailable.', MINT_NOT_DISPATCHED);
  }
  let inserted = false;
  if (!background) {
    const saved = await db.prepare(`INSERT INTO passkey_nfc_claims (network,collection,wallet,token_id,request_id,pending_code_hash,retry_at_ms)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM passkey_nfc_claims WHERE network = ? AND collection = ?
        AND token_id = ? AND pending_code_hash IS NOT NULL AND wallet != ?)
      AND NOT EXISTS (SELECT 1 FROM passkey_nfc_claims WHERE request_id = ? AND (network != ? OR collection != ? OR wallet != ? OR token_id != ?))
      ON CONFLICT(network,collection,wallet,token_id) DO UPDATE SET
        request_id = excluded.request_id,
        pending_code_hash = excluded.pending_code_hash, retry_at_ms = excluded.retry_at_ms
      WHERE finalized = 0 AND pending_code_hash IS NULL AND request_id = ?`)
      .bind(...indexKey, requestId, codeHash, context.nowMs + 60_000, network, contractAddress, tokenId, row.address,
        requestId,...indexKey,entry?.pending_code_hash === null ? entry.request_id : null).run();
    inserted = saved.meta.changes !== 0;
  }
  const indexed = await readEntry();
  if (enqueue && indexed && indexed.request_id !== requestId) {
    if (indexed.pending_code_hash !== null) existingMint(indexed.request_id);
    throw new EthereumApiError('unavailable', 'The saved claim changed. Try again.', MINT_NOT_DISPATCHED);
  }
  if (!indexed || indexed.pending_code_hash !== codeHash || background && indexed.request_id !== requestId) {
    if (background) return;
    if (enqueue && await db.prepare('SELECT 1 FROM passkey_nfc_claims WHERE request_id=? LIMIT 1').bind(requestId).first()) {
      throw new EthereumApiError('invalid-argument', 'This claim request ID was already used.', MINT_NOT_DISPATCHED);
    }
    const reserved = await db.prepare(`SELECT wallet FROM passkey_nfc_claims WHERE network = ? AND collection = ? AND token_id = ?
      AND pending_code_hash IS NOT NULL`).bind(network, contractAddress, tokenId).first<{wallet:string}>();
    if (reserved) {
      throw new EthereumApiError('failed-precondition', 'This NFC claim is already queued for a passkey wallet.',
        enqueue ? {claimAccepted: false} : MINT_NOT_DISPATCHED);
    }
    throw new EthereumApiError('unavailable', 'Could not record this claim.');
  }
  const id = indexed.request_id;
  if (!sender.reservePasskey) return queuedMint('Your NFC claim is queued until the claim service is available.');
  const reservation = {...scope, requestId:id, codeHash, recipient:row.address};
  let reserved = await sender.reservePasskey(reservation);
  if (reserved && 'directAuthorizationDeadline' in reserved) {
    const finalized = await tarotFinalizedState(context, tokenId);
    if (finalized?.claimed) return reject(id, new EthereumApiError('failed-precondition', 'This Tarot Card has already been claimed.'));
    if (finalized && finalized.timestamp >= reserved.directAuthorizationDeadline) {
      reserved = await sender.reservePasskey(reservation, finalized.timestamp);
    }
    if (reserved && 'directAuthorizationDeadline' in reserved) {
      if (enqueue) return;
      return queuedMint(`Your NFC claim is queued until the earlier wallet authorization expires on ${chainId === 1 ? 'Ethereum' : 'Sepolia'}.`);
    }
  }
  if (reserved) {
    if (!('rejection' in reserved)) return done(reserved, id);
    await clear(id);
    const {code, message, details} = reserved.rejection;
    const failure = new EthereumApiError(code, message, {...(details && typeof details === 'object' ? details : {}), claimAccepted:false});
    if (id !== requestId) return reject(requestId, failure);
    throw failure;
  }
  if (enqueue) {
    if (inserted) enqueue();
    return;
  }
  let safe;
  try {
    safe = await passkeySponsorRpc(context.env, sponsor => sponsor.ensureWallet({
      wallet: key(row), claim: { tokenId, contractAddress, codeHash, requestId:id },
    }), chainId);
  } catch (error) {
    if (retryableTarotMintError(error)) return queuedMint('Your NFC claim is queued until wallet sponsorship is available.');
    if (error instanceof EthereumApiError) return reject(id, error);
    throw error;
  }
  if (safe.address.toLowerCase() !== row.address || safe.status === 'failed') {
    return reject(id, new EthereumApiError('failed-precondition', safe.error || 'Could not verify this wallet.'));
  }
  if (sender.setPasskeyRecoveryMessage) {
    const message = safe.status === 'recovery-required' ? safe.error || 'Wallet deployment needs operator attention.' : null;
    await sender.setPasskeyRecoveryMessage(reservation, message);
  }
  if (safe.status !== 'ready') {
    const recovery = safe.status === 'recovery-required';
    return queuedMint(recovery ? safe.error || 'Wallet deployment needs operator attention.' : chainId === 1
      ? 'Waiting for Ethereum to finalize your wallet before claiming your NFTs.' : undefined, recovery);
  }
  context.signal.throwIfAborted();
  let result;
  try {
    result = await claimTarot(context, {tokenId, recipient: row.address, requestId: id}, codeHash, 'passkey');
  } catch (error) {
    if (error instanceof EthereumApiError && error.details && typeof error.details === 'object' &&
      'claimAccepted' in error.details && error.details.claimAccepted === false) {
      if ('requestNotDispatched' in error.details && error.details.requestNotDispatched === true) throw error;
      await clear(id);
      if (id !== requestId) return reject(requestId, error);
    } else if (retryableTarotMintError(error)) return queuedMint('Your NFC claim is queued until mint sponsorship is available.');
    throw error;
  }
  return done(result.backendClaim, id);
}

type QueuedMint = MintWallet & {collection:string; retired:number; token_id:number; request_id:string; pending_code_hash:string};
type HistoricalMint = Pick<QueuedMint,'address'|'collection'|'token_id'|'request_id'> & {pending_code_hash:null};

async function settleRetiredMint(context: Context, item: QueuedMint) {
  const chainId = contextChainId(context);
  const result = await claimRelayer(context).reject({
    chainId, contractAddress:item.collection, tokenId:item.token_id, requestId:item.request_id,
    codeHash:item.pending_code_hash, passkeyWallet:item.address,
    failure:{code:'failed-precondition', message:'This NFC collection was retired before the claim completed.'},
  });
  const match = 'WHERE network=? AND collection=? AND wallet=? AND token_id=? AND request_id=? AND pending_code_hash=?';
  if ('rejection' in result && result.rejection.details && typeof result.rejection.details === 'object' &&
    'requestNotDispatched' in result.rejection.details && result.rejection.details.requestNotDispatched === true) {
    throw new EthereumApiError('unavailable', 'Could not settle the retired claim reservation.');
  }
  if (!('rejection' in result) && (result.requestId !== item.request_id || result.recipient.toLowerCase() !== item.address)) {
    throw new EthereumApiError('unavailable', 'Could not verify the retired claim request.');
  }
  const sql = 'rejection' in result ? 'DELETE FROM passkey_nfc_claims' :
    'UPDATE passkey_nfc_claims SET pending_code_hash=NULL, retry_at_ms=NULL';
  await context.env.OPS_DB.prepare(sql + ' ' + match)
    .bind(passkeyNetwork(chainId), item.collection, item.address, item.token_id, item.request_id, item.pending_code_hash).run();
}

export async function reconcilePasskeyMints(env: Env, signal: AbortSignal, options: ReconciliationOptions & {
  nowMs?: number; fetch?: typeof fetch;
} = {}) {
  const summary = emptyReconciliationResult();
  signal.throwIfAborted();
  const results = await Promise.allSettled(PASSKEY_CHAINS.map(chainId => reconcileNetworkMints(env, signal, chainId, summary, options)));
  signal.throwIfAborted();
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Could not reconcile wallet claims.');
  return summary;
}

async function reconcileNetworkMints(env: Env, signal: AbortSignal, chainId: PasskeyChainId, summary: ReturnType<typeof emptyReconciliationResult>,
  options: ReconciliationOptions & {nowMs?: number; fetch?: typeof fetch}) {
  const config = tarotConfig(env, chainId === 11155111);
  const sponsorship = chainId === 1 ? env.ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED : env.ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED;
  const enabled = config.enabled && passkeysEnabled(env, chainId) && sponsorship === 'true';
  const network = passkeyNetwork(chainId);
  const now = options.nowMs ?? Date.now();
  // The network literal matches the partial index. likely() favors the retry range over a network-wide scan.
  const due = await env.OPS_DB.prepare(`SELECT i.wallet AS address, i.collection, i.token_id, i.request_id, i.pending_code_hash, c.x, c.y,
      r.contract_address IS NOT NULL AS retired, i.retry_at_ms AS due_ms
    FROM passkey_nfc_claims i LEFT JOIN passkey_wallets w ON w.network = i.network AND w.address = i.wallet
    LEFT JOIN passkey_credentials c ON c.user_id = w.user_id AND c.credential_id = w.signing_credential_id
    LEFT JOIN dmx_retired_sepolia_deployments r ON r.chain_id = ? AND r.contract_address = i.collection
    WHERE i.network = ? AND i.collection IN (SELECT ? UNION ALL SELECT contract_address FROM dmx_retired_sepolia_deployments WHERE chain_id = ?)
      AND (r.contract_address IS NOT NULL OR c.credential_id IS NOT NULL) AND i.pending_code_hash IS NOT NULL AND i.retry_at_ms <= ?
    UNION ALL SELECT wallet,collection,token_id,request_id,pending_code_hash,NULL,NULL,0,retry_at_ms AS due_ms
      FROM passkey_nfc_claims
      WHERE likely(network='${network}') AND pending_code_hash IS NULL AND finalized=0 AND retry_at_ms<=?
    ORDER BY due_ms LIMIT 8`).bind(chainId, network, enabled ? config.contractAddress : null, chainId, now, now)
    .all<(QueuedMint | HistoricalMint) & {due_ms: number}>();
  for (const item of due.results) {
    signal.throwIfAborted();
    const firstHistoricalRead = item.pending_code_hash === null && item.due_ms === 0;
    const leaseUntil = now + (firstHistoricalRead ? TAROT_AUTHORIZATION_TTL_SECONDS * 1000 : 60_000);
    const lease = await env.OPS_DB.prepare(`UPDATE passkey_nfc_claims SET retry_at_ms = ? WHERE network = ? AND collection = ?
      AND wallet = ? AND token_id = ? AND request_id = ? AND pending_code_hash IS ? AND retry_at_ms = ?`)
      .bind(leaseUntil, network, item.collection, item.address, item.token_id, item.request_id, item.pending_code_hash, item.due_ms).run();
    if (!lease.meta.changes) continue;
    try {
      const context: Context = {env, config, signal, nowMs:now, fetch:options.fetch ?? fetch, providerLane:'background'};
      if (item.pending_code_hash === null) {
        const status = await claimRelayer(context).status({chainId, contractAddress:item.collection, tokenId:item.token_id,
          requestId:item.request_id, indexedWallet:item.address});
        if ((!status && firstHistoricalRead) || (status && status.requestId === item.request_id && status.recipient.toLowerCase() === item.address &&
          !(status.state === 'confirmed' && status.finalized) && !status.indexedMintObserved)) {
          throw new EthereumApiError('unavailable','The claim observer is not ready.');
        }
        await env.OPS_DB.prepare(`UPDATE passkey_nfc_claims SET retry_at_ms=NULL WHERE network=? AND collection=? AND wallet=?
          AND token_id=? AND request_id=? AND pending_code_hash IS NULL AND retry_at_ms=?`)
          .bind(network,item.collection,item.address,item.token_id,item.request_id,leaseUntil).run();
      } else if (item.retired) await settleRetiredMint(context, item);
      else await advanceMint(context, item, item.token_id, item.request_id, item.pending_code_hash, true);
      recordReconciliationOutcome(summary, 'completed');
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof EthereumApiError) {
        const rejected = error.details && typeof error.details === 'object' && 'claimAccepted' in error.details && error.details.claimAccepted === false;
        recordReconciliationOutcome(summary, rejected ? 'skipped' : 'deferred');
      } else {
        recordReconciliationOutcome(summary, 'failed');
        console.error({event:'passkey_nfc_mint_retry_failed', errorName:error instanceof Error ? error.name : 'UnknownError'});
      }
    }
    reportReconciliationResult(summary, options.onResult);
  }
}

async function confirmed(context: Context, row: PasskeyIdentity, entry: ClaimEntry) {
  if (entry.finalized) return true;
  const claim = await claimRelayer(context).status({
    chainId: contextChainId(context), contractAddress: entry.collection, tokenId: entry.token_id, requestId: entry.request_id, indexedWallet:row.address,
  });
  if (!claim || claim.requestId !== entry.request_id || claim.recipient.toLowerCase() !== row.address ||
    (claim.state !== 'confirmed' && !claim.indexedMintFinalized)) return false;
  if (claim.indexedMintFinalized || claim.finalized) {
    await context.env.OPS_DB.prepare(`UPDATE passkey_nfc_claims SET finalized = 1
      WHERE network = ? AND collection = ? AND wallet = ? AND token_id = ? AND request_id = ?`)
      .bind(passkeyNetwork(contextChainId(context)), entry.collection, row.address, entry.token_id, entry.request_id).run();
  }
  return true;
}

export async function openTransfers(db: D1Database, row: PasskeyIdentity, after = '') {
  const {results} = await db.prepare(`SELECT intent_id, collection, token_id, recipient FROM passkey_transfer_intents
    WHERE user_id = ? AND network = ? AND intent_id > ? AND reconcile_at_ms IS NOT NULL AND terminal_result IS NULL
    ORDER BY intent_id LIMIT ?`).bind(row.user_id, passkeyNetwork(identityChainId(row)), after, PAGE_SIZE + 1)
    .all<Pick<Intent, 'intent_id' | 'collection' | 'token_id' | 'recipient'>>();
  const tickets = results.slice(0, PAGE_SIZE).map(item => ({
    operationId: item.intent_id, recipient: item.recipient,
    asset: {collection: item.collection, tokenId: item.token_id, kind: item.token_id > TAROT_RECEIPT_OFFSET ? 'receipt' : 'card'},
  }));
  return { tickets, nextCursor: results.length > PAGE_SIZE ? tickets[PAGE_SIZE - 1].operationId : null };
}

export async function inventory(context: Context, row: PasskeyIdentity, page: InventoryPage = {}) {
  requireWalletNetwork(context, row);
  const chainId = contextChainId(context);
  const network = passkeyNetwork(chainId);
  const active = context.config.contractAddress;
  const columns = 'SELECT collection, token_id, request_id, finalized FROM passkey_nfc_claims';
  const query = page.allCollections
    ? context.env.OPS_DB.prepare(`${columns} WHERE network = ? AND wallet = ? AND (collection, token_id) > (?, ?)
        ORDER BY collection, token_id LIMIT ?`)
      .bind(network, row.address, page.cursor?.collection.toLowerCase() ?? '', page.cursor?.tokenId ?? 0, PAGE_SIZE + 1)
    : context.env.OPS_DB.prepare(`${columns} WHERE network = ? AND wallet = ? AND collection = ? AND token_id > ?
        ORDER BY token_id LIMIT ?`).bind(network, row.address, active, page.cursor ?? 0, PAGE_SIZE + 1);
  const found = await query.all<ClaimEntry>();
  const entries = found.results.slice(0, PAGE_SIZE);
  const groups = new Map<string, number[]>();
  for (const entry of entries) {
    if (!await confirmed(context, row, entry)) continue;
    const ids = groups.get(entry.collection) ?? [];
    ids.push(entry.token_id, tarotReceiptTokenId(entry.token_id));
    groups.set(entry.collection, ids);
  }
  const assets = [];
  for (const [collection, tokenIds] of groups) {
    const held = await passkeySponsorRpc(context.env, sponsor => sponsor.ownership({ wallet: key(row), collection, tokenIds }), chainId);
    for (const tokenId of held) {
      assets.push({ tokenId, kind: tokenId > TAROT_RECEIPT_OFFSET ? 'receipt' : 'card', ...(page.allCollections ? { collection } : {}) });
    }
  }
  const last = entries.at(-1);
  const nextCursor = last && found.results.length > PAGE_SIZE
    ? page.allCollections ? {collection: last.collection, tokenId: last.token_id} : last.token_id
    : null;
  return { ...walletSummary(row, chainId), collection: active, assets, nextCursor };
}

export async function prepareTransfer(context: Context, row: PasskeyIdentity, tokenId: number, recipient: string,
  collection = context.config.contractAddress, review?: PasskeyApprovalReview, replacingOperationId?: string) {
  requireWalletNetwork(context, row);
  const chainId = contextChainId(context);
  const network = passkeyNetwork(chainId);
  if (chainId === 1) requirePasskeysEnabled(context.env, chainId);
  if (!collection) throw new EthereumApiError('unavailable', 'This collection is unavailable.');
  const entry = await context.env.OPS_DB.prepare(`SELECT collection, token_id, request_id, finalized FROM passkey_nfc_claims
    WHERE network = ? AND collection = ? AND wallet = ? AND token_id = ?`)
    .bind(network, collection, row.address, sourceCard(tokenId)).first<ClaimEntry>();
  if (!entry || !await confirmed(context, row, entry)) throw new EthereumApiError('permission-denied', 'Only NFTs claimed into this wallet can be transferred here.');
  const monsWallet = await context.env.OPS_DB.prepare('SELECT 1 FROM passkey_wallets WHERE network = ? AND address = ?')
    .bind(network, recipient.toLowerCase()).first();
  if (monsWallet) throw new EthereumApiError('failed-precondition', 'Choose a different wallet. Mons passkey wallets can only manage NFTs they claimed.');
  const challengeId = crypto.randomUUID();
  const earlier = replacingOperationId && await context.env.OPS_DB.prepare(
    'SELECT safe_nonce, safe_hash FROM passkey_transfer_intents WHERE intent_id = ? AND user_id = ? AND network = ?')
    .bind(replacingOperationId, row.user_id, network).first<{safe_nonce:string;safe_hash:string}>();
  if (replacingOperationId && !earlier) throw new EthereumApiError('failed-precondition', 'Refresh your NFTs to check the outcome of the earlier transfer.');
  const expectedNonce = review?.nonce;
  const prepared = await passkeySponsorRpc(context.env, sponsor => sponsor.prepareSequencedTransfer({ wallet: key(row), collection, tokenId, recipient,
    intentId: challengeId, expectedNonce }), chainId);
  if ((expectedNonce !== undefined && prepared.nonce !== expectedNonce) || (earlier && BigInt(prepared.nonce) > BigInt(earlier.safe_nonce))) {
    throw new EthereumApiError('failed-precondition', 'Wait for the earlier transfer to settle, then review your NFTs.');
  }
  if (prepared.collection.toLowerCase() !== collection || prepared.safeAddress.toLowerCase() !== row.address ||
    prepared.intentId !== challengeId || prepared.tokenId !== tokenId || prepared.recipient.toLowerCase() !== recipient ||
    passkeySafeTransfer(getAddress(row.address), getAddress(collection), tokenId, recipient, prepared.nonce, challengeId, chainId).transfer.hash !== prepared.hash) {
    throw new EthereumApiError('unavailable', 'Could not verify this transfer.');
  }
  const outstanding = prepared.outstandingApprovals ?? [];
  if ((review && !outstanding.length) || (earlier && !outstanding.some(approval => approval.hash === earlier.safe_hash && approval.nonce === earlier.safe_nonce))) {
    throw new EthereumApiError('failed-precondition', 'Wait for the earlier transfer to settle, then review your NFTs.');
  }
  const digest = passkeySequenceReviewDigest(row.address, prepared.nonce, outstanding, chainId);
  if (digest && digest !== review?.digest) {
    throw new EthereumApiError('failed-precondition', 'Review the earlier approvals before continuing.',
      {kind: 'passkey-outstanding-approvals', nonce: prepared.nonce, approvals: outstanding});
  }
  const options = await generateAuthenticationOptions({ rpID: PASSKEY_RPID, userVerification: 'required', timeout: PASSKEY_CHALLENGE_MS,
    challenge: Uint8Array.from(Buffer.from(prepared.hash.slice(2), 'hex')), allowCredentials: [{ id: row.credential_id }] });
  await context.env.OPS_DB.prepare(`INSERT INTO passkey_transfer_intents
    (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,expires_at_ms,digest_version,acknowledged_approvals)
    VALUES (?,?,?,?,?,?,?,?,?,?,2,?)`)
    .bind(challengeId, row.user_id, network, collection, tokenId, recipient, prepared.nonce, prepared.hash,
      context.nowMs + PASSKEY_CHALLENGE_MS, context.nowMs + PASSKEY_CHALLENGE_MS + RETENTION_MS,
      digest ? JSON.stringify(['review-v2', digest]) : null).run();
  return { challengeId, options, digestVersion: 2, reviewVersion: 2, ...walletSummary(row, chainId), collection, tokenId, recipient, nonce: prepared.nonce };
}

function transferResult(id: string, status: PasskeySafeTransferStatus) {
  const consumed = status.status === 'failed' && status.safeNonceConsumed === true;
  if (status.status === 'failed' && status.transactionHash && !consumed) {
    return { operationId: id, state: 'recovery-required' as const, transactionHash: status.transactionHash,
      error: 'Checking whether the wallet approval is still active.' };
  }
  return { operationId: id, state: status.status, transactionHash: status.transactionHash,
    ...(status.approvalOutstanding === true ? { approvalOutstanding: true } : {}),
    ...(consumed ? { safeNonceConsumed: true } : {}),
    ...(status.status === 'failed' && status.transactionHash === null && !consumed ? {privateApprovalClosed:true} : {}),
    ...(status.error ? { error: status.error } : status.status === 'failed' && status.transactionHash ? { error: FAILED_TRANSFER } : {}) };
}

async function recordTransferStatus(db: D1Database, intent: Intent, status: PasskeySafeTransferStatus, now: number) {
  const id = intent.intent_id;
  if (status.hash !== intent.safe_hash) throw new EthereumApiError('unavailable', 'Could not verify the saved transfer status.');
  const result = transferResult(id, status);
  const pendingMainnetSignature = intent.network === 'eip155:1' && status.transactionHash === null && intent.deadline_ms > now;
  let update: D1PreparedStatement;
  if (result.state === 'confirmed' || result.state === 'failed') {
    const safeToClose = result.state === 'confirmed' || result.safeNonceConsumed;
    const guard = safeToClose ? '' : ' AND approval_tracking NOT IN (1,3)';
    update = db.prepare(`UPDATE passkey_transfer_intents SET terminal_result = ?, authorization = NULL, reconcile_at_ms = NULL, expires_at_ms = ?
      WHERE intent_id = ? AND safe_hash = ? AND terminal_result IS NULL${guard}`).bind(JSON.stringify(result), now + RETENTION_MS, id, intent.safe_hash);
  } else {
    const historical = intent.approval_tracking === 1 || intent.approval_tracking === 3;
    const admitted = historical && status.transactionHash ? [status.transactionHash.toLowerCase()] : [];
    const evidence = admitted.length ? ', sponsor_admission_hash = coalesce(sponsor_admission_hash, ?)' : '';
    update = db.prepare(`UPDATE passkey_transfer_intents SET ${pendingMainnetSignature ? '' : 'authorization = NULL, '}expires_at_ms = NULL, reconcile_at_ms = ?${evidence}
      WHERE intent_id = ? AND safe_hash = ? AND terminal_result IS NULL AND (authorization IS NOT NULL OR reconcile_at_ms IS NULL)`)
      .bind(now + 300_000, ...admitted, id, intent.safe_hash);
  }
  const [, stored] = await db.batch<{terminal_result:string|null; retained:number}>([update,
    db.prepare('SELECT terminal_result, authorization IS NOT NULL AS retained FROM passkey_transfer_intents WHERE intent_id = ? AND safe_hash = ?')
      .bind(id, intent.safe_hash)]);
  const current = stored.results[0];
  if (!current) throw new EthereumApiError('unavailable', 'Could not verify the saved transfer status.');
  if (current.terminal_result) return JSON.parse(current.terminal_result) as ReturnType<typeof transferResult>;
  if (result.state === 'failed' || result.state === 'confirmed' || current.retained && status.transactionHash === null &&
    !(pendingMainnetSignature && intent.approval_tracking === 2)) {
    return transferResult(id,{hash:status.hash,status:'recovery-required',transactionHash:status.transactionHash,
      approvalOutstanding:true,error:'An earlier approval may still send this NFT. Checking the finalized Safe nonce.'});
  }
  return result;
}

function approvedTransfer(intent: Intent, wallet: PasskeySafeKey) {
  const saved = JSON.parse(intent.authorization!) as PasskeySafeAssertion | {version:2; assertion:PasskeySafeAssertion};
  const acknowledged: string[] = intent.acknowledged_approvals ? JSON.parse(intent.acknowledged_approvals) : [];
  return { wallet, collection: intent.collection, tokenId: intent.token_id, recipient: intent.recipient, nonce: intent.safe_nonce,
    assertion: 'version' in saved ? saved.assertion : saved, deadlineMs: intent.deadline_ms,
    ...(acknowledged[0] === 'review-v2' ? {sequenceReviewDigest: acknowledged[1]} :
      acknowledged[0] === 'review-v1' ? {reviewDigest: acknowledged[1]} :
      acknowledged.length ? {acknowledgedApprovals: acknowledged} : {}),
    ...(intent.digest_version === 2 ? {intentId: intent.intent_id} : {legacyOperationId: intent.intent_id}) };
}

type TransferEnv = Pick<Env, 'OPS_DB' | 'PASSKEY_SAFE_SPONSOR'>;

async function observedTransfer(env: TransferEnv, holder: PasskeySafeKey & {address:string}, intent: Intent) {
  const wallet = key(holder);
  const chainId = identityChainId(intent);
  if (intent.approval_tracking !== 1 && intent.approval_tracking !== 3) {
    return passkeySponsorRpc(env, sponsor => sponsor.transferStatus({wallet, hash:intent.safe_hash, deadlineMs:intent.deadline_ms}), chainId);
  }
  const {transfer} = passkeySafeTransfer(getAddress(holder.address), getAddress(intent.collection), intent.token_id,
    intent.recipient, intent.safe_nonce, intent.digest_version === 2 ? intent.intent_id : undefined, chainId);
  if (transfer.hash !== intent.safe_hash) throw new Error('Stored Safe approval does not match its transfer.');
  const status = await passkeySponsorRpc(env, sponsor => sponsor.observeHistoricalApproval({wallet, transfer}), chainId);
  if (intent.approval_tracking === 1) {
    await env.OPS_DB.prepare('UPDATE passkey_transfer_intents SET approval_tracking = 3 WHERE intent_id = ? AND safe_hash = ? AND approval_tracking = 1')
      .bind(intent.intent_id, intent.safe_hash).run();
  }
  return status;
}

async function armApproval(env: TransferEnv, intent: Intent) {
  if (await passkeySponsorRpc(env, sponsor => sponsor.watchSequencedApproval({
    id:intent.intent_id, hash:intent.safe_hash, deadlineMs:intent.deadline_ms,
  }), identityChainId(intent)) !== true) throw new EthereumApiError('unavailable', 'Wallet sponsorship is temporarily unavailable.');
}

function canResumeHistoricalApproval(status: PasskeySafeTransferStatus, intent: Intent, now: number) {
  return status.approvalOutstanding === true && status.transactionHash === null && intent.authorization !== null && intent.deadline_ms > now;
}

export async function retryPasskeyApproval(db: D1Database, id: string, hash: string, deadlineMs: number,
  submit: (input: ReturnType<typeof approvedTransfer>) => Promise<PasskeySafeTransferStatus>, chainId: PasskeyChainId = 11155111) {
  const intent = await db.prepare(`SELECT i.*,c.x,c.y FROM passkey_transfer_intents i
    JOIN passkey_wallets w ON w.user_id = i.user_id AND w.network = i.network
    JOIN passkey_credentials c ON c.credential_id = w.signing_credential_id AND c.user_id = w.user_id
    WHERE i.intent_id = ? AND i.safe_hash = ? AND i.deadline_ms = ? AND i.network = ?`)
    .bind(id, hash, deadlineMs, passkeyNetwork(chainId)).first<Intent & PasskeySafeKey>();
  if (!intent) return false;
  if (intent.terminal_result || (!intent.authorization && intent.reconcile_at_ms !== null)) return true;
  if (!intent.authorization) return false;
  const result = await submit(approvedTransfer(intent, key(intent)));
  if (canResumeHistoricalApproval(result, intent, Date.now())) return false;
  const recorded = await recordTransferStatus(db, intent, result, Date.now());
  return !(recorded.approvalOutstanding && intent.authorization && intent.deadline_ms > Date.now());
}

export async function finishTransfer(context: Context, row: PasskeyIdentity, id: string, response?: AuthenticationResponseJSON, expectedWallet?: string) {
  requireWalletNetwork(context, row);
  const chainId = contextChainId(context);
  const network = passkeyNetwork(chainId);
  if (expectedWallet) requireExpectedWallet(row, expectedWallet);
  const db = context.env.OPS_DB;
  const read = () => db.prepare('SELECT * FROM passkey_transfer_intents WHERE intent_id = ? AND user_id = ? AND network = ?')
    .bind(id, row.user_id, network).first<Intent>();
  let intent = await read();
  if (!intent) {
    if (expectedWallet) throw new EthereumApiError('not-found', 'Transfer not found.', {kind: 'passkey-transfer-not-found'});
    throw new EthereumApiError('failed-precondition', 'Sign in with the wallet you used to approve this transfer.');
  }
  const clock = () => Math.max(context.nowMs, Date.now());
  if (intent.terminal_result) return JSON.parse(intent.terminal_result) as ReturnType<typeof transferResult>;
  const inProgress = () => ({ operationId: id, state: 'pending' as const, transactionHash: null });
  const latestProgress = async (status?: PasskeySafeTransferStatus | null) => {
    const current = await db.prepare('SELECT terminal_result FROM passkey_transfer_intents WHERE intent_id=?').bind(id).first<{terminal_result:string|null}>();
    if (!current) throw new EthereumApiError('unavailable', 'Could not verify the saved transfer status.');
    if (current.terminal_result) return JSON.parse(current.terminal_result) as ReturnType<typeof transferResult>;
    return status ? transferResult(id,status) : inProgress();
  };
  const rejectAssertion = async () => {
    const rejected = {operationId:id, state:'failed' as const, transactionHash:null, privateApprovalClosed:true,
      assertionRejected:true, error:'Your passkey approval could not be verified. Review the transfer and approve it again.'};
    await db.prepare(`UPDATE passkey_transfer_intents SET terminal_result=?, expires_at_ms=?
      WHERE intent_id=? AND user_id=? AND network=? AND approval_tracking=0 AND digest_version=2
      AND authorization IS NULL AND reconcile_at_ms IS NULL AND terminal_result IS NULL`)
      .bind(JSON.stringify(rejected), clock() + RETENTION_MS, id, row.user_id, network).run();
    return latestProgress();
  };
  const historical = intent.approval_tracking === 1 || intent.approval_tracking === 3;
  if (!historical && intent.digest_version === 1 && intent.reconcile_at_ms === null && !intent.authorization) {
    if (intent.deadline_ms <= clock()) return {operationId: id, state: 'failed' as const, transactionHash: null, privateApprovalClosed: true, error: 'This transfer approval expired.'};
    if (response) throw new EthereumApiError('failed-precondition', 'Refresh the wallet to prepare a new transfer.');
    return {operationId: id, state: 'prepared' as const, transactionHash: null};
  }
  if (!historical && intent.reconcile_at_ms === null && !response && intent.deadline_ms > clock()) {
    return { operationId: id, state: 'prepared' as const, transactionHash: null };
  }
  const wallet = key(row);
  const { safe_hash: hash, deadline_ms: deadlineMs } = intent;
  const prior = await observedTransfer(context.env, row, intent);
  if (prior && !canResumeHistoricalApproval(prior, intent, clock())) return recordTransferStatus(db, intent, prior, clock());
  if (deadlineMs <= clock()) return latestProgress(prior);
  if (intent.digest_version !== 2 && !intent.authorization) {
    if (response) throw new EthereumApiError('failed-precondition', 'Refresh the wallet to prepare a new transfer.');
    return latestProgress(prior);
  }
  let armed = false;
  if (!intent.authorization && intent.reconcile_at_ms === null && response) {
    requirePasskeysEnabled(context.env, chainId);
    let count: number;
    try { count = await verifyPasskeyAssertion(row, response, Buffer.from(hash.slice(2), 'hex').toString('base64url')); }
    catch (error) {
      if (error instanceof EthereumApiError && error.code === 'unauthenticated') return rejectAssertion();
      throw error;
    }
    const authorization = JSON.stringify({version:2, assertion:{response:{clientDataJSON:response.response.clientDataJSON,
      authenticatorData:response.response.authenticatorData, signature:response.response.signature}}});
    await armApproval(context.env, intent);
    armed = true;
    const [accepted] = await db.batch([db.prepare(`UPDATE passkey_transfer_intents
      SET authorization = ?, approval_tracking = 2, expires_at_ms = NULL, reconcile_at_ms = deadline_ms WHERE intent_id = ?
      AND reconcile_at_ms IS NULL AND terminal_result IS NULL AND deadline_ms > ? AND EXISTS (${freshPasskeyCounter})`)
      .bind(authorization, id, clock(), row.credential_id, count), recordAcceptedCounter(db, row.credential_id, count)]);
    if (accepted.meta.changes === 1) intent.authorization = authorization;
    else {
      intent = await read();
      if (intent?.terminal_result) return JSON.parse(intent.terminal_result) as ReturnType<typeof transferResult>;
      if (intent && !intent.authorization && intent.reconcile_at_ms === null && deadlineMs > clock()) {
        return rejectAssertion();
      }
    }
  }
  if (!intent?.authorization || deadlineMs <= clock()) return latestProgress(prior);
  if (!armed) await armApproval(context.env, intent);
  const approved = approvedTransfer(intent, wallet);
  const status = await passkeySponsorRpc(context.env, sponsor => sponsor.submitSequencedTransfer(approved), chainId).catch(error => {
    if (error instanceof EthereumApiError && (error.code === 'unavailable' || error.code === 'resource-exhausted' ||
      error.code === 'failed-precondition' && error.message === 'A transaction from this wallet is already pending.')) return null;
    throw error;
  });
  if (!status) return latestProgress(prior);
  if (canResumeHistoricalApproval(status, intent, clock())) return latestProgress(status);
  return recordTransferStatus(db, intent, status, clock());
}

const logDiscoveryFailure = reconciliationLogger(entry => console.error(entry));

export async function reconcilePasskeyTransfers(env: TransferEnv, now: number, signal: AbortSignal) {
  const db = env.OPS_DB;
  signal.throwIfAborted();
  try {
    const work = await db.prepare(PASSKEY_TRANSFER_WORK_SQL).bind(now, ...PASSKEY_CHAINS.map(passkeyNetwork)).first<{ due: number }>();
    if (work?.due === 0) return false;
  } catch (error) {
    logDiscoveryFailure({ event: 'passkey_transfer_probe_failed', error: reconciliationErrorSummary(error) });
  }
  signal.throwIfAborted();
  const cleared = await db.prepare(`UPDATE passkey_transfer_intents SET authorization = NULL, expires_at_ms = NULL,
    reconcile_at_ms = coalesce(reconcile_at_ms, deadline_ms) WHERE rowid IN
    (SELECT rowid FROM passkey_transfer_intents WHERE authorization IS NOT NULL AND deadline_ms <= ? ORDER BY deadline_ms LIMIT 500)`).bind(now).run();
  const results = await Promise.allSettled(PASSKEY_CHAINS.map(chainId => reconcileNetworkTransfers(env, now, signal, chainId)));
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Could not reconcile pending wallet transfers.');
  return cleared.meta.changes === 500 || results.some(result => result.status === 'fulfilled' && result.value);
}

async function reconcileNetworkTransfers(env: TransferEnv, now: number, signal: AbortSignal, chainId: PasskeyChainId) {
  const db = env.OPS_DB;
  const due = await db.prepare(DUE_PASSKEY_TRANSFERS_SQL)
    .bind(passkeyNetwork(chainId), now).all<Intent & PasskeySafeKey & {address:string}>();
  const failures = [];
  for (const item of due.results) {
    signal.throwIfAborted();
    const lease = await db.prepare('UPDATE passkey_transfer_intents SET reconcile_at_ms = ? WHERE intent_id = ? AND reconcile_at_ms <= ?')
      .bind(now + 300_000, item.intent_id, now).run();
    if (lease.meta.changes !== 1) continue;
    try {
      const status = await observedTransfer(env, item, item);
      if (status && canResumeHistoricalApproval(status, item, now)) await armApproval(env, item);
      else if (status) await recordTransferStatus(db, item, status, now);
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'Could not reconcile pending wallet transfers.');
  return due.results.length === PASSKEY_TRANSFER_BATCH_SIZE;
}
