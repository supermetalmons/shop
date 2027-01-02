import * as cards from '../../../../shared/ethereum/tarotCards.generated.js';
import { ethereumSignerAddress, signDigest } from '../../../../shared/ethereum/crypto.js';
import { DMX_MAX_CARDS } from '../../../../shared/ethereum/dmx.js';
import {
  TAROT_AUTHORIZATION_TTL_SECONDS, TAROT_MAX_CARDS, TAROT_RECEIPT_OFFSET,
  decodeTarotClaimInput, encodeTarotClaim, resolveTarotConfig, tarotCodeHashInput, tarotReceiptTokenId,
  type TarotConfig, type TarotConfirmResponse, type TarotFinalizedState, type TarotPrepareResponse,
} from '../../../../shared/ethereum/tarot.js';
import { TAROT_CLAIMED_TOPIC, tarotClaimDigest } from '../../../../shared/ethereum/tarotCrypto.js';
import { EthereumApiError } from './ethereumError.js';
import type { EthereumProviderEnvironment } from './ethereumProvider.js';
import {
  ethereumBlockSnapshot, ethereumCallBatch, rpcInteger,
  verifyEthereumBlockSnapshot, type EthereumReadContext, type EthereumTimedBlockSnapshot,
} from './ethereumRuntime.js';
import { readEthereumTransactionInclusion } from './ethereumTransactionInclusion.js';
import { matchesSha256Hex } from './sessionSecrets.js';
import type { TarotClaimRelayerNamespace } from './tarotClaimRelayer.js';
import { isDmxSaleSigningFenced, readDmxPaidClaimActivation, type DmxPaidClaimReference } from './dmxPaidClaimActivation.js';

export type TarotEnvironment = Pick<Env,
  'OPS_DB' | 'ALCHEMY_MI_NOTE_API_KEY' | 'ETHEREUM_111K_RPC_URL' |
  'ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS' | 'ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK' | 'ETHEREUM_TAROT_SEPOLIA_ENABLED' |
  'TAROT_ACCESS_IP_RATE_LIMITER' | 'TAROT_PREPARE_RATE_LIMITER' | 'TAROT_CONFIRM_IP_RATE_LIMITER'
> & EthereumProviderEnvironment & Partial<Pick<Env, 'ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET' |
  'ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS' | 'ETHEREUM_TAROT_MAINNET_DEPLOYMENT_BLOCK' | 'ETHEREUM_TAROT_MAINNET_ENABLED' |
  'ETHEREUM_TAROT_MAINNET_SIGNER_SECRET' | 'ETHEREUM_TAROT_MAINNET_RELAYER_SECRET' | 'ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET' |
  'ETHEREUM_TAROT_MAINNET_SPONSORSHIP_ENABLED' | 'ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED' |
  'ETHEREUM_TAROT_MAINNET_MAX_CLAIM_FEE_WEI' | 'ETHEREUM_TAROT_SEPOLIA_MAX_CLAIM_FEE_WEI'>> &
  { TAROT_CLAIM_RELAYER?: TarotClaimRelayerNamespace; ETHEREUM_SEPOLIA_PASSKEYS_ENABLED?: string; ETHEREUM_MAINNET_PASSKEYS_ENABLED?: string };

export type TarotContext = EthereumReadContext & { env: TarotEnvironment; config: TarotConfig; nowMs: number };
type State = { blockNumber: number; blockHash: string; timestamp: number; signer: string; claimed: boolean; mintingPaused: boolean };
type CodeRow = { code_hash: string; revoked_at_ms: number | null };
const HASH = /^0x[0-9a-fA-F]{64}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const ZERO_WORD = `0x${'0'.repeat(64)}`;
const TRANSFER_TOPIC = cards.Transfer.topic;

function unavailable(): never {
  throw new EthereumApiError('unavailable', 'Tarot Cards are temporarily unavailable.');
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailable();
  return value as Record<string, unknown>;
}

