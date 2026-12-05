import { EthereumApiError } from './ethereumError.js';
import type { TarotBackendClaim } from '../../../../shared/ethereum/tarot.js';
import { TAROT_SPONSORSHIP_LIMIT_MESSAGE } from './tarotClaimRelayerStore.js';
import type { PasskeyChainId } from '../../../../shared/passkeySafe.js';

export const PASSKEY_SPONSOR_NOT_CONFIGURED = 'Wallet sponsorship is not configured.';
export const PASSKEY_SPONSOR_WAITING = 'The wallet sponsor is waiting for its pending transactions.';
export const PASSKEY_RECIPIENT_REJECTED = 'The transfer to this recipient reverted. Choose another recipient.';

export function checkPaidFailure(prior: TarotBackendClaim | null) {
  if (prior?.state === 'failed' && prior.finalized && prior.transactionHash) {
    throw new EthereumApiError('failed-precondition', TAROT_SPONSORSHIP_LIMIT_MESSAGE, {kind:'sponsorship-limit', claimAccepted:false});
  }
}

const errors = {
  'invalid-argument': ['Invalid wallet operation.'],
  'unauthenticated': ['This Tarot Cards link is invalid.'],
  'failed-precondition': [
    'The wallet could not complete this operation.',
    'This NFC claim already sponsored a wallet.',
    'This NFC claim is unavailable.',
    'This NFT is not a recorded NFC claim for this wallet.',
    'This card is reserved for the public sale.',
    'A transaction from this wallet is already pending.',
    'Refresh the wallet to prepare a new transfer.',
    'Wait for the earlier transfer to settle, then review your NFTs.',
    'This transfer failed onchain. Choose another recipient, or retry after a different transaction from this wallet succeeds.',
    'The wallet transaction changed. Approve the transfer again.',
    'The passkey wallet does not own this NFT.',
    'The Safe configuration could not be verified.',
    'Invalid passkey approval.',
    'Invalid passkey signature.',
    'Invalid passkey wallet inventory request.',
    PASSKEY_RECIPIENT_REJECTED,
    TAROT_SPONSORSHIP_LIMIT_MESSAGE,
  ],
  'resource-exhausted': ['Wallet sponsorship is temporarily unavailable.', 'The wallet sponsorship budget is temporarily unavailable.'],
  'unavailable': ['Passkey wallet service is temporarily unavailable.', PASSKEY_SPONSOR_NOT_CONFIGURED, PASSKEY_SPONSOR_WAITING],
} satisfies Record<string, string[]>;

type Sponsor = ReturnType<Env['PASSKEY_SAFE_SPONSOR']['getByName']>;

export async function passkeySponsorRpc<T>(env: Pick<Env, 'PASSKEY_SAFE_SPONSOR'>, call: (sponsor: Sponsor) => PromiseLike<T>, chainId: PasskeyChainId = 11155111) {
  try {
    return await call(env.PASSKEY_SAFE_SPONSOR.getByName(chainId === 1 ? 'mainnet' : 'sepolia'));
  } catch (cause) {
    if (cause && typeof cause === 'object' && 'name' in cause && cause.name === 'EthereumApiError' &&
      'code' in cause && typeof cause.code === 'string' && Object.hasOwn(errors, cause.code)) {
      const code = cause.code as keyof typeof errors;
      const messages = errors[code];
      const message = 'message' in cause && typeof cause.message === 'string' && messages.includes(cause.message)
        ? cause.message : messages[0];
      throw new EthereumApiError(code, message, message === TAROT_SPONSORSHIP_LIMIT_MESSAGE ? {kind:'sponsorship-limit', claimAccepted:false} : undefined);
    }
    throw new EthereumApiError('unavailable', errors.unavailable[0]);
  }
}
