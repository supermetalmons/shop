import { isRecord } from '../../shared/api/validation';
import type { TarotConfig, TarotRequest } from '../../shared/ethereum/tarot';
import { getInjectedEthereumProviderAvailability, listInjectedEthereumProviders,
  type EthereumProviderAvailability } from '../wallet/injectedEthereumProviders';
import { readSavedNfcCode, settleNfcScan } from './nfcScan';
import { tarotApi } from './tarotApi';
import type { TarotClaimIntent } from './tarotBackendRecovery';
import { readIntent, writeIntent } from './tarotBackendStorage';
import type { EthereumWallet } from './useEthereumWallet';
import { ethereumAddress, type EthereumWalletSnapshot } from './wallet';

export type SubmittedClaim = { id: string; wallet: string; transactionHash: string | null; deadline: number; settled?: boolean };
export type PendingClaim = SubmittedClaim | { id: string; transactionHash: null; settled: true; wallet?: never; deadline?: never };

const pendingMemory = new WeakMap<Window, Map<string, { value: PendingClaim | null; baseline: string | null }>>();
const recoveryKey = (config: TarotConfig, tokenId: number) => `mons.shop.tarot.pending:${config.chainId}:${config.contractAddress}:${tokenId}`;

function cachePending(browserWindow: Window, key: string, value: PendingClaim | null, baseline: string | null) {
  let entries = pendingMemory.get(browserWindow);
  if (!entries) pendingMemory.set(browserWindow, entries = new Map());
  entries.set(key, { value, baseline });
}

function parsePending(value: unknown): PendingClaim | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id) return null;
  const { id, transactionHash, deadline, settled } = value;
  if (settled === true && transactionHash === null && !('wallet' in value) && !('deadline' in value)) {
    return { id, transactionHash, settled };
  }
  const wallet = ethereumAddress(value.wallet);
  if (!wallet || typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= 0 ||
      settled !== undefined && typeof settled !== 'boolean' ||
      transactionHash !== null && (typeof transactionHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(transactionHash))) return null;
  return { id, wallet, transactionHash, deadline, ...(settled ? { settled } : {}) };
}

function readPending(browserWindow: Window, config: TarotConfig, tokenId: number): PendingClaim | null {
  const key = recoveryKey(config, tokenId);
  const cached = pendingMemory.get(browserWindow)?.get(key);
  let stored: string | null;
  try { stored = browserWindow.sessionStorage.getItem(key); } catch { return cached?.value ?? null; }
  if (cached && stored === cached.baseline) return cached.value;
  pendingMemory.get(browserWindow)?.delete(key);
  if (!stored) return null;
  try {
    const pending = parsePending(JSON.parse(stored));
    if (pending) cachePending(browserWindow, key, pending, stored);
    return pending;
  } catch { return null; }
}

function rememberPending(browserWindow: Window, config: TarotConfig, tokenId: number, value: PendingClaim | null): void {
  const key = recoveryKey(config, tokenId);
  let baseline = pendingMemory.get(browserWindow)?.get(key)?.baseline ?? null;
  try { baseline = browserWindow.sessionStorage.getItem(key); } catch {}
  const serialized = value ? JSON.stringify(value) : null;
  try {
    if (serialized !== null) browserWindow.sessionStorage.setItem(key, serialized);
    else browserWindow.sessionStorage.removeItem(key);
    if (browserWindow.sessionStorage.getItem(key) === serialized) {
      if (value) cachePending(browserWindow, key, value, serialized);
      else pendingMemory.get(browserWindow)?.delete(key);
      return;
    }
  } catch {}
  cachePending(browserWindow, key, value, baseline);
}

export type TarotClaimRuntime = ReturnType<typeof browserTarotClaimRuntime>;

export function browserTarotClaimRuntime(request: TarotRequest, wallet: () => EthereumWallet) {
  const browser = window;
  return {
    api: tarotApi,
    now: () => Date.now(),
    schedule(callback: () => void, delay: number) {
      const timer = setTimeout(callback, delay);
      return () => clearTimeout(timer);
    },
    hidden: () => browser.document.visibilityState === 'hidden',
    onFocus(listener: () => void) {
      browser.addEventListener('focus', listener);
      browser.addEventListener('pageshow', listener);
      browser.document.addEventListener('visibilitychange', listener);
      return () => {
        browser.removeEventListener('focus', listener);
        browser.removeEventListener('pageshow', listener);
        browser.document.removeEventListener('visibilitychange', listener);
      };
    },
    readPending: (config: TarotConfig) => readPending(browser, config, request.tokenId),
    writePending: (config: TarotConfig, value: PendingClaim | null) => rememberPending(browser, config, request.tokenId, value),
    readIntent: (key: string) => readIntent(browser, key),
    writeIntent: (key: string, value: TarotClaimIntent | null) => writeIntent(browser, key, value),
    readCode: () => readSavedNfcCode(browser, request.tokenId, request.testnet),
    settleScan: (accepted: boolean) => settleNfcScan(browser, request, accepted),
    provider(): EthereumProviderAvailability {
      const current = wallet();
      if (current.provider || current.providerAvailability === 'available') return 'available';
      const injected = getInjectedEthereumProviderAvailability();
      return injected === 'unknown' ? current.providerAvailability : injected;
    },
    discover: async () => { await listInjectedEthereumProviders(); },
    wallet: (): EthereumWalletSnapshot => wallet(),
    randomId: (): string => crypto.randomUUID(),
  };
}
