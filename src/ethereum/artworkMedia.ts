import { isEthereumMediaUrl } from '../../shared/api/ethereumItems';
import { isEthereumHtmlMedia } from '../../shared/ethereum/metadataImage';
import type { EthereumInventoryItem } from '../../shared/ethereum/protocol';

export function ethereumHtmlArtworkUrl(item: EthereumInventoryItem): string | undefined {
  return item.kind === 'artwork' && item.category === 'html' && isEthereumHtmlMedia(item.image, item.animation_url)
    ? item.animation_url : undefined;
}

export function isEthereumGifUrl(value: unknown): value is string {
  return isEthereumMediaUrl(value) && new URL(value).pathname.toLowerCase().endsWith('.gif');
}
