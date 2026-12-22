export const DMX_MAINNET_DROP_ID = 'divination_machina_x';
export const DMX_SEPOLIA_DROP_ID = 'divination_machina_x_testnet';

export const DMX_PRODUCTS = {
  mainnet: { chainId: 1, dropId: DMX_MAINNET_DROP_ID },
  sepolia: { chainId: 11155111, dropId: DMX_SEPOLIA_DROP_ID },
} as const;

export type DmxProduct = (typeof DMX_PRODUCTS)[keyof typeof DMX_PRODUCTS];

export function dmxProduct(chainId: DmxProduct['chainId']) {
  return chainId === DMX_PRODUCTS.mainnet.chainId ? DMX_PRODUCTS.mainnet : DMX_PRODUCTS.sepolia;
}
