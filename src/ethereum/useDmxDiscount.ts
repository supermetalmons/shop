import { useEffect, useReducer, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { dmxSaleRoutes } from '../../shared/api/dmxSale';
import type { DmxDiscountQuote } from '../../shared/ethereum/dmxDiscounts';
import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { dmxPurchaseKey, dmxPurchases, dmxReceiptConflictsWithQuote, type DmxDiscount } from './dmxSale';
import { requestEthereumRoute } from './request';
import { subscribeEthereumStorage } from './state';
import { abortableEthereumOperation } from './wallet';

export type DmxMintSelection = {
  wallet: string;
  quantity: number;
  revision: string;
  discount?: DmxDiscount;
  root?: string;
  maxQuantity?: number;
  allowanceLeft: number;
  pending: string[];
};

const changed = 'Your mint offer changed. Review the updated price and choose Mint again.';
const unavailable = 'Couldn’t verify the mint price. Please try again.';

function pendingMints(quote: DmxDiscountQuote, scope: string) {
  const rows = dmxPurchases(scope);
  const resolved = new Set(rows.filter(row => row.manualPaymentFor && row.settled).map(row => row.manualPaymentFor));
  return rows.filter(row => {
    const {discount, blockNumber, quantity} = row;
    if (!discount || row.failed || row.consumedBy || resolved.has(row.hash)) return false;
    if (blockNumber !== undefined && row.cardIds.length === quantity) {
      return dmxReceiptConflictsWithQuote(row, quote);
    }
    return !row.settled && discount.revision === quote.revision && quote.offers.some(offer =>
      offer.tierId === discount.tierId && offer.unitPriceWei === discount.unitPriceWei && offer.maxQuantity >= quantity);
  }).map(dmxPurchaseKey).sort();
}

function selectionFor(quote: DmxDiscountQuote, quantity: number, scope: string): DmxMintSelection {
  const offer = quote.offers.find(row => row.maxQuantity >= quantity);
  return {
    wallet: quote.wallet, quantity, revision: quote.revision,
    allowanceLeft: Math.max(0, quote.allowance - quote.used), pending: pendingMints(quote, scope),
    ...(offer && {maxQuantity: offer.maxQuantity, root: offer.root,
      discount: {tierId: offer.tierId, revision: quote.revision, unitPriceWei: offer.unitPriceWei, proof: offer.proof}}),
  };
}

export function useDmxDiscount(config: DmxSaleConfig | undefined, wallet: string | null, scope: string | null,
  quantity: number, enabled: boolean) {
  const client = useQueryClient();
  const active = !!(enabled && scope && wallet && config?.v3);
  const key = ['dmx-sale', 'discounts', scope, config?.priceWei] as const;
  const query = useQuery({
    queryKey: key, enabled: active, retry: false, staleTime: 0, refetchInterval: 20_000,
    queryFn: async ({signal}) => {
      if (!config || !wallet) throw new Error(unavailable);
      const value = await requestEthereumRoute(dmxSaleRoutes[1].discounts, { config, wallet }, {
        signal, query: new URLSearchParams({ wallet }), invalidResponse: unavailable, failure: () => new Error(unavailable),
      });
      if (!('offers' in value)) throw new Error(unavailable);
      return value;
    },
  });
  const quote = active && query.isSuccess && query.isFetchedAfterMount ? query.data : undefined;
  const [, refresh] = useReducer(n => n + 1, 0);
  const [review, setReview] = useState<{key: string; missing: string[]; confirmed: boolean}>();
  useEffect(() => {
    if (!active) return;
    return subscribeEthereumStorage('', () => {
      refresh();
      void client.invalidateQueries({queryKey: ['dmx-sale', 'discounts', scope]});
    }, [`${scope}:purchase:`]);
  }, [active, client, scope]);
  const selection = quote ? selectionFor(quote, quantity, scope!) : undefined;
  const reviewKey = JSON.stringify([scope, config?.priceWei, quote?.revision, selection?.pending]);
  const warning = review?.key === reviewKey;
  useEffect(() => { if (!warning) setReview(undefined); }, [warning]);
  const confirmPreviousMint = warning && !review.confirmed ? () => setReview({...review, confirmed: true}) : undefined;

  function ready(requestedQuantity: number) {
    if (!active || requestedQuantity !== quantity) return changed;
    if (selection) return true;
    if (query.fetchStatus === 'paused' || query.isError && client.getQueryState(key)?.fetchStatus === 'idle') return unavailable;
    return false;
  }

  function retry() {
    if (active && query.isError) void query.refetch({cancelRefetch: false});
  }

  function check(expected: DmxMintSelection | undefined) {
    if (!config?.v3) return;
    if (!active || !expected || expected.wallet !== wallet || expected.quantity !== quantity) {
      throw new Error(changed);
    }
    const latest = client.getQueryState<DmxDiscountQuote>(key);
    if (!latest?.data || latest.status !== 'success') throw new Error(unavailable);
    const fresh = latest.data;
    if (quantity > fresh.remaining ||
      JSON.stringify(selectionFor(fresh, quantity, scope!)) !== JSON.stringify(expected)) {
      throw new Error(changed);
    }
  }

  async function recheck(expected: DmxMintSelection | undefined,
    refreshReceipts: (keys: string[], quote: DmxDiscountQuote) => Promise<{missing: string[]; check: () => void}>,
    signal: AbortSignal) {
    if (!config?.v3) return;
    const result = await abortableEthereumOperation(query.refetch(), signal);
    if (!result.isSuccess) throw new Error(unavailable);
    const receipts = expected?.pending.length
      ? await abortableEthereumOperation(refreshReceipts(expected.pending, result.data), signal) : undefined;
    signal.throwIfAborted();
    check(expected);
    if (!receipts) return;
    const {missing} = receipts;
    if (client.getQueryData<DmxDiscountQuote>(key)?.blockHash !== result.data.blockHash) throw new Error(changed);
    if (warning && review.confirmed && JSON.stringify(missing) === JSON.stringify(review.missing)) return receipts.check;
    setReview({key: reviewKey, missing, confirmed: false});
    throw new Error(warning ? changed : 'Check your wallet activity before minting again.');
  }
  return {selection, confirmPreviousMint, ready, retry, check, recheck};
}