function readContext(context: TarotContext): EthereumReadContext {
  return { ...context, config: { ...context.config, enabled: !!context.config.contractAddress } };
}

export function tarotSigner(context: TarotContext): { secret: string; address: string } | null {
  const secret = (context.config.testnet
    ? context.env.ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET : context.env.ETHEREUM_TAROT_MAINNET_SIGNER_SECRET)?.trim();
  if (!secret) return null;
  try { return { secret, address: ethereumSignerAddress(secret) }; } catch { return null; }
}

async function codeRow(context: TarotContext, tokenId: number): Promise<CodeRow | null> {
  const contractAddress = context.config.contractAddress;
  if (!contractAddress) return unavailable();
  let row: CodeRow | null;
  if (context.config.testnet) {
    const retired = await context.env.OPS_DB.prepare(`SELECT 1 FROM dmx_retired_sepolia_deployments
      WHERE chain_id = ? AND contract_address = ?`)
      .bind(context.config.chainId, contractAddress).first();
    if (retired) return unavailable();
    row = await context.env.OPS_DB.prepare(`SELECT code_hash, revoked_at_ms FROM tarot_claim_codes
      WHERE chain_id = ? AND contract_address = ? AND token_id = ?`)
      .bind(context.config.chainId, contractAddress, tokenId).first<CodeRow>();
  } else {
    const batch = await context.env.OPS_DB.prepare(`SELECT batch_id,chain_id,status,contract_address,credential_count,
      verified_at_ms,bound_at_ms FROM dmx_mainnet_claim_batches WHERE collection_key = ?`)
      .bind('dmx-mainnet-v1').first<Record<string, unknown>>();
    if (!batch || batch.chain_id !== 1 || batch.status !== 'bound' || batch.contract_address !== contractAddress ||
      batch.credential_count !== TAROT_MAX_CARDS || typeof batch.batch_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(batch.batch_id) ||
      !Number.isSafeInteger(batch.verified_at_ms) || Number(batch.verified_at_ms) < 0 ||
      !Number.isSafeInteger(batch.bound_at_ms) || Number(batch.bound_at_ms) < Number(batch.verified_at_ms)) return unavailable();
    row = await context.env.OPS_DB.prepare(`SELECT code_hash, revoked_at_ms FROM dmx_mainnet_bound_claim_codes
      WHERE batch_id = ? AND chain_id = ? AND contract_address = ? AND token_id = ?`)
      .bind(batch.batch_id, context.config.chainId, contractAddress, tokenId).first<CodeRow>();
  }
  return row;
}

export async function requireTarotCode(context: TarotContext, tokenId: number, code: string): Promise<string> {
  const row = await codeRow(context, tokenId);
  const matches = await matchesSha256Hex(tarotCodeHashInput({ chainId: context.config.chainId,
    contractAddress: context.config.contractAddress!, tokenId, code }), row?.code_hash ?? '0'.repeat(64));
  if (!row || row.revoked_at_ms !== null || !matches) {
    throw new EthereumApiError('unauthenticated', 'This Tarot Cards link is invalid.');
  }
  context.signal.throwIfAborted();
  return row.code_hash;
}

export async function requireTarotCodeHash(context: TarotContext, tokenId: number, codeHash: string): Promise<void> {
  const row = await codeRow(context, tokenId);
  if (!row || row.revoked_at_ms !== null || !/^[0-9a-f]{64}$/.test(codeHash) || row.code_hash !== codeHash) {
    throw new EthereumApiError('unauthenticated', 'This Tarot Cards link is invalid.');
  }
  context.signal.throwIfAborted();
}

