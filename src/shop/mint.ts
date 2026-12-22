import { bytesToHex } from '@noble/hashes/utils.js';
import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import type { FrontendDeploymentConfig } from '../config/deployment';
import type { BoxMinterConfigAccount, buildMintBoxesTxWithAccounts } from '../lib/boxMinter';
import { dropAssetCount, dropAssetLabel } from '../../shared/dropLabels.ts';
import { prepareTransaction, unresolvedSubmission } from '../lib/solanaTransaction';
import { isRetryableBlockhashExpiry } from './commerce/transactionSupport';

export type MintMode = 'mint' | 'discount';

type BuiltMintTransaction = Awaited<ReturnType<typeof buildMintBoxesTxWithAccounts>>;

type MintWorkflowOptions = {
  mode: MintMode;
  quantity: number;
  signal?: AbortSignal;
  drop: Pick<FrontendDeploymentConfig, 'namePrefix' | 'mintSelection' | 'priceSol' | 'discountPriceSol' | 'discountMerkleRoot'>;
  activeDiscountAllowance: number;
  discountRemainingCount: number;
  lock: { current: MintMode | null };
};

type MintWorkflowOperations = {
  setBusy: (busy: boolean) => void;
  getDiscountProof: () => Promise<Uint8Array[] | null>;
  fetchConfig: () => Promise<BoxMinterConfigAccount>;
  fetchDiscountUsedCount: () => Promise<number>;
  buildTransaction: (config: BoxMinterConfigAccount, proof: Uint8Array[] | null) => Promise<BuiltMintTransaction>;
  sendAndConfirm: (mint: BuiltMintTransaction) => Promise<boolean>;
  onConfirmed: (quantity: number, assetIds: string[]) => void;
  updateDiscount: (remainingCount: number, usedCount?: number) => void;
  refresh: (confirmed: boolean) => Promise<unknown>;
  isUserRejectedError: (error: unknown) => boolean;
  showToast: (message: string) => void;
  showSubmissionWarning: (message: string) => void;
  warn: (message: string, error: unknown) => void;
};

function matchesPrice(sol: number, lamports: bigint): boolean {
  const expected = Math.round(sol * LAMPORTS_PER_SOL);
  return Number.isSafeInteger(expected) && expected > 0 && BigInt(expected) === lamports;
}

export async function runMintWorkflow(
  { mode, quantity, signal, drop, activeDiscountAllowance, discountRemainingCount, lock }: MintWorkflowOptions,
  operations: MintWorkflowOperations,
): Promise<void> {
  if (lock.current || signal?.aborted) return;

  const showDiscountLimit = (remainingCount: number) => operations.showToast(
    remainingCount > 0
      ? `Discount available for up to ${dropAssetCount(drop, 'box', remainingCount)}`
      : 'Wallet is not eligible for the discount',
  );
  if (mode === 'discount') {
    const maxDiscountQuantity = Math.max(0, discountRemainingCount);
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > maxDiscountQuantity) {
      showDiscountLimit(maxDiscountQuantity);
      return;
    }
  }

  lock.current = mode;
  operations.setBusy(true);
  let didConfirmMint = false;
  try {
    let proof: Uint8Array[] | null = null;
    if (mode === 'discount') {
      proof = await operations.getDiscountProof();
      if (signal?.aborted) return;
      if (!proof) {
        operations.updateDiscount(0);
        operations.showToast('Wallet is not eligible for the discount');
        return;
      }
    }

    const mintedQuantity = drop.mintSelection?.kind === 'size' ? 1 : quantity;
    for (let attempt = 0; attempt < 2; attempt++) {
      const usedCount = mode === 'discount' ? await operations.fetchDiscountUsedCount() : 0;
      if (signal?.aborted) return;
      const config = await operations.fetchConfig();
      if (signal?.aborted) return;
      if (!matchesPrice(drop.priceSol, config.priceLamports) || !matchesPrice(drop.discountPriceSol, config.discountPriceLamports)) {
        throw new Error('Mint prices changed. Refresh the page and review the price before minting.');
      }
      if (config.discountMintsPerWallet !== activeDiscountAllowance ||
        bytesToHex(config.discountMerkleRoot) !== drop.discountMerkleRoot.trim().toLowerCase()) {
        throw new Error('Mint discounts changed. Refresh the page and review the price before minting.');
      }
      const remaining = Math.max(0, config.discountMintsPerWallet - usedCount);
      if (mode === 'discount' && quantity > remaining) {
        operations.updateDiscount(remaining, usedCount);
        showDiscountLimit(remaining);
        return;
      }

      if (attempt) operations.showToast('Transaction expired before you approved it. Please approve again…');
      let mintedBoxAssetIds: string[];
      let hasConfirmationError: boolean;
      try {
        const mint = await prepareTransaction(() => operations.buildTransaction(config, proof));
        if (signal?.aborted) return;
        mintedBoxAssetIds = mint.boxAccounts.map(account => account.toBase58());
        hasConfirmationError = await operations.sendAndConfirm(mint);
      } catch (error) {
        if (attempt === 0 && !signal?.aborted && isRetryableBlockhashExpiry(error)) continue;
        throw error;
      }

      if (!hasConfirmationError) {
        operations.onConfirmed(mintedQuantity, mintedBoxAssetIds);
        didConfirmMint = true;
      }
      if (mode === 'discount') {
        const nextUsedCount = hasConfirmationError ? usedCount : usedCount + mintedQuantity;
        operations.updateDiscount(Math.max(0, config.discountMintsPerWallet - nextUsedCount), nextUsedCount);
      }
      await operations.refresh(didConfirmMint);
      return;
    }
  } catch (error) {
    if (operations.isUserRejectedError(error)) return;
    if (didConfirmMint) {
      operations.warn(
        mode === 'discount'
          ? 'Discount mint succeeded but failed to refresh mint state'
          : 'Mint succeeded but failed to refresh mint state',
        error,
      );
      return;
    }
    const submission = unresolvedSubmission(error);
    if (submission) return operations.showSubmissionWarning(submission.message);
    if (signal?.aborted) return;
    if (mode === 'discount') {
      operations.showToast(error instanceof Error ? error.message : `Failed to mint discounted ${dropAssetLabel(drop, 'box')}`);
      return;
    }
    throw error;
  } finally {
    if (lock.current === mode) lock.current = null;
    operations.setBusy(false);
  }
}
