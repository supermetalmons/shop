import { Buffer } from 'node:buffer';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON, type WebAuthnCredential,
} from '@simplewebauthn/server';
import { cose, decodeClientDataJSON, decodeCredentialPublicKey } from '@simplewebauthn/server/helpers';
import { PASSKEY_RPID, passkeyAuthRoutes } from '../../../../shared/api/passkeyAuth.js';
import { passkeyNetwork, passkeyProfile, type PasskeyChainId } from '../../../../shared/passkeySafe.js';
import { EthereumApiError } from './ethereumError.js';
import { passkeySponsorRpc } from './passkeySponsorRpc.js';
import { apiResponse } from './httpResponse.js';
import { randomSessionSecret, sha256Hex } from './sessionSecrets.js';
import { identityChainId, requirePasskeysEnabled } from './passkeySupport.js';

export const PASSKEY_ORIGIN = 'https://mons.shop';
const COOKIE = '__Host-mons_passkey';
const SESSION_MS = 60 * 60 * 1000;
export const PASSKEY_CHALLENGE_MS = 5 * 60 * 1000;

export type PasskeyIdentity = {
  credential_id: string; user_id: string; cose_public_key: string; x: string; y: string; sign_count: number;
  address: string; deployment_profile: string; network?: string;
};
type PasskeyCredential = Omit<PasskeyIdentity, 'address' | 'deployment_profile' | 'network'>;
type Ceremony = { purpose: 'register' | 'login'; challenge: string; user_id: string | null; registration_hash: string | null };
const identityQuery = `SELECT c.*, w.address, w.deployment_profile, w.network FROM passkey_credentials c
  JOIN passkey_wallets w ON w.user_id = c.user_id AND w.signing_credential_id = c.credential_id AND w.network = ?`;

export function walletSummary(row: Pick<PasskeyIdentity, 'address' | 'credential_id' | 'network'>, chainId: PasskeyChainId = identityChainId(row)) {
  return { wallet: { address: row.address, chainId }, credentialId: row.credential_id };
}

function challengeExpired(): never {
  throw new EthereumApiError('failed-precondition', 'This passkey request expired or was already used. Please try again.');
}

function denied(): never {
  throw new EthereumApiError('unauthenticated', 'Passkey verification failed. Please try again.');
}

function ensureSynced(device: string, backedUp: boolean) {
  if (device !== 'multiDevice' || !backedUp) {
    throw new EthereumApiError('failed-precondition', 'Use a synced passkey saved in your password manager.');
  }
}

function cookieHeader(value: string, seconds: number) {
  return { 'Set-Cookie': `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}` };
}