export async function tarotState(context: TarotContext, tokenId: number, confirmed = false): Promise<State> {
  const read = readContext(context);
  const head = await ethereumBlockSnapshot(read, 'latest', { timestamp: true, unavailable });
  const target = head.blockNumber - (confirmed ? context.config.confirmationBlocks - 1 : 0);
  if (target < context.config.deploymentBlock) return unavailable();
  const snapshot = confirmed ? await ethereumBlockSnapshot(read, target, { timestamp: true, unavailable }) : head;
  const results = await ethereumCallBatch(read, [
    cards.MAX_CARDS.encode(), cards.RECEIPT_OFFSET.encode(), cards.MAX_AUTHORIZATION_LIFETIME.encode(),
    cards.quoteSigner.encode(), cards.claimed.encode(tokenId), cards.INITIAL_CARDS.encode(), cards.mintingPaused.encode(),
  ], snapshot.blockHash);
  if (results.some(result => result.length !== 66)) return unavailable();
  const [signer] = cards.quoteSigner.decodeResult(results[3]);
  if (cards.MAX_CARDS.decodeResult(results[0])[0] !== BigInt(DMX_MAX_CARDS) ||
    cards.RECEIPT_OFFSET.decodeResult(results[1])[0] !== BigInt(TAROT_RECEIPT_OFFSET) ||
    cards.MAX_AUTHORIZATION_LIFETIME.decodeResult(results[2])[0] !== BigInt(TAROT_AUTHORIZATION_TTL_SECONDS) ||
    cards.INITIAL_CARDS.decodeResult(results[5])[0] !== BigInt(TAROT_MAX_CARDS) || signer === ZERO_ADDRESS) return unavailable();
  const [claimed] = cards.claimed.decodeResult(results[4]);
  const [mintingPaused] = cards.mintingPaused.decodeResult(results[6]);
  await verifyEthereumBlockSnapshot(read, snapshot);
  return { ...snapshot, signer, claimed, mintingPaused };
}

export async function requireClaimSigningAllowed(context: TarotContext, tokenId: number): Promise<DmxPaidClaimReference | null> {
  if (isDmxSaleSigningFenced(context.config.chainId, context.config.contractAddress, tokenId)) {
    const activation = await readDmxPaidClaimActivation(context.env.OPS_DB, {
      chainId: context.config.chainId, collectionAddress: context.config.contractAddress!, tokenId,
    });
    context.signal.throwIfAborted();
    if (activation) return activation;
    throw new EthereumApiError('failed-precondition', 'This card is reserved for the public sale.');
  }
  return null;
}

export async function requireUnclaimedTarotMint(context: TarotContext, tokenId: number, claimed: boolean, waitForFinality: boolean) {
  if (!claimed) return;
  if (waitForFinality && (await tarotFinalizedState(context, tokenId))?.claimed !== true) {
    throw new EthereumApiError('unavailable', 'Waiting for the NFC claim to reach finality.');
  }
  throw new EthereumApiError('failed-precondition', 'This Tarot Card has already been claimed.');
}

export async function createTarotAuthorization(context: TarotContext, tokenId: number, wallet: string, waitForFinality = false): Promise<TarotPrepareResponse> {
  if (!context.config.enabled || !context.config.contractAddress) return unavailable();
  await requireClaimSigningAllowed(context, tokenId);
  const signer = tarotSigner(context);
  if (!signer) return unavailable();
  const current = await tarotState(context, tokenId);
  if (signer.address !== current.signer || current.mintingPaused) return unavailable();
  await requireUnclaimedTarotMint(context, tokenId, current.claimed, waitForFinality);
  const now = Math.floor(context.nowMs / 1000);
  const deadline = Math.min(now, current.timestamp) + TAROT_AUTHORIZATION_TTL_SECONDS;
  if (deadline <= now || deadline <= current.timestamp) return unavailable();
  const signature = signDigest(signer.secret, tarotClaimDigest({ chainId: context.config.chainId,
    contractAddress: context.config.contractAddress, wallet, tokenId, deadline }));
  context.signal.throwIfAborted();
  return { tokenId, receiptTokenId: tarotReceiptTokenId(tokenId), wallet, deadline, expiresAtMs: deadline * 1000, signature,
    transaction: { to: context.config.contractAddress, chainId: context.config.chainId,
      value: '0x0', data: encodeTarotClaim(tokenId, deadline, signature) } };
}

