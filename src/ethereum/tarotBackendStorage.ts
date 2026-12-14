import { normalizeEthereumAddress } from '../../shared/ethereum/protocol';
import { shouldPersistClaim, type TarotClaimIntent } from './tarotBackendRecovery';

const memory = new WeakMap<Window, Map<string, TarotClaimIntent | null>>();

export function readIntent(browser: Window, key: string): TarotClaimIntent | null {
  const cached = memory.get(browser);
  if (cached?.has(key)) return cached.get(key) ?? null;
  try {
    const passkey = browser.sessionStorage.getItem(key + ':passkey');
    const value: unknown = JSON.parse(passkey ?? browser.sessionStorage.getItem(key) ?? 'null');
    if (value && typeof value === 'object' && 'requestId' in value && typeof value.requestId === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.requestId) &&
      'recipient' in value && typeof value.recipient === 'string' && validRecipient(value.recipient) &&
      (!('rejected' in value) || value.rejected === 'retry' || value.rejected === 'wallet') &&
      (!('rejectionError' in value) || value.rejectionError === null || typeof value.rejectionError === 'string')) {
      return { requestId: value.requestId, recipient: value.recipient, operation: null,
        ...(passkey !== null ? { passkey: 'acknowledged' in value && value.acknowledged === true ? 'observing' as const :
          'attempted' in value && value.attempted === false ? 'unsubmitted' as const : 'uncertain' as const,
          needsSignIn: 'needsSignIn' in value && value.needsSignIn === true } : {}),
        ...('rejected' in value ? { rejected: value.rejected as 'retry' | 'wallet' } : {}),
        ...('rejectionError' in value ? { rejectionError: value.rejectionError as string | null } : {}) };
    }
  } catch {}
  return null;
}

export function writeIntent(browser: Window, key: string, value: TarotClaimIntent | null) {
  let cache = memory.get(browser);
  if (!cache) memory.set(browser, cache = new Map());
  cache.set(key, value);
  try {
    const passkey = key + ':passkey';
    const storageKey = value?.passkey ? passkey : key;
    browser.sessionStorage.removeItem(value?.passkey ? key : passkey);
    if (value && shouldPersistClaim(value)) {
      browser.sessionStorage.setItem(storageKey, JSON.stringify({
        requestId: value.requestId, recipient: value.recipient,
        attempted: value.passkey && value.passkey !== 'unsubmitted', acknowledged: value.passkey === 'observing' || undefined, needsSignIn: value.needsSignIn || undefined,
        ...(value.rejected ? { rejected: value.rejected } : {}),
        ...(value.rejectionError !== undefined ? { rejectionError: value.rejectionError } : {}) }));
    } else browser.sessionStorage.removeItem(storageKey);
  } catch {}
}

export function validRecipient(input: string): boolean {
  const value = input.trim();
  const address = normalizeEthereumAddress(value);
  if (address) return !/^0x0{40}$/.test(address);
  return value.length <= 255 && !/^0x/i.test(value) && !/\s/.test(value) && value.includes('.') && value.split('.').every(Boolean);
}
