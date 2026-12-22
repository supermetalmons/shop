import { createStripeCheckoutSession } from '../../api/commerce';
import { currentAnonymousSubject } from '../../lib/anonymousSession';
import { readStaffWalletSession } from '../../lib/staffWalletSession';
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
  redirect(url, authSubject) {
    if ((readStaffWalletSession()?.wallet ?? currentAnonymousSubject()) !== authSubject) {
      throw new Error('Your checkout session changed. Choose Checkout again.');
    }
    window.location.assign(url);
  },
} satisfies ShopPurchaseRuntime;

export function useShopPurchaseActions(options: ShopPurchaseActionsOptions) {
  return useShopPurchaseActionsWithRuntime(options, DEFAULT_RUNTIME);
}
