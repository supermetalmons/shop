import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { currentDmxGuestSubject } from '../lib/dmxGuestSession';
import { dmxControllerScope, dmxInventoryKey, dmxReceiptsKey, dmxSaleConfigKey } from './dmxSale';
import { advanceDmxMint, mintQuoteError } from './dmxMint';
import type { DmxMintAttempt } from './dmxSaleIntent';
import type { DmxSaleRuntimeProps, dmxSaleOffer } from './dmxSalePresentation';
import type { DmxVendingReveal } from './DmxVendingPreview';
import { dmxSaleConfigQuery } from './useDmxSaleConfig';
import { useDmxDiscount } from './useDmxDiscount';
import type { useDmxPurchaseInventory } from './useDmxPurchaseInventory';
import type { useDmxStripeCheckout } from './useDmxStripeCheckout';
import { hasDmxIntent, subscribeDmxIntent } from './dmxPurchaseJournal';
import { submitDmxPurchase } from './dmxSubmission';
import { dmxRecoveryRequest, recoverDmxPurchase, type DmxRecoveryAction, type DmxRecoveryConfirmation, type DmxRecoveryOutcome } from './dmxPurchaseRecovery';
import { abortableEthereumOperation, ethereumWalletError } from './wallet';

const saleChanged = 'This sale changed. Please try again.';
const recoveryMessages: Record<DmxRecoveryOutcome, string> = {
  'earlier-recorded': 'Earlier payment saved. After finality, use Check previous mint for the current order.',
  'earlier-removed': 'Earlier selection removed. The current request is still protected.',
  'cancellation-acknowledged': 'Wallet cancellation acknowledged. No new payment was sent.',
  'failure-acknowledged': 'Failed wallet request acknowledged. No new payment was sent.',
  cleared: 'Previous request cleared. Choose Mint again to start a new purchase.',
  tracking: 'Tracking your previous mint.',
};
const saleLoadError = 'Couldn’t load this card sale.';

type PurchaseOptions = Pick<DmxSaleRuntimeProps, 'session' | 'purchase' | 'wallet' | 'blocked' | 'suspended' | 'showToast'> & {
  offer: ReturnType<typeof dmxSaleOffer>;
  configError: boolean;
  stripe: Pick<ReturnType<typeof useDmxStripeCheckout>, 'start' | 'busy' | 'dismissReveal' | 'resolvingReturn'>;
  inventory: ReturnType<typeof useDmxPurchaseInventory>;
  showPurchaseError: (message: string, pending?: boolean) => void;
  onMint: (reveal: DmxVendingReveal & { scope: string }) => void;
};

