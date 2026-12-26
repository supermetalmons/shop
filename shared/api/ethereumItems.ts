import { ethereumMetadataBaseUri, type Ethereum111kConfig } from '../ethereum/config.ts';
import { isEthereumMetadataImage } from '../ethereum/metadataImage.ts';
import type { EthereumNetwork } from '../ethereum/network.ts';
import {
  ethereumAssetId, ethereumItemDisplayIdMaximum, ethereumMetadataTokenId, ETHEREUM_111K_DROP_ID, ETHEREUM_ITEM_KINDS,
  ETHEREUM_MAX_DELIVERY_ITEMS, ETHEREUM_MAX_MINT_QUANTITY, ETHEREUM_MAX_UNBOX_QUANTITY,
  normalizeEthereumAddress, normalizeEthereumTokenId, type EthereumInventoryItem, type EthereumMetadata,
} from '../ethereum/protocol.ts';
import { isRecord } from './validation.ts';

function invalid(): never { throw new Error('The Ethereum service returned an invalid response.'); }

export function ethereumCount(value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

export function ethereumAmount(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
}

export function matchesEthereumAddress(value: unknown, expected: unknown): value is string {
  const address = normalizeEthereumAddress(expected);
  return address !== null && !/^0x0{40}$/.test(address) && normalizeEthereumAddress(value) === address;
}

function validEthereumMetadataRevision(value: unknown): value is number | undefined {
  return value === undefined || ethereumCount(value);
}

export function validEthereumCatalogScope<T extends object>(value: T & { catalogRevision?: unknown; deploymentId?: unknown }):
  value is T & Pick<Ethereum111kConfig, 'catalogRevision' | 'deploymentId'> {
  return validEthereumMetadataRevision(value.catalogRevision) &&
    (value.deploymentId === undefined || value.deploymentId === null || typeof value.deploymentId === 'string' &&
      /^[a-z0-9][a-z0-9-]{0,63}$/.test(value.deploymentId));
}

export function isEthereumMediaUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

function hasValidEthereumMedia(value: Record<string, unknown>): boolean {
  const ratio = value.aspectRatio;
  return isEthereumMetadataImage(value.image) &&
    (value.animation_url === undefined || isEthereumMediaUrl(value.animation_url)) &&
    (value.category === undefined || value.category === 'egg' || value.category === 'painting' ||
      value.category === 'video' || value.category === '3d' || value.category === 'animated') &&
    (value.revealStatus === undefined || value.revealStatus === 'revealed' || value.revealStatus === 'unrevealed') &&
    (ratio === undefined || isRecord(ratio) && ethereumCount(ratio.width) && ratio.width > 0 &&
      ethereumCount(ratio.height) && ratio.height > 0);
}

function traitValue(value: unknown): boolean {
  if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return true;
  return 'isRawJSON' in JSON && typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(value) &&
    isRecord(value) && typeof value.rawJSON === 'string' && /^-?\d/.test(value.rawJSON);
}

function isEthereumAttributes(value: unknown): boolean {
  return Array.isArray(value) && value.every(attribute =>
    isRecord(attribute) && typeof attribute.trait_type === 'string' && traitValue(attribute.value));
}

export function isEthereumMetadata(value: unknown): value is EthereumMetadata {
  return isRecord(value) && typeof value.name === 'string' && hasValidEthereumMedia(value) &&
    (value.description === undefined || typeof value.description === 'string') &&
    (value.readyToHatch === undefined || value.readyToHatch === true) &&
    (value.attributes === undefined || isEthereumAttributes(value.attributes)) &&
    validEthereumMetadataRevision(value.metadataRevision);
}

export function validEthereumNetwork(value: Record<string, unknown>): value is Record<string, unknown> & EthereumNetwork {
  if (value.chainId !== 1 && value.chainId !== 11155111 && value.chainId !== 31337 ||
    typeof value.chainName !== 'string' || typeof value.walletRpcUrl !== 'string' || typeof value.explorerUrl !== 'string') return false;
  const rpc = new URL(value.walletRpcUrl);
  return rpc.protocol === 'https:' || value.chainId === 31337 && rpc.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(rpc.hostname);
}

function storefrontConfig(value: unknown): value is Ethereum111kConfig {
  return isRecord(value) && value.dropId === ETHEREUM_111K_DROP_ID && validEthereumCatalogScope(value) && validEthereumNetwork(value) &&
    value.chainId !== 1 && value.testnet === true && typeof value.enabled === 'boolean' &&
    (value.contractAddress === null ? !value.enabled : !!normalizeEthereumAddress(value.contractAddress)) &&
    typeof value.metadataBaseUri === 'string' && ethereumCount(value.deploymentBlock) &&
    ethereumAmount(value.cratePriceWei) && ethereumAmount(value.warehousePriceWei) && ethereumAmount(value.deliveryFeeWei) &&
    ethereumCount(value.maxMintQuantity, ETHEREUM_MAX_MINT_QUANTITY) && value.maxMintQuantity > 0 &&
    ethereumCount(value.maxUnboxQuantity, ETHEREUM_MAX_UNBOX_QUANTITY) && value.maxUnboxQuantity > 0 &&
    ethereumCount(value.maxDeliveryItems, ETHEREUM_MAX_DELIVERY_ITEMS) && value.maxDeliveryItems > 0 &&
    ethereumCount(value.confirmationBlocks) && value.confirmationBlocks > 0;
}

export function parseEthereumConfig(value: unknown): Ethereum111kConfig {
  if (!storefrontConfig(value)) return invalid();
  ethereumMetadataBaseUri(value.metadataBaseUri, value.chainId);
  return { ...value, contractAddress: normalizeEthereumAddress(value.contractAddress) };
}

type Collection = Pick<Ethereum111kConfig, 'chainId' | 'contractAddress'>;

function inventoryItem(value: unknown, config: Collection, owner: string): value is EthereumInventoryItem {
  if (!isRecord(value) || !config.contractAddress || value.chainId !== config.chainId ||
    !matchesEthereumAddress(value.contractAddress, config.contractAddress) || !matchesEthereumAddress(value.owner, owner) ||
    typeof value.tokenId !== 'string' || normalizeEthereumTokenId(value.tokenId) !== value.tokenId ||
    value.id !== ethereumAssetId(config.chainId, config.contractAddress, value.tokenId)) return false;
  const kind = ETHEREUM_ITEM_KINDS.find(kind => kind === value.kind);
  return kind !== undefined && ethereumCount(value.displayId, ethereumItemDisplayIdMaximum(kind)) && value.displayId > 0 &&
    ethereumMetadataTokenId(kind, value.displayId) === value.tokenId && isEthereumMetadata(value);
}

export function parseEthereumInventoryItem(value: unknown, config: Collection, owner: string): EthereumInventoryItem {
  return inventoryItem(value, config, owner) ? value : invalid();
}