function requireClaimInput(input: unknown, tokenId: number, wallet: string): void {
  if (!decodeTarotClaimInput(input, wallet, tokenId)) {
    throw new EthereumApiError('invalid-argument', 'This transaction does not match the Tarot Card.');
  }
}

export function requireClaimLogs(context: TarotContext, logs: unknown[], wallet: string, tokenId: number,
  transactionHash: string, blockNumber: number, blockHash: string): void {
  const [, expectedWallet, expectedCard, expectedReceipt] = cards.TarotClaimed.encodeTopics(wallet, tokenId, tarotReceiptTokenId(tokenId));
  let claims = 0;
  const mints: string[] = [];
  for (const value of logs) {
    const log = object(value);
    if (typeof log.address !== 'string' || log.address.toLowerCase() !== context.config.contractAddress) continue;
    if (!Array.isArray(log.topics) || !log.topics.length || log.topics.some(topic => typeof topic !== 'string' || !HASH.test(topic))) return unavailable();
    const topics = (log.topics as string[]).map(topic => topic.toLowerCase());
    if (topics[0] !== TAROT_CLAIMED_TOPIC && topics[0] !== TRANSFER_TOPIC) continue;
    if (topics.length !== 4 || log.data !== '0x' || log.removed === true ||
      typeof log.blockHash !== 'string' || log.blockHash.toLowerCase() !== blockHash ||
      typeof log.transactionHash !== 'string' || log.transactionHash.toLowerCase() !== transactionHash ||
      rpcInteger(log.blockNumber) !== blockNumber) return unavailable();
    if (topics[0] === TAROT_CLAIMED_TOPIC && topics[1] === expectedWallet && topics[2] === expectedCard && topics[3] === expectedReceipt) claims++;
    if (topics[0] === TRANSFER_TOPIC && topics[1] === ZERO_WORD && topics[2] === expectedWallet &&
      (topics[3] === expectedCard || topics[3] === expectedReceipt)) mints.push(topics[3]);
  }
  if (claims !== 1 || mints.length !== 2 || mints[0] === mints[1]) {
    throw new EthereumApiError('invalid-argument', 'This transaction does not contain the Tarot Card and receipt claim.');
  }
}

async function readTarotClaim(context: TarotContext, tokenId: number, wallet: string, transactionHash: string,
  expectedRelayer?: { sender: string; data: string }): Promise<TarotConfirmResponse> {
  const read = readContext(context);
  const result = (status: TarotConfirmResponse['status'], confirmations = 0,
    block: { blockNumber: number; blockHash: string } | null = null): TarotConfirmResponse =>
    ({ status, confirmations, transactionHash, tokenId, receiptTokenId: tarotReceiptTokenId(tokenId),
      blockNumber: block?.blockNumber ?? null, blockHash: block?.blockHash ?? null, finalized: false });
  const inclusion = await readEthereumTransactionInclusion(read, transactionHash, {
    deploymentBlock: context.config.deploymentBlock, unavailable,
  });
  if (!inclusion) return result('pending');
  const { sender, recipient, input, value, status, blockNumber, blockHash } = inclusion;
  const relayed = expectedRelayer !== undefined && sender === expectedRelayer.sender &&
    recipient === context.config.contractAddress && input === expectedRelayer.data;
  if (expectedRelayer && !relayed) {
    throw new EthereumApiError('invalid-argument', 'This transaction does not match the backend claim.');
  }
  const direct = (sender === wallet || relayed) && recipient === context.config.contractAddress;
  if (direct) {
    requireClaimInput(input, tokenId, wallet);
    if (rpcInteger(value) !== 0) throw new EthereumApiError('invalid-argument', 'Tarot Card claims must be free.');
  } else if (status === '0x0') {
    throw new EthereumApiError('invalid-argument', 'This failed transaction does not identify the Tarot Card claim.');
  }
  if (status === '0x1') requireClaimLogs(context, inclusion.logs, wallet, tokenId, transactionHash, blockNumber, blockHash);
  await verifyEthereumBlockSnapshot(read, inclusion);
  const confirmations = inclusion.countConfirmations();
  return result(confirmations < context.config.confirmationBlocks ? 'pending' : status === '0x1' ? 'confirmed' : 'failed',
    confirmations, inclusion);
}

