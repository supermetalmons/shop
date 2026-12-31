import type {
  AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import { TAROT_CHAIN_ID, tarotChainId, type TarotRequest } from '../ethereum/tarot.ts';
import type { PasskeyChainId } from '../passkeySafe.ts';
import { isPositiveSafeInteger } from '../positiveInteger.ts';
import { isPasskeyId, isPasskeyWallet, passkeyRoute, type PasskeyWallet } from './passkeyRoute.ts';
import { isRecord } from './validation.ts';

type Network = { chainId?: PasskeyChainId };
type Register = Network & TarotRequest & { expectedCollection: string };
type Login = Network & { expectedWallet?: string; credentialId?: string };
type Verify<T> = Network & { challengeId: string; response: T };
type Provision = Network & { expectedCredentialId?: string };
type WalletSession = { wallet: PasskeyWallet; credentialId: string };
export type UnprovisionedSession = { wallet: null; credentialId: string; chainId: PasskeyChainId; needsProvisioning: true };

export const PASSKEY_RPID = 'mons.shop';

function challenge(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.challenge === 'string' && /^[\w-]+$/.test(value.challenge) &&
    (value.timeout === undefined || isPositiveSafeInteger(value.timeout));
}

function registrationOptions(options: unknown): options is PublicKeyCredentialCreationOptionsJSON {
  if (!challenge(options)) return false;
  const { rp, user, pubKeyCredParams, authenticatorSelection } = options;
  return isRecord(rp) && rp.id === PASSKEY_RPID && typeof rp.name === 'string' &&
    isRecord(user) && typeof user.id === 'string' && !!user.id && typeof user.name === 'string' && typeof user.displayName === 'string' &&
    Array.isArray(pubKeyCredParams) && pubKeyCredParams.length === 1 && pubKeyCredParams[0]?.type === 'public-key' &&
    pubKeyCredParams[0].alg === -7 && isRecord(authenticatorSelection) && authenticatorSelection.residentKey === 'required' &&
    authenticatorSelection.userVerification === 'required';
}

export function isAuthenticationOptions(value: unknown): value is PublicKeyCredentialRequestOptionsJSON {
  if (!challenge(value) || value.userVerification !== 'required' ||
    (value.rpId !== undefined && value.rpId !== PASSKEY_RPID)) return false;
  const { allowCredentials } = value;
  return allowCredentials === undefined || Array.isArray(allowCredentials) &&
    allowCredentials.every(item => item?.type === 'public-key' && typeof item.id === 'string' && /^[\w-]+$/.test(item.id));
}

function loginOptions(value: unknown, { credentialId }: Login) {
  if (!isRecord(value) || !isPasskeyId(value.challengeId) || !isAuthenticationOptions(value.options)) return null;
  const allowed = value.options.allowCredentials ?? [];
  if (allowed.length > 1 || allowed[0]?.id !== credentialId) return null;
  return { challengeId: value.challengeId, options: value.options };
}

function session(value: unknown, { chainId = TAROT_CHAIN_ID }: Network): WalletSession | UnprovisionedSession | null {
  if (!isRecord(value) || typeof value.credentialId !== 'string' || !value.credentialId) return null;
  const { wallet, credentialId } = value;
  if (wallet === null) return value.needsProvisioning === true && value.chainId === chainId
    ? { wallet, credentialId, chainId, needsProvisioning: true } : null;
  return isPasskeyWallet(wallet, chainId) ? { wallet: { chainId, address: wallet.address }, credentialId } : null;
}

function provision(value: unknown, request: Provision) {
  const result = session(value, request);
  if (!result?.wallet || request.expectedCredentialId !== undefined && result.credentialId !== request.expectedCredentialId) return null;
  return result;
}

export const passkeyAuthRoutes = {
  'register/options': passkeyRoute('/passkeys/register/options', (value, request: Register) => {
    if (request.chainId !== undefined && request.chainId !== tarotChainId(request.testnet)) return null;
    return isRecord(value) && isPasskeyId(value.challengeId) && registrationOptions(value.options)
      ? { challengeId: value.challengeId, options: value.options } : null;
  }),
  'register/verify': passkeyRoute('/passkeys/register/verify', (value, request: Verify<RegistrationResponseJSON>) => {
    const result = session(value, request);
    if (!result?.wallet || result.credentialId !== request.response.id || !isRecord(value)) return null;
    if (value.needsAuthentication === undefined) return result;
    return value.needsAuthentication === true ? { ...result, needsAuthentication: true } : null;
  }),
  'login/options': passkeyRoute('/passkeys/login/options', loginOptions),
  'login/verify': passkeyRoute('/passkeys/login/verify', (value, request: Verify<AuthenticationResponseJSON> & { expectedWallet?: string }) => {
    const result = session(value, request);
    if (result?.credentialId !== request.response.id ||
      request.expectedWallet !== undefined && request.expectedWallet.toLowerCase() !== result?.wallet?.address.toLowerCase()) return null;
    return result;
  }),
  session: passkeyRoute('/passkeys/session', session),
  logout: passkeyRoute('/passkeys/logout', (value, _request: Provision & { expectedWallet?: string }) =>
    isRecord(value) && value.ok === true ? { ok: true as const } : null),
  'wallet/provision': passkeyRoute('/passkeys/wallet/provision', provision),
};