function sessionSecret(req: Request) {
  const prefix = COOKIE + '=';
  const value = req.headers.get('Cookie')?.split(';').map(item => item.trim()).find(item => item.startsWith(prefix))?.slice(prefix.length);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

async function sessionCredential(req: Request, env: Env, now: number) {
  const secret = sessionSecret(req);
  const row = secret && await env.OPS_DB.prepare(`SELECT c.* FROM passkey_credentials c
    JOIN passkey_sessions s ON s.credential_id = c.credential_id WHERE s.secret_hash = ? AND s.expires_at_ms > ?`)
    .bind(await sha256Hex(secret), now).first<PasskeyCredential>();
  if (!row) throw new EthereumApiError('unauthenticated', 'Sign in with your passkey to continue.');
  return row;
}

async function credentialWallet(env: Env, credentialId: string, chainId: PasskeyChainId) {
  const row = await env.OPS_DB.prepare(`${identityQuery} WHERE c.credential_id = ?`)
    .bind(passkeyNetwork(chainId), credentialId).first<PasskeyIdentity>();
  if (row && row.deployment_profile !== passkeyProfile(chainId)) throw new EthereumApiError('unavailable', 'Wallet configuration is unavailable.');
  return row;
}

function accountSummary(credential: PasskeyCredential, row: PasskeyIdentity | null, chainId: PasskeyChainId) {
  return row ? walletSummary(row, chainId) : {wallet: null, credentialId: credential.credential_id, chainId, needsProvisioning: true as const};
}

export async function sessionSummary(req: Request, env: Env, now: number, chainId: PasskeyChainId = 11155111) {
  const credential = await sessionCredential(req, env, now);
  return accountSummary(credential, await credentialWallet(env, credential.credential_id, chainId), chainId);
}

export async function sessionIdentity(req: Request, env: Env, now: number, chainId: PasskeyChainId = 11155111) {
  const secret = sessionSecret(req);
  const row = secret && await env.OPS_DB.prepare(`${identityQuery}
    JOIN passkey_sessions s ON s.credential_id = c.credential_id WHERE s.secret_hash = ? AND s.expires_at_ms > ?`)
    .bind(passkeyNetwork(chainId), await sha256Hex(secret), now).first<PasskeyIdentity>();
  if (!row && secret) {
    await sessionCredential(req, env, now);
    throw new EthereumApiError('failed-precondition', 'Create a wallet on this network to continue.', {kind:'passkey-wallet-not-provisioned', chainId});
  }
  if (!row) throw new EthereumApiError('unauthenticated', 'Sign in with your passkey to continue.');
  if (row.deployment_profile !== passkeyProfile(chainId)) throw new EthereumApiError('unavailable', 'Wallet configuration is unavailable.');
  return row;
}

export async function provisionWallet(req: Request, env: Env, now: number, chainId: PasskeyChainId, expectedCredentialId?: string) {
  requirePasskeysEnabled(env, chainId);
  const credential = await sessionCredential(req, env, now);
  if (expectedCredentialId !== undefined && expectedCredentialId !== credential.credential_id) {
    throw new EthereumApiError('failed-precondition', 'Your active passkey changed. Sign in again to continue.', {kind:'passkey-wallet-changed'});
  }
  const existing = await credentialWallet(env, credential.credential_id, chainId);
  if (existing) return walletSummary(existing, chainId);
  const safe = await passkeySponsorRpc(env, sponsor => sponsor.walletInfo({wallet:{x:credential.x,y:credential.y}}), chainId);
  if (safe.profile !== passkeyProfile(chainId)) throw new EthereumApiError('unavailable', 'Wallet configuration is unavailable.');
  await env.OPS_DB.prepare(`INSERT INTO passkey_wallets (user_id,network,address,deployment_profile,signing_credential_id)
    VALUES (?,?,?,?,?) ON CONFLICT(user_id,network) DO NOTHING`)
    .bind(credential.user_id, passkeyNetwork(chainId), safe.address.toLowerCase(), passkeyProfile(chainId), credential.credential_id).run();
  const row = await credentialWallet(env, credential.credential_id, chainId);
  if (!row || row.address !== safe.address.toLowerCase()) throw new EthereumApiError('unavailable', 'Wallet configuration is unavailable.');
  return walletSummary(row, chainId);
}

export async function logout(req: Request, env: Env, expectedWallet?: string, chainId: PasskeyChainId = 11155111, expectedCredentialId?: string) {
  const secret = sessionSecret(req);
  if (secret) {
    const db = env.OPS_DB;
    const hash = await sha256Hex(secret);
    if (expectedWallet || expectedCredentialId) {
      const result = await db.prepare(`DELETE FROM passkey_sessions WHERE secret_hash = ?
        AND (? IS NULL OR credential_id = ?) AND (? IS NULL OR credential_id IN
        (SELECT signing_credential_id FROM passkey_wallets WHERE network = ? AND address = ?))`)
        .bind(hash, expectedCredentialId ?? null, expectedCredentialId ?? null, expectedWallet ?? null,
          passkeyNetwork(chainId), expectedWallet?.toLowerCase() ?? null).run();
      if (!result.meta.changes && await db.prepare('SELECT 1 FROM passkey_sessions WHERE secret_hash = ? AND expires_at_ms > ?')
        .bind(hash, Date.now()).first()) {
        throw new EthereumApiError('failed-precondition', 'Your active wallet changed. Sign in again to continue.', {kind:'passkey-wallet-changed'});
      }
    } else {
      await db.prepare('DELETE FROM passkey_sessions WHERE secret_hash = ?').bind(hash).run();
    }
  }
  return apiResponse(passkeyAuthRoutes.logout, { expectedWallet, chainId, expectedCredentialId }, { ok: true });
}

async function startChallenge(env: Env, purpose: Ceremony['purpose'], userId: string | null, challenge: string, now: number, chainId: PasskeyChainId) {
  const id = crypto.randomUUID();
  await env.OPS_DB.prepare(`INSERT INTO passkey_challenges (challenge_id,purpose,challenge,user_id,expires_at_ms,network_id)
    VALUES (?,?,?,?,?,?)`).bind(id, purpose, challenge, userId, now + PASSKEY_CHALLENGE_MS, chainId).run();
  return id;
}

async function readChallenge(env: Env, id: string, purpose: Ceremony['purpose'], now: number, chainId: PasskeyChainId) {
  const row = await env.OPS_DB.prepare('SELECT * FROM passkey_challenges WHERE challenge_id = ? AND purpose = ? AND network_id = ? AND expires_at_ms > ?')
    .bind(id, purpose, chainId, now).first<Ceremony>();
  return row ?? challengeExpired();
}

export async function registerOptions(env: Env, now: number, chainId: PasskeyChainId = 11155111) {
  const userId = crypto.randomUUID();
  const options = await generateRegistrationOptions({
    rpID: PASSKEY_RPID, rpName: 'Mons', userID: new TextEncoder().encode(userId), userName: `Mons wallet ${userId.slice(0, 8)}`,
    supportedAlgorithmIDs: [-7], timeout: PASSKEY_CHALLENGE_MS, attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { challengeId: await startChallenge(env, 'register', userId, options.challenge, now, chainId), options };
}

function requireTopLevel(data: string) {
  const { crossOrigin, topOrigin } = decodeClientDataJSON(data);
  if (crossOrigin || topOrigin) denied();
}

export async function registerVerify(env: Env, id: string, response: RegistrationResponseJSON, now: number, chainId: PasskeyChainId = 11155111) {
  const ceremony = await readChallenge(env, id, 'register', now, chainId);
  const proofHash = await sha256Hex(JSON.stringify([response.id, response.rawId, response.type, response.response.clientDataJSON, response.response.attestationObject]));
  const registered = async () => {
    const row = await env.OPS_DB.prepare(`${identityQuery} JOIN passkey_challenges ch ON ch.user_id = c.user_id
      WHERE ch.challenge_id = ? AND ch.purpose = 'register' AND ch.network_id = ? AND ch.registration_hash = ? AND ch.expires_at_ms > ? AND c.credential_id = ?`)
      .bind(passkeyNetwork(chainId), id, chainId, proofHash, Math.max(now, Date.now()), response.id).first<PasskeyIdentity>();
    if (!row) return challengeExpired();
    return { ...walletSummary(row, chainId), needsAuthentication: true };
  };
  if (ceremony.registration_hash !== null) return registered();
  let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    requireTopLevel(response.response.clientDataJSON);
    result = await verifyRegistrationResponse({ response, expectedChallenge: ceremony.challenge, expectedOrigin: PASSKEY_ORIGIN,
      expectedRPID: PASSKEY_RPID, requireUserVerification: true, supportedAlgorithmIDs: [-7] });
  } catch { return denied(); }
  if (!result.verified || !ceremony.user_id) return denied();
  const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
  if (credential.id !== response.id) return denied();
  ensureSynced(credentialDeviceType, credentialBackedUp);
  const key = decodeCredentialPublicKey(credential.publicKey);
  if (!cose.isCOSEPublicKeyEC2(key) || key.get(cose.COSEKEYS.crv) !== cose.COSECRV.P256 || key.get(cose.COSEKEYS.alg) !== -7) return denied();
  const x = key.get(cose.COSEKEYS.x), y = key.get(cose.COSEKEYS.y);
  if (x?.length !== 32 || y?.length !== 32) return denied();
  const wallet = { x: '0x' + Buffer.from(x).toString('hex'), y: '0x' + Buffer.from(y).toString('hex') };
  const safe = await passkeySponsorRpc(env, sponsor => sponsor.walletInfo({ wallet }), chainId);
  if (safe.profile !== passkeyProfile(chainId)) throw new EthereumApiError('unavailable', 'Wallet configuration is unavailable.');
  const address = safe.address.toLowerCase();
  const db = env.OPS_DB;
  const available = `FROM passkey_challenges WHERE challenge_id = ? AND purpose = 'register' AND network_id = ? AND registration_hash IS NULL AND expires_at_ms > ?`;
  const existing = await db.prepare('SELECT user_id FROM passkey_credentials WHERE credential_id = ?').bind(credential.id).first<{user_id:string}>();
  if (existing && existing.user_id !== ceremony.user_id) {
    throw new EthereumApiError('failed-precondition', 'This passkey is already registered. Sign in to continue.');
  }
  const at = Math.max(now, Date.now());
  const results = await db.batch([
    db.prepare(`INSERT INTO passkey_accounts (user_id,created_at_ms) SELECT user_id,? ${available}`).bind(at, id, chainId, at),
    db.prepare(`INSERT INTO passkey_credentials (credential_id,user_id,cose_public_key,x,y,sign_count,registered_at_ms)
      SELECT ?,user_id,?,?,?,?,? ${available}`)
      .bind(credential.id, Buffer.from(credential.publicKey).toString('base64url'), wallet.x, wallet.y, credential.counter, at, id, chainId, at),
    db.prepare(`INSERT INTO passkey_wallets (user_id,network,address,deployment_profile,signing_credential_id)
      SELECT user_id,?,?,?,? ${available}`).bind(passkeyNetwork(chainId), address, passkeyProfile(chainId), credential.id, id, chainId, at),
    db.prepare(`UPDATE passkey_challenges SET registration_hash = ? WHERE challenge_id = ? AND purpose = 'register' AND network_id = ?
      AND registration_hash IS NULL AND expires_at_ms > ?`).bind(proofHash, id, chainId, at),
  ]);
  if (results[3].meta.changes !== 1) return registered();
  return { ...walletSummary({ address, credential_id: credential.id }, chainId), needsAuthentication: true };
}

export async function loginOptions(env: Env, credentialId: string | undefined, now: number, expectedWallet?: string, chainId: PasskeyChainId = 11155111) {
  let scopedUser: string | null = null;
  if (expectedWallet) {
    const owner = await env.OPS_DB.prepare('SELECT user_id FROM passkey_wallets WHERE network = ? AND address = ?')
      .bind(passkeyNetwork(chainId), expectedWallet.toLowerCase()).first<{user_id: string}>();
    scopedUser = owner?.user_id ?? crypto.randomUUID();
  }
  const options = await generateAuthenticationOptions({
    rpID: PASSKEY_RPID, timeout: PASSKEY_CHALLENGE_MS, userVerification: 'required',
    ...(credentialId ? { allowCredentials: [{ id: credentialId }] } : {}),
  });
  return { challengeId: await startChallenge(env, 'login', scopedUser, options.challenge, now, chainId), options };
}

export async function verifyPasskeyAssertion(row: PasskeyCredential, response: AuthenticationResponseJSON, challenge: string) {
  if (response.id !== row.credential_id ||
      response.response.userHandle && response.response.userHandle !== Buffer.from(row.user_id).toString('base64url')) return denied();
  const credential: WebAuthnCredential = { id: row.credential_id, counter: row.sign_count,
    publicKey: Uint8Array.from(Buffer.from(row.cose_public_key, 'base64url')) };
  let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    requireTopLevel(response.response.clientDataJSON);
    result = await verifyAuthenticationResponse({ response, expectedChallenge: challenge, expectedOrigin: PASSKEY_ORIGIN,
      expectedRPID: PASSKEY_RPID, credential, requireUserVerification: true });
  } catch { return denied(); }
  if (!result.verified) return denied();
  if (result.authenticationInfo.credentialDeviceType !== 'multiDevice') return denied();
  return result.authenticationInfo.newCounter;
}

export const freshPasskeyCounter = 'SELECT 1 FROM passkey_credentials WHERE credential_id = ? AND (sign_count = 0 OR sign_count < ?)';

export function recordAcceptedCounter(db: D1Database, credentialId: string, count: number) {
  return db.prepare('UPDATE passkey_credentials SET sign_count = ? WHERE credential_id = ? AND changes() = 1').bind(count, credentialId);
}

export async function loginVerify(env: Env, id: string, response: AuthenticationResponseJSON, now: number, expectedWallet?: string, chainId: PasskeyChainId = 11155111) {
  const ceremony = await readChallenge(env, id, 'login', now, chainId);
  const row = await env.OPS_DB.prepare('SELECT * FROM passkey_credentials WHERE credential_id = ?').bind(response.id).first<PasskeyCredential>();
  if (!row) return denied();
  const count = await verifyPasskeyAssertion(row, response, ceremony.challenge);
  const wallet = await credentialWallet(env, row.credential_id, chainId);
  if ((ceremony.user_id !== null && ceremony.user_id !== row.user_id) ||
      (expectedWallet !== undefined && expectedWallet.toLowerCase() !== wallet?.address)) {
    throw new EthereumApiError('failed-precondition', 'That passkey belongs to another wallet. Choose the passkey you used for this claim.');
  }
  const at = Math.max(now, Date.now());
  const secret = randomSessionSecret();
  const db = env.OPS_DB;
  const valid = "SELECT 1 FROM passkey_challenges WHERE challenge_id = ? AND purpose = 'login' AND network_id = ? AND expires_at_ms > ?";
  const results = await db.batch([
    db.prepare(`INSERT INTO passkey_sessions (secret_hash,credential_id,expires_at_ms)
      SELECT ?,?,? WHERE EXISTS (${valid}) AND EXISTS (${freshPasskeyCounter})`)
      .bind(await sha256Hex(secret), row.credential_id, at + SESSION_MS, id, chainId, at, row.credential_id, count),
    recordAcceptedCounter(db, row.credential_id, count),
    db.prepare("DELETE FROM passkey_challenges WHERE challenge_id = ? AND purpose = 'login' AND network_id = ? AND expires_at_ms > ?").bind(id, chainId, at),
  ]);
  if (results[2].meta.changes !== 1) return challengeExpired();
  if (results[0].meta.changes !== 1) return denied();
  return apiResponse(passkeyAuthRoutes['login/verify'], { challengeId: id, response, expectedWallet, chainId },
    accountSummary(row, wallet, chainId), 200, { headers: cookieHeader(secret, SESSION_MS / 1000) });
}
