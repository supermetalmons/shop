import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { MintStats } from '../../types';
import type { MintSelectionConfig } from '../../config/deployment';
import { useAsyncSubmit } from '../../hooks/useAsyncSubmit';
import { deriveMintSelectionAvailabilityFromConfig } from '../../lib/mintSelection';
import { dropAssetCount } from '../../../shared/dropLabels.ts';

export interface MintPanelFormOptions {
  stats?: MintStats;
  statsReady?: boolean;
  onMint: (quantity: number, variantKey?: string) => void | Promise<void>;
  solanaMintVisible?: boolean;
  busy: boolean;
  actionsBlocked?: boolean;
  onError?: (message: string) => void;
  boxNamePrefix?: string;
  priceSol: number;
  discountPriceSol: number;
  maxSupply: number;
  maxPerTx: number;
  discountAvailable?: boolean;
  discountMaxQuantity?: number;
  onDiscountMint?: (quantity: number, variantKey?: string) => void | Promise<void>;
  discountBusy?: boolean;
  onStripePaymentClick?: (quantity: number, variantKey?: string) => void | Promise<void>;
  stripePaymentVisible?: boolean;
  stripePaymentBusy?: boolean;
  stripePaymentPriceLabel?: string;
  stripePaymentUnitAmountCents?: number;
  mintSelection?: MintSelectionConfig;
  successfulMintToken?: number;
}

const LAMPORTS_PER_SOL_UI = 1_000_000_000;
const STRIPE_USD_PRICE_FORMATTER = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function formatSolTotal(priceSol: number, quantity: number): string {
  const unitLamports = Math.round(priceSol * LAMPORTS_PER_SOL_UI);
  const total = unitLamports * quantity / LAMPORTS_PER_SOL_UI;
  if (!Number.isFinite(total) || total < 0) return '0';
  return total.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 9,
    useGrouping: false,
  });
}

