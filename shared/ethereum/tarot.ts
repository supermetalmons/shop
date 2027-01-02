import { claim, claimTo } from './tarotCards.generated.ts';
import type { EthereumPreparedTransaction } from './api.ts';
import { ethereumNetwork, type EthereumNetwork } from './network.ts';
import { normalizeEthereumAddress } from './protocol.ts';
import { DMX_RECEIPT_OFFSET } from './dmx.ts';
import { isTarotClaimCode, isTarotTokenId, TAROT_MAX_CARDS } from './tarotCard.ts';

export { TAROT_MAX_CARDS } from './tarotCard.ts';

export const TAROT_API_PATHS = {
  status: '/ethereum/tarot/status',
  prepare: '/ethereum/tarot/prepare',
  confirm: '/ethereum/tarot/confirm',
  claim: '/ethereum/tarot/claim',
} as const;
export const TAROT_RECEIPT_OFFSET = DMX_RECEIPT_OFFSET;
export const TAROT_AUTHORIZATION_TTL_SECONDS = 600;
export const TAROT_CHAIN_ID = 11155111;

export type TarotConfig = EthereumNetwork & {
  testnet: boolean; contractAddress: string | null;
  deploymentBlock: number; enabled: boolean;
  confirmationBlocks: number; maxCards: number;
};
export type TarotRequest = { tokenId: number; testnet: boolean; code: string };
export type TarotStatusRequest = TarotRequest & { requestId?: string; includeFinalized?: boolean; background?: boolean; includeSaleFence?: boolean };
export type TarotPrepareRequest = TarotRequest & { wallet: string };
export type TarotConfirmRequest = TarotPrepareRequest & { transactionHash: string; includeFinalized?: boolean };
export type TarotClaimRequest = TarotRequest & { recipient: string; requestId: string };
export type TarotBackendClaim = {
  requestId: string;
  state: 'submitting' | 'pending' | 'confirmed' | 'failed' | 'recovery-required';
  recipient: string;
  transactionHash: string | null;
  error?: string;
  revision?: number;
  finalized?: boolean;
};
export type TarotClaimResponse = {
  tokenId: number; receiptTokenId: number; backendClaim: TarotBackendClaim;
};
export type PasskeyClaimOperation = {
  chainId?: 1 | 11155111;
  operationId: string; tokenId: number; receiptTokenId: number; wallet: string; collection: string;
} & (
  | {state:'queued'; message?:string; recoveryRequired?:true}
  | {state:'admitted'; backendClaim:TarotBackendClaim}
  | {state:'rejected'; error:{code:string; message:string; sponsorshipExhausted?:true}}
);
export type TarotFinalizedState = { blockNumber: number; blockHash: string; timestamp: number; claimed: boolean };
export type TarotStatus = {
  passkeyEnabled?: boolean;
  saleFence?: import('./tarotSaleFence.ts').DmxClaimFenceReadiness;
  config: TarotConfig; tokenId: number; receiptTokenId: number; claimed: boolean;
  observedBlock: number; observedTimestamp: number; blockHash: string;
  backendClaim?: TarotBackendClaim | null;
  finalizedState?: TarotFinalizedState;
};
export type TarotPrepareResponse = {
  tokenId: number; receiptTokenId: number; wallet: string; deadline: number; expiresAtMs: number;
  signature: string; transaction: EthereumPreparedTransaction;
};
export type TarotConfirmResponse = {
  status: 'pending' | 'confirmed' | 'failed'; transactionHash: string; confirmations: number;
  tokenId: number; receiptTokenId: number; blockNumber: number | null; blockHash: string | null;
  finalized?: boolean; finalizedState?: TarotFinalizedState;
};

export function tarotReceiptTokenId(tokenId: number): number {
  if (!isTarotTokenId(tokenId)) throw new Error('Invalid Tarot card ID');
  return tokenId + TAROT_RECEIPT_OFFSET;
}

export function tarotChainId(testnet: boolean): 1 | 11155111 {
  return testnet ? TAROT_CHAIN_ID : 1;
}

export function tarotCodeHashInput(args: { chainId: number; contractAddress: string; tokenId: number; code: string }): string {
  const contractAddress = normalizeEthereumAddress(args.contractAddress);
  if ((args.chainId !== 1 && args.chainId !== TAROT_CHAIN_ID) || !contractAddress || /^0x0{40}$/.test(contractAddress) ||
    !isTarotTokenId(args.tokenId) || !isTarotClaimCode(args.code)) {
    throw new Error('Invalid Tarot claim code scope');
  }
  return `mons:tarot:claim:v1:${args.chainId}:${contractAddress}:${args.tokenId}:${args.code.toLowerCase()}`;
}

export function resolveTarotConfig(input: {
  testnet?: boolean; contractAddress?: string | null; deploymentBlock?: number | string; enabled?: boolean;
}): TarotConfig {
  const testnet = input.testnet ?? false;
  if (typeof testnet !== 'boolean') throw new Error('Invalid Tarot network');
  const contractAddress = normalizeEthereumAddress(input.contractAddress);
  if (input.contractAddress && (!contractAddress || /^0x0{40}$/.test(contractAddress))) {
    throw new Error('Invalid Tarot contract');
  }
  const deploymentBlock = Number(input.deploymentBlock || 0);
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 0) throw new Error('Invalid Tarot deployment block');
  return {
    testnet, ...ethereumNetwork(tarotChainId(testnet)), contractAddress, deploymentBlock,
    enabled: !!contractAddress && input.enabled === true,
    confirmationBlocks: 1, maxCards: TAROT_MAX_CARDS,
  };
}

export function encodeTarotClaim(tokenId: number, deadline: number, signature: string): string {
  if (!isTarotTokenId(tokenId)) throw new Error('Invalid Tarot card ID');
  return claim.encode(tokenId, deadline, signature);
}

export function decodeTarotClaimInput(data: unknown, recipient: string, tokenId: number) {
  if (typeof data !== 'string' || !data.startsWith('0x') || !isTarotTokenId(tokenId)) return null;
  try {
    const args = claimTo.decodeInput(data) ?? claim.decodeInput(data);
    if (!args) return null;
    const relayed = args.length === 4;
    const [wallet, card, deadline, signature] = relayed ? args : [recipient.toLowerCase(), ...args] as const;
    if (wallet !== recipient.toLowerCase() || card !== BigInt(tokenId) ||
      deadline > BigInt(Number.MAX_SAFE_INTEGER) || signature.length !== 132) return null;
    const canonical = relayed ? claimTo.encode(...args) : claim.encode(...args);
    if (canonical !== data.toLowerCase()) return null;
    return { relayed, deadline: Number(deadline), signature, data: canonical };
  } catch { return null; }
}

export function isTarotClaimToInput(data: unknown, recipient: string, tokenId: number): boolean {
  return decodeTarotClaimInput(data, recipient, tokenId)?.relayed === true;
}

export function encodeTarotClaimTo(recipient: string, tokenId: number, deadline: number, signature: string): string {
  if (!isTarotTokenId(tokenId)) throw new Error('Invalid Tarot card ID');
  return claimTo.encode(recipient, tokenId, deadline, signature);
}
