import { DEPLOYMENT_DROPS } from './deploymentRegistry.ts';
import { ETHEREUM_111K_DROP_ID } from './ethereum/protocol.ts';
import { DMX_STRIPE_DROP_ID, DMX_MAINNET_STRIPE_DROP_ID } from './ethereum/dmxStripe.ts';
import { isTarotTokenId } from './ethereum/tarotCard.ts';

type FulfillmentProduct = {
  dropId: string;
  displayName: string;
  kind: 'solana' | 'ethereum_111k' | 'dmx';
  testnet: boolean;
  buyerNotifications: boolean;
};

export const ETHEREUM_FULFILLMENT_PRODUCTS: readonly FulfillmentProduct[] = Object.freeze([
  { dropId: ETHEREUM_111K_DROP_ID, displayName: '111K', kind: 'ethereum_111k', testnet: true, buyerNotifications: false },
  { dropId: DMX_STRIPE_DROP_ID, displayName: 'Divination Machina X', kind: 'dmx', testnet: true, buyerNotifications: true },
  { dropId: DMX_MAINNET_STRIPE_DROP_ID, displayName: 'Divination Machina X', kind: 'dmx', testnet: false, buyerNotifications: true },
]);

export function fulfillmentProductForDrop(dropId: string): FulfillmentProduct | undefined {
  const ethereum = ETHEREUM_FULFILLMENT_PRODUCTS.find(product => product.dropId === dropId);
  if (ethereum) return ethereum;
  if (!Object.hasOwn(DEPLOYMENT_DROPS, dropId)) return undefined;
  const drop = DEPLOYMENT_DROPS[dropId];
  return drop ? { dropId: drop.dropId, displayName: drop.displayName || drop.collectionName || dropId,
    kind: 'solana', testnet: drop.solanaCluster !== 'mainnet-beta', buyerNotifications: true } : undefined;
}

export const DMX_CARD_ASPECT_RATIO = 1065 / 1690;

export function dmxFulfillmentCardImage(tokenId: number): string | undefined {
  return isTarotTokenId(tokenId) ? `https://cdn.lil.org/nft/dmx/cards/${tokenId}.webp` : undefined;
}

export function dmxFulfillmentCardLabel(tokenId: number): string {
  return `Card #${tokenId}`;
}
