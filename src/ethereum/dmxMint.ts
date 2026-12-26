import type { DmxSaleChainId, DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { dmxControllerScope } from './dmxSale';
import type { DmxMintQuote, DmxSaleSession, DmxWaitingMint } from './dmxSaleIntent';
import type { useDmxDiscount } from './useDmxDiscount';
import type { EthereumWallet } from './useEthereumWallet';

type MintContext = {
  chainId: DmxSaleChainId;
  config?: DmxSaleConfig;
  loadError?: string;
  recoveryNeeded: boolean;
  wallet: Pick<EthereumWallet, 'ready' | 'connect' | 'cancel' | 'status'>;
  offers: Pick<ReturnType<typeof useDmxDiscount>, 'selection' | 'ready'>;
};

export function mintQuoteError(quote: DmxMintQuote, sale: DmxSaleConfig) {
  if (sale.chainId !== quote.chainId || dmxControllerScope(sale) !== dmxControllerScope(quote.config) ||
    quote.config.v3 !== sale.v3) return 'This sale changed. Please try again.';
  if (!sale.saleOpen || sale.remaining === 0 || (sale.chainId === 1 && sale.storefrontVisible !== true)) return 'Minting is unavailable.';
  if (sale.priceWei !== quote.priceWei) return 'The mint price changed. Review the updated price and choose Mint again.';
  if (sale.remaining < quote.quantity) return 'That quantity is no longer available.';
}

export function advanceDmxMint(session: DmxSaleSession, waiting: DmxWaitingMint, context: MintContext) {
  if (session.current !== waiting) return;
  const { chainId, config, loadError, recoveryNeeded, wallet, offers } = context;
  const { intent } = waiting;
  const stop = (message?: string) => {
    session.cancel(wallet);
    return message;
  };
  if (intent.chainId !== chainId || (!intent.selection && offers.selection?.discount)) return stop();
  if (loadError) return stop(loadError);
  if (config && recoveryNeeded) return stop('Choose Check previous mint to review your wallet request.');
  const quote = config ? { ...intent, config: intent.config ?? config } : undefined;
  if (config && quote) {
    const error = mintQuoteError(quote, config);
    if (error) return stop(error);
    if (!intent.config) {
      session.wait(waiting, { config });
      return;
    }
  }
  if (!wallet.ready || wallet.status === 'restoring') return;
  if (wallet.status === 'disconnected' && intent.wallet.stage === 'unbound') {
    session.wait(waiting, { wallet: { stage: 'connecting' } });
    try { wallet.connect(); }
    catch (error) { return stop(error instanceof Error ? error.message : 'Couldn’t connect your Ethereum wallet.'); }
    return;
  }
  if (wallet.status !== 'connected' || intent.wallet.stage !== 'bound' || !quote) return;
  if (quote.config.v3 && !quote.selection) {
    const ready = offers.ready(quote.quantity);
    if (typeof ready === 'string') return stop(ready);
    if (!ready || !offers.selection) return;
    return session.prepare(waiting, { ...quote, selection: offers.selection });
  }
  return session.prepare(waiting, quote);
}
