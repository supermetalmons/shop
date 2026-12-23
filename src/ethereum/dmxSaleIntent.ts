import type { DmxSaleChainId, DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import type { DmxMintSelection } from './useDmxDiscount';
import type { EthereumWallet } from './useEthereumWallet';

type Wallet = Pick<EthereumWallet, 'address' | 'provider' | 'status' | 'error'>;
type MintWallet =
  | { stage: 'unbound' | 'connecting' }
  | { stage: 'bound'; address: string; provider: Wallet['provider'] };

export type DmxMintQuote = {
  readonly chainId: DmxSaleChainId;
  readonly wallet: MintWallet;
  readonly quantity: number;
  readonly priceWei: string;
  config?: DmxSaleConfig;
  selection?: DmxMintSelection;
};

export type DmxMintAction = 'mint' | 'connect' | 'recover';
export type DmxSaleIntent =
  | Readonly<DmxMintQuote & { kind: 'mint'; mintAction: DmxMintAction; opener: HTMLElement | null }>
  | Readonly<{ kind: 'checkout'; quantity: number; unitAmountCents: number; config?: DmxSaleConfig; authSubject: string | null }>;

export const idleDmxQueue = { kind: 'idle' } as const;
export type DmxSaleQueue = typeof idleDmxQueue | DmxSaleIntent;

function connecting(status: Wallet['status']) {
  return status === 'connecting' || status === 'choosing';
}

export function captureDmxMintWallet({ address, provider, status }: Wallet): MintWallet {
  if (address) return { stage: 'bound', address, provider };
  return { stage: connecting(status) ? 'connecting' : 'unbound' };
}

export function dmxMintWalletError(expected: MintWallet, wallet: Wallet) {
  if (expected.stage === 'bound' && (wallet.address !== expected.address || wallet.provider !== expected.provider)) {
    return 'Your Ethereum wallet changed. Try again.';
  }
  if (expected.stage === 'connecting' && wallet.status === 'disconnected') {
    return wallet.error || 'Wallet connection was cancelled. Try again when you’re ready.';
  }
  return null;
}

export function advanceDmxSaleQueue(queue: DmxSaleQueue, wallet: Wallet, blocked: boolean): { next: DmxSaleQueue; error: string | null } {
  const error = queue.kind === 'mint' ? dmxMintWalletError(queue.wallet, wallet) : null;
  if (blocked || error) return { next: idleDmxQueue, error };
  if (queue.kind === 'mint' && queue.wallet.stage !== 'bound') {
    if (wallet.status === 'connected' && wallet.address && wallet.provider) {
      return { next: { ...queue, wallet: captureDmxMintWallet(wallet) }, error };
    }
    if (queue.wallet.stage === 'unbound' && connecting(wallet.status)) {
      return { next: { ...queue, wallet: { stage: 'connecting' } }, error };
    }
  }
  return { next: queue, error };
}
