import { createStripeCheckoutSession } from '../../api/commerce';
import {
  buildMintBoxesTxWithAccounts,
  buildMintDiscountedBoxTxWithAccounts,
  buildMintDiscountedVariantBoxTxWithAccounts,
  buildMintVariantBoxTxWithAccounts,
  fetchBoxMinterConfig,
  fetchDiscountMintRecordUsedCount,
} from '../../lib/boxMinter';
import { registerRecentExpectedInventoryAssets } from '../../lib/recentExpectedInventoryAssets';
import {
  useShopPurchaseActionsWithRuntime,
  type ShopPurchaseActionsOptions,
  type ShopPurchaseRuntime,
} from './useShopPurchaseActionsWithRuntime';

const DEFAULT_RUNTIME = {
  createStripeCheckoutSession,
  buildMintBoxesTxWithAccounts,
  buildMintDiscountedBoxTxWithAccounts,
  buildMintDiscountedVariantBoxTxWithAccounts,
  buildMintVariantBoxTxWithAccounts,
  fetchBoxMinterConfig,
  fetchDiscountMintRecordUsedCount,
  getDiscountProof: async (dropId, address) => (await import('../../lib/discounts')).getDiscountProof(dropId, address),
  isDiscountListed: async (dropId, address) => (await import('../../lib/discounts')).isDiscountListed(dropId, address),
  registerRecentExpectedInventoryAssets,
  redirect: (url: string) => window.location.assign(url),
} satisfies ShopPurchaseRuntime;

export function useShopPurchaseActions(options: ShopPurchaseActionsOptions) {
  return useShopPurchaseActionsWithRuntime(options, DEFAULT_RUNTIME);
}
