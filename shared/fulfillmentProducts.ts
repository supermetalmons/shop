import type { DropFamily } from './deploymentCore.ts';
import { DEPLOYMENT_DROPS, type DeploymentRegistryDrop } from './deploymentRegistry.ts';
import { ETHEREUM_111K_DROP_ID } from './ethereum/protocol.ts';
import { DMX_PRODUCTS, type DmxProduct } from './ethereum/dmxProducts.ts';
import { isTarotTokenId } from './ethereum/tarotCard.ts';

export type FulfillmentClaimCodes = 'solana' | 'crate_receipt' | 'none';

type FulfillmentProduct = Readonly<{
  dropId: string;
  displayName: string;
  kind: 'solana' | 'ethereum_111k' | 'dmx';
  testnet: boolean;
  buyerNotifications: boolean;
  includeInAllDrops: boolean;
  shipStation: Readonly<{ family: DropFamily; unitsPerBox: number }> | null;
  claimCodes: FulfillmentClaimCodes;
}>;

function dmxFulfillmentProduct({ dropId, chainId }: DmxProduct): FulfillmentProduct {
  return {
    dropId, displayName: 'Divination Machina X', kind: 'dmx', testnet: chainId !== 1,
    buyerNotifications: true, includeInAllDrops: true, claimCodes: 'none',
    shipStation: chainId === 1 ? { family: 'divination_machina_x', unitsPerBox: 0 } : null,
  };
}

export const ETHEREUM_FULFILLMENT_PRODUCTS: readonly FulfillmentProduct[] = Object.freeze([
  {
    dropId: ETHEREUM_111K_DROP_ID, displayName: '111K', kind: 'ethereum_111k', testnet: true,
    buyerNotifications: false, includeInAllDrops: false, claimCodes: 'crate_receipt', shipStation: null,
  },
  dmxFulfillmentProduct(DMX_PRODUCTS.sepolia),
  dmxFulfillmentProduct(DMX_PRODUCTS.mainnet),
]);

function solanaFulfillmentProduct(drop: DeploymentRegistryDrop): FulfillmentProduct {
  return {
    dropId: drop.dropId, displayName: drop.displayName || drop.collectionName || drop.dropId,
    kind: 'solana', testnet: drop.solanaCluster !== 'mainnet-beta',
    buyerNotifications: true, includeInAllDrops: true, claimCodes: 'solana',
    shipStation: { family: drop.dropFamily, unitsPerBox: Math.max(1, Math.floor(Number(drop.itemsPerBox) || 0)) },
  };
}

export function listFulfillmentProducts(): FulfillmentProduct[] {
  return Object.values(DEPLOYMENT_DROPS).sort((left, right) => left.dropId.localeCompare(right.dropId))
    .map(solanaFulfillmentProduct).concat(ETHEREUM_FULFILLMENT_PRODUCTS);
}

export function fulfillmentProductForDrop(dropId: string): FulfillmentProduct | undefined {
  const ethereum = ETHEREUM_FULFILLMENT_PRODUCTS.find(product => product.dropId === dropId);
  if (ethereum) return ethereum;
  const drop = Object.hasOwn(DEPLOYMENT_DROPS, dropId) && DEPLOYMENT_DROPS[dropId];
  return drop ? solanaFulfillmentProduct(drop) : undefined;
}

export const DMX_CARD_ASPECT_RATIO = 1065 / 1690;

export function dmxFulfillmentCardImage(tokenId: number): string | undefined {
  return isTarotTokenId(tokenId) ? `https://cdn.lil.org/nft/dmx/cards/${tokenId}.webp` : undefined;
}

export function dmxFulfillmentCardLabel(tokenId: number): string {
  return `Card #${tokenId}`;
}
