import type { MintStats } from '../types';
import type { FrontendDeploymentConfig, MintSelectionConfig } from '../config/deployment';
import { BOX_MINTER_MINT_VARIANT_OPTION_COUNT as MINT_VARIANT_OPTION_COUNT } from '../../shared/boxMinterProtocol';

export function isSizeMintSelection(selection: MintSelectionConfig | undefined): selection is MintSelectionConfig {
  return selection?.kind === 'size' && Array.isArray(selection.options) && selection.options.length === MINT_VARIANT_OPTION_COUNT;
}

export function mapMintSelectionAvailability(
  selection: MintSelectionConfig | undefined,
  resolveRemaining: (option: MintSelectionConfig['options'][number], index: number) => number,
): Record<string, number> | undefined {
  if (!isSizeMintSelection(selection)) return undefined;
  return Object.fromEntries(selection.options.map((option, index) => [option.key, resolveRemaining(option, index)]));
}

export function deriveMintSelectionAvailabilityFromConfig(
  selection: MintSelectionConfig | undefined,
  soldOut = false,
): Record<string, number> | undefined {
  return mapMintSelectionAvailability(selection, option => soldOut ? 0 : Math.max(0, option.endId - option.startId + 1));
}

export function initialMintStats(drop: FrontendDeploymentConfig): MintStats {
  const { maxSupply, maxPerTx, forceSoldOut, mintSelection } = drop;
  const availability = deriveMintSelectionAvailabilityFromConfig(mintSelection, forceSoldOut);
  return {
    total: maxSupply,
    minted: forceSoldOut ? maxSupply : 0,
    remaining: forceSoldOut ? 0 : maxSupply,
    maxPerTx,
    ...(availability && { mintSelectionAvailability: availability }),
  };
}