function nonnegativeInteger(value: number | undefined): number | undefined {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function formatStripeUsdAmountCents(value: number): string {
  return STRIPE_USD_PRICE_FORMATTER.format(value / 100);
}

export function useMintPanelForm({
  stats, statsReady = Boolean(stats), onMint, solanaMintVisible = true, busy, actionsBlocked = false, onError, boxNamePrefix,
  priceSol, discountPriceSol, maxSupply, maxPerTx,
  discountAvailable, discountMaxQuantity, onDiscountMint, discountBusy,
  onStripePaymentClick, stripePaymentVisible, stripePaymentBusy,
  stripePaymentPriceLabel, stripePaymentUnitAmountCents,
  mintSelection, successfulMintToken = 0,
}: MintPanelFormOptions) {
  const minted = stats?.minted ?? 0;
  const total = stats?.total ?? maxSupply;
  const remaining = stats?.remaining ?? Math.max(0, total - minted);
  const maxSelectablePerTx = stats?.maxPerTx ?? maxPerTx;
  const sizeSelection = mintSelection?.kind === 'size' ? mintSelection : undefined;
  const sizeOptions = sizeSelection?.options ?? [];
  const sizeAvailability = useMemo(
    () => stats?.mintSelectionAvailability ?? deriveMintSelectionAvailabilityFromConfig(sizeSelection) ?? {},
    [stats?.mintSelectionAvailability, sizeSelection],
  );
  const [quantity, setQuantity] = useState(1);
  const maxSelectable = Math.min(maxSelectablePerTx, remaining);
  const showSizeSelector = Boolean(sizeSelection);
  const showQuantitySlider = !showSizeSelector && maxSelectable > 1;
  const showFormControls = showQuantitySlider || showSizeSelector;
  const [selectedSize, setSelectedSize] = useState<string | null>(null);
  const [sizeBlinkToken, setSizeBlinkToken] = useState(0);
  const [isBlinking, setIsBlinking] = useState(false);
  const mintSubmitOptions = {
    formatError: (error: unknown) => error instanceof Error ? error.message : 'Failed to mint',
    onError,
  };
  const mintSubmit = useAsyncSubmit(mintSubmitOptions);
  const discountSubmit = useAsyncSubmit(mintSubmitOptions);
  const stripeSubmit = useAsyncSubmit({
    formatError: (error) => error instanceof Error ? error.message : 'Failed to start Stripe payment',
    onError,
  });
  useLayoutEffect(() => {
    if (stripePaymentBusy === false) stripeSubmit.release();
  }, [stripePaymentBusy, stripeSubmit.release]);
  const stripePaymentPending = Boolean(stripePaymentBusy) || stripeSubmit.pending;
  useEffect(() => {
    if (showSizeSelector) setQuantity(1);
    else setSelectedSize(null);
  }, [showSizeSelector]);

  useEffect(() => {
    if (sizeBlinkToken === 0) return;
    setIsBlinking(true);

    const handle = window.setTimeout(() => setIsBlinking(false), 460);
    return () => window.clearTimeout(handle);
  }, [sizeBlinkToken]);

  useEffect(() => {
    if (selectedSize) setIsBlinking(false);
  }, [selectedSize]);

  useEffect(() => {
    if (!selectedSize) return;
    if ((sizeAvailability[selectedSize] ?? 0) > 0) return;
    setSelectedSize(null);
  }, [selectedSize, sizeAvailability]);

  useEffect(() => {
    if (successfulMintToken === 0) return;

    setSelectedSize(null);
    setQuantity(1);
  }, [successfulMintToken]);

  useEffect(() => {
    if (maxSelectable < 1) return;
    setQuantity((prev) => (prev > maxSelectable ? maxSelectable : prev));
  }, [maxSelectable]);

  const soldOut = remaining <= 0;
  const quantityLabel = dropAssetCount({ namePrefix: boxNamePrefix, figureNamePrefix: undefined }, 'box', quantity);
  const totalPriceLabel = formatSolTotal(priceSol, quantity);
  const totalDiscountPriceLabel = formatSolTotal(discountPriceSol, quantity);
  const unitCents = nonnegativeInteger(stripePaymentUnitAmountCents);
  const unitLabel = stripePaymentPriceLabel?.trim();
  const stripePaymentDisplayPriceLabel = unitCents !== undefined
    ? formatStripeUsdAmountCents(unitCents * quantity)
    : unitLabel && quantity > 1 ? `${unitLabel} x ${quantity}` : unitLabel;
  const allowance = nonnegativeInteger(discountMaxQuantity);
  const exceedsDiscountAllowance = allowance !== undefined && quantity > allowance;
  const showSolanaMintButton = solanaMintVisible;
  const useDiscountMint =
    showSolanaMintButton &&
    Boolean(discountAvailable && onDiscountMint) &&
    !soldOut &&
    allowance !== 0 &&
    !exceedsDiscountAllowance;
  const showStripePaymentButton = Boolean(stripePaymentVisible && onStripePaymentClick && stripePaymentDisplayPriceLabel) && !soldOut;
  const submitBusy = busy || discountSubmit.pending || (useDiscountMint && Boolean(discountBusy));
  const controlsBusy = actionsBlocked || submitBusy || stripePaymentPending;

  const canSubmit = () => {
    if (controlsBusy || mintSubmit.isPending() || discountSubmit.isPending() || stripeSubmit.isPending()) return false;
    if (showSizeSelector && !selectedSize) {
      setSizeBlinkToken((prev) => prev + 1);
      return false;
    }
    return quantity >= 1 && quantity <= maxSelectable;
  };

  const handleMint = async () => {
    if (!showSolanaMintButton || !canSubmit()) return;
    if (useDiscountMint) {
      if (!onDiscountMint) return;
      await discountSubmit.run(() => onDiscountMint(quantity, selectedSize || undefined));
      return;
    }
    await mintSubmit.run(() => onMint(quantity, selectedSize || undefined));
  };

  const handleStripePaymentClick = async () => {
    if (!onStripePaymentClick || !canSubmit()) return;
    await stripeSubmit.run(() => onStripePaymentClick(quantity, selectedSize || undefined));
  };

  const toggleSize = (key: string) => {
    if ((sizeAvailability[key] ?? 0) <= 0) return;
    setSelectedSize((previous) => previous === key ? null : key);
  };

  return {
    total, remaining, remainingReady: statsReady, soldOut,
    quantity, setQuantity, quantityLabel, maxSelectable,
    sizeOptions, sizeAvailability, selectedSize, toggleSize, sizeBlinkToken, isBlinking,
    showSizeSelector, showQuantitySlider, showFormControls,
    totalPriceLabel, totalDiscountPriceLabel, stripePaymentDisplayPriceLabel,
    showSolanaMintButton, showStripePaymentButton, useDiscountMint, exceedsDiscountAllowance,
    submitBusy, stripePaymentPending, controlsBusy,
    actionsDisabled: controlsBusy || quantity < 1 || quantity > maxSelectable,
    handleMint, handleStripePaymentClick,
  };
}
