import type { EthereumNetwork } from '../../shared/ethereum/network';
import { normalizeEthereumAddress as ethereumAddress } from '../../shared/ethereum/protocol';
import { ethereumProviderErrorCode, type EIP1193Provider, type EthereumProviderListener } from '../wallet/injectedEthereumProviders';
import { blockRouteReload } from '../lib/routeLoading';

export { ethereumAddress };

export type EthereumWalletSnapshot = { address: string | null; provider: EIP1193Provider | null };
export type EthereumTransaction = { to: string; data: string; value: string; chainId: number };

type EthereumSendOptions = {
  gasLimit?: (estimate: bigint) => bigint;
  beforeSend?: () => void | Promise<void>;
  beforeDispatch?: () => void;
};

type EthereumSendResult =
  | { status: 'submitted'; hash: string }
  | { status: 'not-sent' | 'cancelled' | 'rejected' | 'unknown'; error: unknown };

function isInvalidTransactionMessage(message: string): boolean {
  return /^(?:invalid transaction|invalid sender|intrinsic gas too low|exceeds block gas limit)\.?$/i.test(message) ||
    /^intrinsic gas too low: (?:gas \d+, minimum needed \d+|have \d+, want \d+)\.?$/i.test(message) ||
    /^invalid sender: (?:invalid chain id for signer: have \d+ want \d+|invalid transaction v, r, s values)\.?$/i.test(message);
}

function isInsufficientFundsMessage(message: string): boolean {
  return /^insufficient funds(?: for transfer| for gas \* price \+ value)?\.?$/i.test(message) ||
    /^insufficient funds for gas \* price \+ value: balance \d+, (?:queued cost \d+, )?tx cost \d+, overshot \d+\.?$/i.test(message);
}

function walletSendFailure(error: unknown): EthereumSendResult {
  const code = ethereumProviderErrorCode(error);
  if (code === 4001) return { status: 'cancelled', error };
  if (code !== null && [4100, 4200, -32600, -32601, -32602].includes(code)) return { status: 'rejected', error };
  if (code === -32000 || code === -32003) {
    const message = walletErrorMessage(error);
    if (isInvalidTransactionMessage(message) || isInsufficientFundsMessage(message)) {
      return { status: 'rejected', error };
    }
  }
  return { status: 'unknown', error };
}

export function ethereumChainId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const chainId = Number(BigInt(value));
  return Number.isSafeInteger(chainId) && chainId > 0 ? chainId : null;
}

function walletErrorMessage(value: unknown): string {
  try {
    const message = value && typeof value === 'object' && 'message' in value ? value.message : value;
    return typeof message === 'string' ? message.trim() : '';
  } catch { return ''; }
}

function nestedWalletErrorMessage(error: unknown): string {
  try {
    const data = error && typeof error === 'object' && 'data' in error ? error.data : null;
    if (!data || typeof data !== 'object') return '';
    const original = 'originalError' in data ? walletErrorMessage(data.originalError) : '';
    return original || walletErrorMessage(data);
  } catch { return ''; }
}

export function ethereumWalletError(error: unknown): string {
  const code = ethereumProviderErrorCode(error);
  if (code === 4001) return 'Request cancelled in your wallet.';
  if (code === -32002) return 'A request is already open. Check your Ethereum wallet.';
  let message = walletErrorMessage(error);
  if (!message || code === -32603) message = nestedWalletErrorMessage(error) || message;
  if (isInsufficientFundsMessage(message)) return 'Insufficient funds. Check that your wallet has enough ETH for the transaction and the network fee.';
  if (message) return message;
  if (code === 4100) return 'Reconnect your Ethereum account and allow the wallet request.';
  if (code === 4200) return 'Your wallet does not support this Ethereum request.';
  if (code === 4900) return 'Your Ethereum wallet is disconnected. Reconnect it to continue.';
  if (code === 4901) return 'Switch your wallet to the requested Ethereum network and reconnect.';
  return code !== null ? `Your Ethereum wallet returned error ${code}.` : 'The Ethereum request failed. Please try again.';
}

export function abortableEthereumOperation<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    if (signal.aborted) abort();
  });
}

