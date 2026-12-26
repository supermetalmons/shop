import type { ProfileAddress, SaveProfileAddressRequest } from '../contracts.ts';
import type { ShipmentHistoryPage } from '../shipmentHistory.ts';
import type { Ethereum111kConfig } from './config.ts';
import type { EthereumNetwork } from './network.ts';
import type { EthereumDeliveryQuote, EthereumInventoryItem } from './protocol.ts';

export const ETHEREUM_SESSION_HEADER = 'X-Mons-Ethereum-Session';
export const ETHEREUM_API_PATHS = {
  config: '/ethereum/111k/config', stats: '/ethereum/111k/stats', relics: '/ethereum/111k/relics', inventory: '/ethereum/111k/inventory',
  metadata: '/ethereum/111k/metadata', transactionsConfirm: '/ethereum/111k/transactions/confirm',
  authChallenge: '/ethereum/auth/challenge', authVerify: '/ethereum/auth/verify', authLogout: '/ethereum/auth/logout',
  profile: '/ethereum/profile', addresses: '/ethereum/addresses', shipments: '/ethereum/shipments',
  deliveryPrepare: '/ethereum/111k/delivery/prepare', deliveryConfirm: '/ethereum/111k/delivery/confirm',
  claimPrepare: '/ethereum/111k/claims/prepare', claimConfirm: '/ethereum/111k/claims/confirm',
} as const;

export type EthereumAuthChallenge = { challengeId: string; message: string; expiresAtMs: number };
export type EthereumAuthDropId = '111k_devnet' | 'divination_machina_x_testnet' | 'divination_machina_x';
export type EthereumAuthScope = { chainId: number; dropId: EthereumAuthDropId };
export type EthereumSession = EthereumAuthScope & { token: string; address: string; expiresAtMs: number };

export function isEthereumAuthScope(value: { chainId: unknown; dropId: unknown }): value is EthereumAuthScope {
  return value.dropId === '111k_devnet' ? value.chainId === 11155111 || value.chainId === 31337
    : value.dropId === 'divination_machina_x_testnet' ? value.chainId === 11155111
      : value.dropId === 'divination_machina_x' && value.chainId === 1;
}
export type EthereumStats = {
  chainId: number; contractAddress: string; owner: string | null;
  allocatedCrates: number; warehousesMinted: number; relicsAllocated: number; relicsMinted: number; artworksMinted: number;
  publicRelicsMinted: number;
  cratePriceWei: string; warehousePriceWei: string; saleActive: boolean;
  remainingCrates: number; remainingWarehouses: number; remainingRelics: number;
  discountMerkleRoot: string; discountCratePriceWei: string; discountAllowance: number; discountUsed: number;
  maxDiscountedMints?: number; totalDiscountedMints?: number;
};
export type EthereumPublicCollectionScope = {
  deploymentId: string; dropId: string; chainId: number; contractAddress: string; catalogRevision: number;
};
export type EthereumPublicCollectionConfig = EthereumPublicCollectionScope & EthereumNetwork & {
  metadataBaseUri: string; deploymentBlock: number;
  testnet: boolean; enabled: boolean; revealEnabled: boolean; saleActive: boolean;
  cratePriceWei: string; warehousePriceWei: string; confirmationBlocks: number;
  maxMintQuantity: number; maxUnboxQuantity: number;
};
export type EthereumRelicStatus = {
  chainId: number; contractAddress: string; owner: string | null; observedBlock: number; blockHash: string;
  saleActive: boolean; relicsAllocated: number; relicsMinted: number; remainingRelics: number; claimedMask: number;
  relicLimit: number; relicsUsed: number; remainingAllowance: number;
  publicRelicsMinted: number; publicSale: EthereumPublicRelicSale | null;
};
export type EthereumPublicRelicSale = {
  limit: number; minted: number; priceWei: string; active: boolean; mintable: number;
  freeLimit: number; freeUsed: number; remainingFreeAllowance: number;
};
export type EthereumInventoryResponse = Partial<Omit<EthereumPublicCollectionScope, 'deploymentId'>> & {
  items: EthereumInventoryItem[]; nextCursor: string | null; observedBlock: number; deploymentId?: string | null;
};
export type EthereumPreparedTransaction = { to: string; data: string; value: string; chainId: number };
export type EthereumProfileResponse = { wallet: string; email?: string; addresses: ProfileAddress[] };
export type EthereumSaveAddressRequest = SaveProfileAddressRequest;
export type EthereumSaveAddressResponse = { address: ProfileAddress };
export type EthereumShipmentsResponse = ShipmentHistoryPage;
export type EthereumDeliveryPrepareRequest = { tokenIds: string[]; addressId: string; requestId: string };
export type EthereumDeliveryPrepareResponse = {
  orderId: number; expiresAtMs: number; quote: EthereumDeliveryQuote; signature: string; transaction: EthereumPreparedTransaction;
};
export type EthereumDeliveryConfirmRequest = { orderId: number; transactionHash: string };
export type EthereumConfirmationResponse = { status: 'pending' | 'confirmed'; confirmations: number };
export type EthereumDeliveryConfirmResponse = EthereumConfirmationResponse & { orderId: number };
export type EthereumClaimPrepareRequest = { receiptId: string; code: string };
export type EthereumClaimPrepareResponse = {
  claimId: string; receiptId: string; deadline: number; expiresAtMs: number;
  signature: string; transaction: EthereumPreparedTransaction;
};
export type EthereumClaimConfirmRequest = { claimId: string; transactionHash: string };
export type EthereumTransactionConfirmResponse = EthereumConfirmationResponse & Partial<EthereumPublicCollectionScope> & {
  items: EthereumInventoryItem[]; burnedTokenIds: string[];
};
export type { Ethereum111kConfig, EthereumDeliveryQuote, EthereumInventoryItem };
