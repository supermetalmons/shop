import type { EthereumNetwork } from './network.ts';
import { normalizeEthereumAddress } from './protocol.ts';

export function isEthereumHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
}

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

export function validEthereumNetwork(value: Record<string, unknown>): value is Record<string, unknown> & EthereumNetwork {
  if (value.chainId !== 1 && value.chainId !== 11155111 && value.chainId !== 31337 ||
    typeof value.chainName !== 'string' || typeof value.walletRpcUrl !== 'string' || typeof value.explorerUrl !== 'string') return false;
  let rpc: URL;
  try { rpc = new URL(value.walletRpcUrl); } catch { return false; }
  return rpc.protocol === 'https:' || value.chainId === 31337 && rpc.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(rpc.hostname);
}
