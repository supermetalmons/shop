import { isEthereumMediaUrl } from '../../shared/api/ethereumItems';

export function isEthereumGifUrl(value: unknown): value is string {
  return isEthereumMediaUrl(value) && new URL(value).pathname.toLowerCase().endsWith('.gif');
}
