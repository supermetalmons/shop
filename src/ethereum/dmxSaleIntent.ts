import type { DmxSaleChainId, DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import type { dmxRecoveryRequest } from './dmxPurchaseRecovery';
import type { DmxMintSelection } from './useDmxDiscount';
import type { EthereumWallet } from './useEthereumWallet';

type Wallet = Pick<EthereumWallet, 'address' | 'provider' | 'status' | 'error' | 'cancel'>;
type MintWallet =
  | { stage: 'unbound' | 'connecting' }
  | { stage: 'bound'; address: string; provider: Wallet['provider'] };

type MintIntent = Readonly<{
  kind: 'mint';
  opener: HTMLElement | null;
  chainId: DmxSaleChainId;
  wallet: MintWallet;
  quantity: number;
  priceWei: string;
  config?: DmxSaleConfig;
  selection?: DmxMintSelection;
}>;

export type DmxSaleIntent = MintIntent
  | Readonly<{ kind: 'recover'; wallet: MintWallet }>
  | Readonly<{ kind: 'connect'; wallet: MintWallet }>
  | Readonly<{ kind: 'checkout'; quantity: number; unitAmountCents: number; config?: DmxSaleConfig; authSubject: string | null }>;

export type DmxMintAction = Exclude<DmxSaleIntent['kind'], 'checkout'>;

type Recovery = {
  scope: string;
  provider: Wallet['provider'];
  config: DmxSaleConfig;
  request: ReturnType<typeof dmxRecoveryRequest>;
};

export const idleDmxSale = { phase: 'idle' } as const;
type Queued = { phase: 'queued'; intent: DmxSaleIntent };
export type DmxWaitingMint = { phase: 'waiting'; intent: MintIntent };
type Recovering = { phase: 'recovering'; recovery: Recovery };
type Checkout = { phase: 'checkout' };
export type DmxMintQuote = MintIntent & { readonly config: DmxSaleConfig };
export type DmxSaleState =
  | typeof idleDmxSale
  | Queued
  | DmxWaitingMint
  | { phase: 'preparing'; intent: DmxMintQuote; controller: AbortController }
  | { phase: 'dispatched' }
  | Recovering
  | Checkout;

export type DmxMintAttempt = {
  quote: DmxMintQuote;
  signal: AbortSignal;
  dispatch: () => void;
  finish: () => void;
};

function connecting(status: Wallet['status']) {
  return status === 'connecting' || status === 'choosing';
}

export function captureDmxMintWallet({ address, provider, status }: Pick<Wallet, 'address' | 'provider' | 'status'>): MintWallet {
  if (address) return { stage: 'bound', address, provider };
  return { stage: connecting(status) ? 'connecting' : 'unbound' };
}

export function createDmxSaleSession(notify: (state: DmxSaleState) => void) {
  let state: DmxSaleState = idleDmxSale;

  function replace(expected: DmxSaleState, next: DmxSaleState) {
    if (state !== expected) return false;
    state = next;
    notify(next);
    return true;
  }

  function cancel(wallet?: Pick<EthereumWallet, 'cancel'>) {
    if (state.phase === 'preparing') return state.controller.abort();
    if (state.phase !== 'queued' && state.phase !== 'waiting' && state.phase !== 'checkout') return;
    const cancelConnection = state.phase === 'waiting' && state.intent.wallet.stage === 'connecting';
    replace(state, idleDmxSale);
    if (cancelConnection) wallet?.cancel();
  }

  function observe(wallet: Wallet, blocked: boolean) {
    if (state.phase !== 'queued' && state.phase !== 'waiting' && state.phase !== 'preparing') return;
    if (state.phase === 'preparing') {
      if (state.controller.signal.aborted) return;
    } else if (blocked) return cancel(wallet);
    const { intent } = state;
    if (intent.kind === 'checkout') return;
    const expected = intent.wallet;
    if (expected.stage === 'bound') {
      if (wallet.address !== expected.address || wallet.provider !== expected.provider || wallet.status === 'disconnected') {
        cancel(wallet);
        return 'Your Ethereum wallet changed. Try again.';
      }
      return;
    }
    if (state.phase === 'preparing') return;
    if (expected.stage === 'connecting' && wallet.status === 'disconnected') {
      cancel(wallet);
      return wallet.error || 'Wallet connection was cancelled. Try again when you’re ready.';
    }
    if ((wallet.status === 'connected' && wallet.address && wallet.provider) ||
      (expected.stage === 'unbound' && connecting(wallet.status))) {
      const binding = captureDmxMintWallet(wallet);
      if (state.phase === 'waiting') replace(state, { phase: 'waiting', intent: { ...state.intent, wallet: binding } });
      else replace(state, { phase: 'queued', intent: { ...intent, wallet: binding } });
    }
  }

  function checkout(queued: Queued, launch: () => Promise<void>) {
    if (queued.intent.kind !== 'checkout') return;
    const active: Checkout = { phase: 'checkout' };
    if (replace(queued, active)) void launch().finally(() => replace(active, idleDmxSale));
  }

  function prepare(waiting: DmxWaitingMint, quote: DmxMintQuote): DmxMintAttempt | undefined {
    const controller = new AbortController();
    const preparing = { phase: 'preparing', intent: quote, controller } as const;
    const dispatched = { phase: 'dispatched' } as const;
    if (!replace(waiting, preparing)) return;
    return {
      quote, signal: controller.signal,
      dispatch() {
        controller.signal.throwIfAborted();
        if (!replace(preparing, dispatched)) throw new Error('This mint is no longer active.');
      },
      finish() {
        if (state === preparing || state === dispatched) replace(state, idleDmxSale);
      },
    };
  }

  return {
    get current() { return state; },
    start: (intent: DmxSaleIntent) => replace(idleDmxSale, { phase: 'queued', intent }),
    wait: (expected: Queued | DmxWaitingMint, update?: Pick<MintIntent, 'config'> | { wallet: { stage: 'connecting' } }) => {
      if (expected.intent.kind !== 'mint') return false;
      return replace(expected, { phase: 'waiting', intent: { ...expected.intent, ...update } });
    },
    recover: (expected: Queued | Recovering, recovery: Recovery) =>
      (expected.phase === 'recovering' || expected.intent.kind === 'recover') && replace(expected, { phase: 'recovering', recovery }),
    finish: (expected: Queued | Recovering | Checkout) => replace(expected, idleDmxSale),
    observe, cancel, checkout, prepare,
  };
}

export type DmxSaleSession = ReturnType<typeof createDmxSaleSession>;
