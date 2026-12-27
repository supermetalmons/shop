import { encodeCall } from './abi.ts';
import type { EthereumPreparedTransaction } from './api.ts';
import { ethereumNetwork, type EthereumNetwork } from './network.ts';
import { normalizeEthereumAddress } from './protocol.ts';

export const PRE111K_API_PATHS = {
  access: '/ethereum/pre111k/access',
  status: '/ethereum/pre111k/status',
  prepare: '/ethereum/pre111k/prepare',
  confirm: '/ethereum/pre111k/confirm',
} as const;

const PRE111K_FUNCTIONS = { reserveRelic: 'reserveRelic(uint256,uint256,bytes)' } as const;
export const PRE111K_TREASURY = '0x72d0c5623a05033f9ee4495d408bc6c05df8367d';
export const PRE111K_MAX_RELICS = 17;
export const PRE111K_AUTHORIZATION_TTL_SECONDS = 600;
export const PRE111K_CONFIRMATION_BLOCKS = 3;

export const PRE111K_CHAIN_IDS = { mainnet: 1, devnet: 11155111 } as const;
export type Pre111kNetwork = keyof typeof PRE111K_CHAIN_IDS;
export type Pre111kAccessResponse = { ok: true };
export type Pre111kDeployment = EthereumNetwork & {
  network: Pre111kNetwork; contractAddress: string | null;
  deploymentBlock: number; enabled: boolean; treasury: string;
  confirmationBlocks: number; maxRelics: number;
};
export type Pre111kConfig = Pre111kDeployment & { priceWei: string };
export type Pre111kStatus = {
  config: Pre111kConfig; wallet: string | null; totalReserved: number | null;
  reservedRelics: number | null; remainingRelics: number | null; observedBlock: number | null; blockHash: string | null;
};
export type Pre111kPrepareResponse = {
  network: Pre111kNetwork; wallet: string; nonce: number; deadline: number; expiresAtMs: number;
  signature: string; transaction: EthereumPreparedTransaction;
};
export type Pre111kConfirmResponse = {
  status: 'pending' | 'confirmed' | 'failed'; confirmations: number; transactionHash: string; reservationNonce: number | null;
};

export function isPre111kPriceWei(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) < (1n << 256n);
}

type DeploymentInput = { contractAddress?: string | null; deploymentBlock?: number | string; enabled?: boolean };

export function resolvePre111kDeployment(network: Pre111kNetwork, input: DeploymentInput): Pre111kDeployment {
  if (network !== 'mainnet' && network !== 'devnet') throw new Error('Invalid relic preorder network');
  const contractAddress = normalizeEthereumAddress(input.contractAddress);
  if (input.contractAddress && (!contractAddress || /^0x0{40}$/.test(contractAddress))) {
    throw new Error('Invalid relic preorder contract');
  }
  const deploymentBlock = Number(input.deploymentBlock || 0);
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 0) throw new Error('Invalid relic preorder deployment block');
  return {
    network, ...ethereumNetwork(PRE111K_CHAIN_IDS[network]),
    contractAddress, deploymentBlock, enabled: !!contractAddress && input.enabled === true,
    treasury: PRE111K_TREASURY,
    confirmationBlocks: PRE111K_CONFIRMATION_BLOCKS, maxRelics: PRE111K_MAX_RELICS,
  };
}

export function resolvePre111kConfig(network: Pre111kNetwork, input: DeploymentInput & { priceWei: string }): Pre111kConfig {
  if (!isPre111kPriceWei(input.priceWei)) throw new Error('Invalid relic preorder price');
  return { ...resolvePre111kDeployment(network, input), priceWei: input.priceWei };
}

export function encodePre111kReservation(nonce: number, deadline: number, signature: string): string {
  return encodeCall(PRE111K_FUNCTIONS.reserveRelic, ['uint256', 'uint256', 'bytes'], [nonce, deadline, signature]);
}
