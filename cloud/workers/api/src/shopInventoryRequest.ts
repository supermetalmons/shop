import { isExactShopInventoryRequest, type ShopInventoryRequest } from '../../../../shared/shopApi.js';

export function parseShopInventoryRequest(value: unknown, byteLength = 0): ShopInventoryRequest | null {
  if (isExactShopInventoryRequest(value)) return byteLength <= 1024 ? value : null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  // Already-open storefront tabs may still send the retired proof options.
  const { includePreorderResolutions, includePreorderResolutionSlots, supportsConvertedPreorders,
    preorderMinContextSlots, ...request } = value as Record<string, unknown>;
  if (includePreorderResolutions !== true || byteLength > (includePreorderResolutionSlots === true ? 2048 : 1024)) return null;
  if (includePreorderResolutionSlots !== undefined && includePreorderResolutionSlots !== true ||
    supportsConvertedPreorders !== undefined && (supportsConvertedPreorders !== true || !includePreorderResolutionSlots) ||
    preorderMinContextSlots !== undefined && !includePreorderResolutionSlots) return null;
  if (isExactShopInventoryRequest(request)) return request;
  const both = { ...request, includeDevnet: true };
  if (request.includeDevnet !== undefined && request.includeDevnet !== false || !isExactShopInventoryRequest(both)) return null;
  const mainnet = both.expectedAssetIds?.['mainnet-beta'];
  return { owner: both.owner, ...(mainnet && { expectedAssetIds: { 'mainnet-beta': mainnet } }) };
}