async function finalizedSnapshot(context: TarotContext): Promise<EthereumTimedBlockSnapshot> {
  const snapshot = await ethereumBlockSnapshot(readContext(context), 'finalized', { timestamp: true, unavailable });
  if (snapshot.blockNumber < context.config.deploymentBlock) return unavailable();
  return snapshot;
}

async function finalizedClaimState(context: TarotContext, tokenId: number,
  snapshot: EthereumTimedBlockSnapshot): Promise<TarotFinalizedState> {
  const read = readContext(context);
  const [value] = await ethereumCallBatch(read, [cards.claimed.encode(tokenId)], snapshot.blockHash);
  if (value.length !== 66) return unavailable();
  const [claimed] = cards.claimed.decodeResult(value);
  await verifyFinalizedSnapshot(context, snapshot);
  return { ...snapshot, claimed };
}

function verifyFinalizedSnapshot(context: TarotContext, snapshot: EthereumTimedBlockSnapshot): Promise<void> {
  return verifyEthereumBlockSnapshot(readContext(context), snapshot, { changed: unavailable });
}

export async function tarotFinalizedState(context: TarotContext, tokenId: number): Promise<TarotFinalizedState | undefined> {
  try { return await finalizedClaimState(context, tokenId, await finalizedSnapshot(context)); } catch { return undefined; }
}

export async function confirmTarotClaim(context: TarotContext, tokenId: number, wallet: string, transactionHash: string,
  options: { includeFinalized?: boolean; expectedRelayer?: { sender: string; data: string } } = {}): Promise<TarotConfirmResponse> {
  const { expectedRelayer } = options;
  const confirm = () => readTarotClaim(context, tokenId, wallet, transactionHash, expectedRelayer);
  let result = await confirm();
  if (!options.includeFinalized || result.status === 'pending' && expectedRelayer) return result;
  let snapshot: EthereumTimedBlockSnapshot | undefined;
  try { snapshot = await finalizedSnapshot(context); } catch {}
  try {
    result = await confirm();
    if (!snapshot) return result;
    if (result.blockNumber === snapshot.blockNumber && result.blockHash !== snapshot.blockHash) return result;
    const finalizedState = expectedRelayer ? undefined : await finalizedClaimState(context, tokenId, snapshot);
    if (expectedRelayer) await verifyFinalizedSnapshot(context, snapshot);
    const finalized = result.status !== 'pending' && result.blockNumber !== null && snapshot.blockNumber >= result.blockNumber;
    if (finalized && result.status === 'confirmed' && finalizedState && !finalizedState.claimed) return result;
    return { ...result, finalized,
      ...(finalizedState ? { finalizedState } : {}) };
  } catch { return result; }
}

export function tarotConfig(env: TarotEnvironment, testnet: boolean): TarotConfig {
  return resolveTarotConfig({ testnet,
    contractAddress: testnet ? env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS : env.ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS,
    deploymentBlock: testnet ? env.ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK : env.ETHEREUM_TAROT_MAINNET_DEPLOYMENT_BLOCK,
    enabled: (testnet ? env.ETHEREUM_TAROT_SEPOLIA_ENABLED : env.ETHEREUM_TAROT_MAINNET_ENABLED) === 'true' });
}
