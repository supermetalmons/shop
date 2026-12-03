import { checksumEthereumAddress } from './crypto.ts';

export const ETHEREUM_AUTH_CHALLENGE_TTL_MS = 300_000;

export function ethereumSignInMessage(args: { wallet: string; chainId: number; dropId: string; origin: string; challengeId: string; nowMs: number }): string {
  return [
    `${new URL(args.origin).host} wants you to sign in with your Ethereum account:`,
    checksumEthereumAddress(args.wallet), '', args.dropId === '111k_devnet'
      ? 'Sign in to the 111K test collection for delivery and receipt claims.' : 'Sign in to Divination Machina X for delivery.', '',
    `URI: ${args.origin}`, 'Version: 1', `Chain ID: ${args.chainId}`,
    `Nonce: ${args.challengeId.replaceAll('-', '')}`,
    `Issued At: ${new Date(args.nowMs).toISOString()}`,
    `Expiration Time: ${new Date(args.nowMs + ETHEREUM_AUTH_CHALLENGE_TTL_MS).toISOString()}`,
    'Resources:', `- urn:mons:drop:${args.dropId}`,
  ].join('\n');
}