export function ethereumOperation(getWallet: () => EthereumWalletSnapshot, network: EthereumNetwork, preparationSignal?: AbortSignal) {
  preparationSignal?.throwIfAborted();
  const initial = getWallet();
  const provider = initial.provider;
  const address = ethereumAddress(initial.address);
  if (!provider || !address) throw new Error('Connect your Ethereum wallet first.');
  const abortController = new AbortController();
  let pendingSends = 0;
  let disposed = false;
  let releaseReload: (() => void) | undefined;
  const releaseReloadIfDone = () => {
    if (!disposed || pendingSends) return;
    releaseReload?.();
    releaseReload = undefined;
  };
  const cancel = () => abortController.abort(new Error('Your Ethereum wallet changed. Please try again.'));
  const accountsChanged: EthereumProviderListener = accounts => {
    if (!Array.isArray(accounts) || ethereumAddress(accounts[0]) !== address) cancel();
  };
  const chainChanged: EthereumProviderListener = chain => {
    if (ethereumChainId(chain) !== network.chainId) cancel();
  };
  provider.on?.('accountsChanged', accountsChanged);
  provider.on?.('chainChanged', chainChanged);
  provider.on?.('disconnect', cancel);
  const assertCurrent = () => {
    preparationSignal?.throwIfAborted();
    abortController.signal.throwIfAborted();
    const current = getWallet();
    if (current.provider !== provider || ethereumAddress(current.address) !== address) {
      cancel();
      abortController.signal.throwIfAborted();
    }
  };
  const prepare = (args: Parameters<EIP1193Provider['request']>[0]) => {
    preparationSignal?.throwIfAborted();
    const reply = provider.request(args);
    return preparationSignal ? abortableEthereumOperation(reply, preparationSignal) : reply;
  };
  const verifyAccount = async () => {
    assertCurrent();
    const accounts = await prepare({ method: 'eth_accounts' });
    assertCurrent();
    if (!Array.isArray(accounts) || ethereumAddress(accounts[0]) !== address) throw new Error('Your Ethereum account changed. Connect it again.');
  };
  const ensureNetwork = async (allowSwitch = true) => {
    await verifyAccount();
    const chain = await prepare({ method: 'eth_chainId' });
    assertCurrent();
    if (ethereumChainId(chain) !== network.chainId) {
      if (!allowSwitch) throw new Error('Your wallet network changed. Review the request again.');
      try {
        await prepare({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${network.chainId.toString(16)}` }] });
      } catch (error) {
        if (ethereumProviderErrorCode(error) !== 4902) throw error;
        assertCurrent();
        await prepare({ method: 'wallet_addEthereumChain', params: [{
          chainId: `0x${network.chainId.toString(16)}`,
          chainName: network.chainName,
          nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
          rpcUrls: [network.walletRpcUrl],
          ...(network.explorerUrl ? { blockExplorerUrls: [network.explorerUrl] } : {}),
        }] });
        assertCurrent();
        await prepare({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${network.chainId.toString(16)}` }] });
      }
    }
    await verifyAccount();
    if (ethereumChainId(await prepare({ method: 'eth_chainId' })) !== network.chainId) {
      throw new Error(`Switch your wallet to ${network.chainName}.`);
    }
    assertCurrent();
  };
  return {
    address, provider, signal: abortController.signal, assertCurrent, ensureNetwork,
    async send(transaction: EthereumTransaction, options: EthereumSendOptions = {}): Promise<EthereumSendResult> {
      let dispatched = false;
      try {
        if (transaction.chainId !== network.chainId || !ethereumAddress(transaction.to) ||
          !/^0x(?:[0-9a-fA-F]{2})*$/.test(transaction.data) || !/^0x[0-9a-fA-F]+$/.test(transaction.value)) {
          throw new Error('The transaction does not match this Ethereum network.');
        }
        await ensureNetwork();
        const params = { from: address, to: transaction.to, data: transaction.data, value: transaction.value,
          chainId: `0x${network.chainId.toString(16)}` };
        let gas: string | undefined;
        if (options.gasLimit) {
          const estimate = await prepare({ method: 'eth_estimateGas', params: [params] });
          if (typeof estimate !== 'string' || !/^0x[0-9a-f]+$/i.test(estimate) || BigInt(estimate) <= 0n) {
            throw new Error('Your wallet could not estimate gas. Please try again.');
          }
          gas = `0x${options.gasLimit(BigInt(estimate)).toString(16)}`;
          await ensureNetwork();
        }
        const reserved = options.beforeSend?.();
        if (reserved) await reserved;
        assertCurrent();
        if (options.beforeDispatch) {
          options.beforeDispatch();
          assertCurrent();
        }
        releaseReload ??= blockRouteReload();
        pendingSends++;
        dispatched = true;
        const result = await provider.request({ method: 'eth_sendTransaction', params: [gas ? { ...params, gas } : params] });
        if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result)) {
          return { status: 'unknown', error: new Error('Your wallet did not return a transaction hash.') };
        }
        return { status: 'submitted', hash: result.toLowerCase() };
      } catch (error) {
        return dispatched ? walletSendFailure(error) : { status: 'not-sent', error };
      } finally {
        if (dispatched) {
          pendingSends--;
          releaseReloadIfDone();
        }
      }
    },
    dispose() {
      disposed = true;
      releaseReloadIfDone();
      provider.removeListener?.('accountsChanged', accountsChanged);
      provider.removeListener?.('chainChanged', chainChanged);
      provider.removeListener?.('disconnect', cancel);
    },
  };
}
