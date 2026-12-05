import type { PasskeyChainId } from '../../../../shared/passkeySafe.js';
import { EthereumApiError } from './ethereumError.js';

type PasskeyFlags = { ETHEREUM_MAINNET_PASSKEYS_ENABLED?: string; ETHEREUM_SEPOLIA_PASSKEYS_ENABLED?: string };

export function passkeysEnabled(env: PasskeyFlags, chainId: PasskeyChainId): boolean {
  return (chainId === 1 ? env.ETHEREUM_MAINNET_PASSKEYS_ENABLED : env.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED) === 'true';
}

export function requirePasskeysEnabled(env: PasskeyFlags, chainId: PasskeyChainId): void {
  if (!passkeysEnabled(env, chainId)) throw new EthereumApiError('unavailable', 'Passkey wallets are temporarily unavailable.');
}

export function identityChainId(row: { network?: string }): PasskeyChainId {
  if (row.network === undefined || row.network === 'eip155:11155111') return 11155111;
  if (row.network === 'eip155:1') return 1;
  throw new EthereumApiError('failed-precondition', 'This wallet network is unavailable.');
}