export function useDmxPurchase({ session, purchase, offer, configError, wallet, blocked, suspended, stripe,
  inventory: { owner, scope, owned, legacy, legacyScope, refreshReceipts }, showToast, showPurchaseError, onMint }: PurchaseOptions) {
  const client = useQueryClient();
  const { chainId, config, openingQuote, quantity, saleAvailable } = offer;
  const configKey = dmxSaleConfigKey(chainId);
  const recovery = purchase.phase === 'recovering' ? purchase.recovery : null;
  const recovering = !!recovery && (recovery.scope === scope || recovery.scope === legacyScope) && recovery.provider === wallet.provider;
  const recoverySuspended = suspended || wallet.status === 'choosing' || blocked;
  const verification = useRef<AbortController | null>(null);
  const closeRecovery = useCallback(() => {
    const active = session.current;
    if (active.phase === 'recovering') {
      verification.current?.abort();
      session.finish(active);
    }
  }, [session]);
  useLayoutEffect(() => () => verification.current?.abort(), [recovery, recoverySuspended]);
  const current = useRef({ wallet, scope, showToast, recoverySuspended });
  useLayoutEffect(() => {
    current.current = { wallet, scope, showToast, recoverySuspended };
    if (purchase.phase === 'recovering' && !recovering) session.finish(purchase);
    return () => { current.current.scope = null; };
  }, [wallet, scope, showToast, purchase, recovering, recoverySuspended, session]);

  const recoveryScope = useSyncExternalStore(useCallback(listener => {
    const watch = (key: string | null) => subscribeDmxIntent(key, (_, fromPeer) => {
      const active = session.current;
      if (active.phase === 'recovering' && active.recovery.scope === key && (fromPeer || !verification.current)) {
        closeRecovery();
        if (fromPeer) current.current.showToast('Your previous mint was updated in another tab.');
      }
      listener();
    });
    const active = watch(scope);
    const historical = watch(legacyScope);
    return () => { active(); historical(); };
  }, [scope, legacyScope, closeRecovery, session]), () => hasDmxIntent(legacyScope) ? legacyScope : hasDmxIntent(scope) ? scope : null, () => null);
  const recoveryNeeded = Boolean(recoveryScope);
  const offers = useDmxDiscount(config, owner, scope, quantity, saleAvailable && !recoveryNeeded);

  async function submit(attempt: DmxMintAttempt) {
    const { signal, quote } = attempt;
    const { config: sale, quantity } = quote;
    const walletScope = scope;
    if (!walletScope) return attempt.finish();
    const refreshSale = () => abortableEthereumOperation(client.fetchQuery({...dmxSaleConfigQuery(chainId), retry: false}), signal);
    let openingReveal = false;
    try {
      let checkReceipts: (() => void) | undefined;
      const checkQuote = () => {
        signal.throwIfAborted();
        const latest = client.getQueryData<DmxSaleConfig | null>(configKey);
        if (current.current.wallet.provider !== wallet.provider || current.current.wallet.address !== wallet.address) {
          throw new Error('Your Ethereum wallet changed. Try again.');
        }
        if (current.current.scope !== walletScope || !latest) throw new Error(saleChanged);
        const error = mintQuoteError(quote, latest);
        if (error) throw new Error(error);
        if (hasDmxIntent(legacyScope)) throw new Error('Check your previous mint before purchasing.');
        offers.check(quote.selection);
        checkReceipts?.();
      };
      checkQuote();
      await refreshSale();
      checkQuote();
      await submitDmxPurchase({ scope: walletScope, config: sale, quantity, wallet: () => current.current.wallet,
        signal, onDispatch: attempt.dispatch,
        discount: quote.selection?.discount,
        recheck: async stage => {
          if (stage === 'dispatch' && sale.v3 && !quote.selection?.discount) await refreshSale();
          checkReceipts = await offers.recheck(quote.selection, refreshReceipts, signal);
        },
        check: checkQuote,
        onSubmitted: hash => {
          if (current.current.scope === walletScope) {
            openingReveal = true;
            onMint({ key: hash, scope: walletScope, quantity, cardIds: [], opener: quote.opener });
          }
        },
      });
    } catch (error) {
      if (!signal.aborted && current.current.scope === walletScope) {
        showPurchaseError(ethereumWalletError(error), hasDmxIntent(walletScope));
      }
    } finally {
      attempt.finish();
      if (!openingReveal) void client.invalidateQueries({ queryKey: dmxReceiptsKey(walletScope) });
    }
  }

  async function verifyRecovery(action: DmxRecoveryAction, confirmation: DmxRecoveryConfirmation | undefined, controller: AbortController) {
    if (purchase.phase !== 'recovering' || session.current !== purchase || !recovering || !config) throw new Error(saleChanged);
    verification.current = controller;
    const check = () => {
      controller.signal.throwIfAborted();
      const latest = client.getQueryData<DmxSaleConfig | null>(configKey);
      if (session.current !== purchase || current.current.recoverySuspended ||
        current.current.scope !== scope || !latest || dmxControllerScope(latest) !== dmxControllerScope(config)) {
        throw new Error('The request changed. Check your previous mint again.');
      }
    };
    try {
      const result = await recoverDmxPurchase({scope: recovery.scope, config: recovery.config, intent: recovery.request.intent,
        wallet: () => current.current.wallet, check, action, confirmation, signal: controller.signal});
      if (typeof result !== 'string') return result;
      if (result === 'earlier-recorded' || result === 'earlier-removed') {
        void client.invalidateQueries({ queryKey: dmxInventoryKey(scope) });
      }
      if (session.current === purchase && current.current.scope === scope) {
        closeRecovery();
        current.current.showToast(recoveryMessages[result]);
      }
    } catch (error) {
      if (!controller.signal.aborted && session.current === purchase && owner) {
        try {
          const request = dmxRecoveryRequest(recovery.scope, owner);
          if (request.intent.id === recovery.request.intent.id) session.recover(purchase, { ...recovery, request });
          else closeRecovery();
        } catch { closeRecovery(); }
      }
      throw error;
    } finally {
      if (verification.current === controller) verification.current = null;
      void client.invalidateQueries({ queryKey: dmxReceiptsKey(recovery.scope) });
    }
  }

  useEffect(() => {
    if (purchase !== session.current || (purchase.phase !== 'queued' && purchase.phase !== 'waiting')) return;
    if (blocked || suspended || stripe.busy || stripe.resolvingReturn) return session.cancel(wallet);
    if (purchase.phase === 'queued') {
      const { intent } = purchase;
      const fail = (message: string) => {
        if (session.finish(purchase)) showPurchaseError(message);
      };
      if (intent.kind === 'checkout') {
        if (intent.authSubject && intent.authSubject !== currentDmxGuestSubject()) {
          return fail('Your checkout session changed. Choose Checkout again.');
        }
        session.checkout(purchase, () => stripe.start(intent.quantity, intent));
        return;
      }
      if (intent.kind === 'connect') {
        if (session.finish(purchase) && !owner && wallet.ready && wallet.status === 'disconnected') wallet.connect();
        return;
      }
      if (intent.kind === 'recover') {
        const issuingSale = recoveryScope === legacyScope ? legacy : config;
        if (!recoveryScope || !issuingSale || !owner) {
          session.finish(purchase);
          return;
        }
        try {
          session.recover(purchase, { scope: recoveryScope, config: issuingSale, provider: wallet.provider,
            request: dmxRecoveryRequest(recoveryScope, owner) });
        } catch (error) { fail(ethereumWalletError(error)); }
        return;
      }
      if (!session.wait(purchase)) return;
      if (openingQuote && configError) void client.refetchQueries({queryKey: configKey, exact: true});
      if (!intent.selection) offers.retry();
      stripe.dismissReveal();
      return;
    }
    const loadError = !config && configError && (chainId === 1 || client.getQueryState(configKey)?.status === 'error');
    const result = advanceDmxMint(session, purchase, {
      chainId, config, wallet, offers, recoveryNeeded, loadError: loadError ? saleLoadError : undefined,
    });
    if (typeof result === 'string') showPurchaseError(result);
    else if (result) void submit(result);
  });

  const purchaseError = wallet.error;
  const error = purchaseError || (configError && !config ? saleLoadError : null)
    || (owned.isError && !owned.data ? 'Couldn’t load your cards.' : null);
  const reportError = purchaseError ? showPurchaseError : showToast;
  useEffect(() => { if (error) reportError(error); }, [error, reportError]);

  return { offers, recoveryNeeded, recovery: recovering ? recovery : null, recoverySuspended, closeRecovery, verifyRecovery };
}
