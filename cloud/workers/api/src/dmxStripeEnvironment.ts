import { resolveDmxStripeCheckoutProduct, type DmxStripeChainId } from '../../../../shared/ethereum/dmxStripe.js';
import { validDmxMainnetSaleVersion } from './dmxSaleState.js';

export type DmxStripeEnvironment = Partial<Pick<Env,
  'ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS' | 'ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS' |
  'ETHEREUM_TAROT_MAINNET_RELAYER_SECRET' | 'ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET' |
  'ETHEREUM_DMX_MAINNET_SALE_VERSION' | 'ETHEREUM_DMX_MAINNET_SALE_ADDRESS' | 'ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS' |
  'ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK' | 'ETHEREUM_DMX_SEPOLIA_SALE_DEPLOYMENT_BLOCK' |
  'ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH' |
  'ETHEREUM_DMX_MAINNET_STRIPE_ENABLED' | 'ETHEREUM_DMX_SEPOLIA_STRIPE_ENABLED' |
  'ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS' | 'ETHEREUM_DMX_SEPOLIA_STRIPE_UNIT_AMOUNT_CENTS' |
  'ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET' | 'ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET' |
  'ETHEREUM_DMX_MAINNET_MAX_ALLOCATION_FEE_WEI' | 'ETHEREUM_DMX_SEPOLIA_MAX_ALLOCATION_FEE_WEI'
>>;

export function dmxStripeSettings(env: DmxStripeEnvironment, chainId: DmxStripeChainId) {
  return chainId === 1 ? {
    chainId, collectionAddress: env.ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS,
    controllerAddress: env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS,
    deploymentBlock: env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK,
    enabled: env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED,
    unitAmountCents: env.ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS,
    allocatorSecret: env.ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET,
    relayerSecret: env.ETHEREUM_TAROT_MAINNET_RELAYER_SECRET,
    maximumFeeWei: env.ETHEREUM_DMX_MAINNET_MAX_ALLOCATION_FEE_WEI,
  } : {
    chainId, collectionAddress: env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS,
    controllerAddress: env.ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS,
    deploymentBlock: env.ETHEREUM_DMX_SEPOLIA_SALE_DEPLOYMENT_BLOCK,
    enabled: env.ETHEREUM_DMX_SEPOLIA_STRIPE_ENABLED,
    unitAmountCents: env.ETHEREUM_DMX_SEPOLIA_STRIPE_UNIT_AMOUNT_CENTS,
    allocatorSecret: env.ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET,
    relayerSecret: env.ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET,
    maximumFeeWei: env.ETHEREUM_DMX_SEPOLIA_MAX_ALLOCATION_FEE_WEI,
  };
}

export function dmxStripeProduct(env: DmxStripeEnvironment, chainId: DmxStripeChainId) {
  return resolveDmxStripeCheckoutProduct(dmxStripeSettings(env, chainId));
}

export async function mainnetCheckoutPaused(env: DmxStripeEnvironment & Partial<Pick<Env, 'OPS_DB'>>) {
  if (env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED !== 'true') return true;
  const paused = await env.OPS_DB?.prepare('SELECT paused FROM dmx_mainnet_checkout_admission WHERE singleton=1')
    .first<number>('paused').catch(() => null);
  return paused !== 0 || !validDmxMainnetSaleVersion(env.ETHEREUM_DMX_MAINNET_SALE_VERSION, env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS);
}
