import { useEffect, useReducer, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DMX_DISCOUNT_PATH, validDmxDiscountQuote, type DmxDiscountOffer, type DmxDiscountQuote } from '../../shared/ethereum/dmxDiscounts';
import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { dmxPurchaseKey, dmxPurchases, type DmxDiscount } from './dmxSale';
import { requestEthereumJson } from './request';
import { subscribeEthereumStorage } from './state';

export type DmxMintSelection = {
  wallet: string;
  quantity: number;
  regular: boolean;
  revision?: string;
  discount?: DmxDiscount;
  root?: string;
  maxQuantity?: number;
  allowanceLeft?: number;
  pending?: string[];
};

const changed = 'Your mint offer changed. Review the updated price and choose Mint again.';
const unavailable = 'Couldn’t verify your mint discount. Please try again.';

function pendingMints(quote: DmxDiscountQuote, scope: string) {
  const rows = dmxPurchases(scope);
  const resolved = new Set(rows.filter(row => row.manualPaymentFor && row.settled).map(row => row.manualPaymentFor));
  return rows.filter(row => {
    const {discount, blockNumber, quantity} = row;
    if (!discount || row.failed || row.consumedBy || resolved.has(row.hash)) return false;
    if (blockNumber !== undefined && row.cardIds.length === quantity) {
      return blockNumber > quote.blockNumber || blockNumber === quote.blockNumber && row.blockHash !== quote.blockHash;
    }
    return !row.settled && discount.revision === quote.revision && quote.offers.some(offer =>
      offer.tierId === discount.tierId && offer.unitPriceWei === discount.unitPriceWei && offer.maxQuantity >= quantity);
  }).map(dmxPurchaseKey).sort();
}

function offersFor(quote: DmxDiscountQuote, quantity: number, scope: string) {
  const offer = quote.offers.find(row => row.maxQuantity >= quantity);
  const cheapest = quote.offers[0];
  const smaller = cheapest?.unitPriceWei !== offer?.unitPriceWei ? cheapest : undefined;
  const selection: DmxMintSelection = {
    wallet: quote.wallet, quantity, regular: false, revision: quote.revision,
    allowanceLeft: Math.max(0, quote.allowance - quote.used), pending: pendingMints(quote, scope),
    ...(offer && {maxQuantity: offer.maxQuantity, root: offer.root,
      discount: {tierId: offer.tierId, revision: quote.revision, unitPriceWei: offer.unitPriceWei, proof: offer.proof}}),
  };
  return {selection, smaller};
}

export type DmxOfferDisplay = {
  selection?: DmxMintSelection;
  smaller?: DmxDiscountOffer;
  error: boolean;
  exhausted: boolean;
  regular: boolean;
  review?: () => void;
  toggle: () => void;
  retry: () => void;
};

export function useDmxDiscount(config: DmxSaleConfig | undefined, wallet: string | null, scope: string | null,
  quantity: number, enabled: boolean) {
  const client = useQueryClient();
  const active = !!(enabled && scope && wallet && config?.v3);
  const key = ['dmx-sale', 'discounts', scope, config?.priceWei] as const;
  const query = useQuery({
    queryKey: key, enabled: active, retry: false, staleTime: 0, refetchInterval: 20_000,
    queryFn: async ({signal}) => {
      const {response, value} = await requestEthereumJson(`${DMX_DISCOUNT_PATH}?wallet=${wallet}`, {signal});
      if (!response.ok || !validDmxDiscountQuote(value, config!, wallet!)) throw new Error(unavailable);
      return value;
    },
  });
  const quote = active && query.isSuccess && query.isFetchedAfterMount ? query.data : undefined;
  const [, refresh] = useReducer(n => n + 1, 0);
  const [regularKey, setRegularKey] = useState<string | null>(null);
  const [review, setReview] = useState<{key: string; missing: string[]; confirmed: boolean}>();
  const choiceKey = `${scope}:${config?.priceWei}:${quantity}`;
  const regular = regularKey === choiceKey;
  useEffect(() => { if (!active || !regular) setRegularKey(null); }, [active, regular]);
  useEffect(() => {
    if (!active) return;
    return subscribeEthereumStorage('', () => {
      refresh();
      void client.invalidateQueries({queryKey: ['dmx-sale', 'discounts', scope]});
    }, [`${scope}:purchase:`]);
  }, [active, client, scope]);
  const current = quote && !regular ? offersFor(quote, quantity, scope!) : undefined;
  const reviewKey = JSON.stringify([scope, config?.priceWei, quote?.revision, current?.selection.pending]);
  const warning = review?.key === reviewKey;
  useEffect(() => { if (!warning) setReview(undefined); }, [warning]);
  const display: DmxOfferDisplay | undefined = active ? {
    selection: regular ? {wallet: wallet!, quantity, regular} : current?.selection,
    smaller: current?.smaller, regular, error: query.isError, exhausted: !!quote?.used && quote.used >= quote.allowance,
    review: warning && !review.confirmed ? () => setReview({...review, confirmed: true}) : undefined,
    toggle: () => setRegularKey(regular ? null : choiceKey),
    retry: () => { setRegularKey(null); void query.refetch(); },
  } : undefined;

  function check(expected: DmxMintSelection | undefined) {
    if (!config?.v3) return;
    if (!active || !expected || expected.wallet !== wallet || expected.quantity !== quantity || expected.regular !== regular) {
      throw new Error(changed);
    }
    if (regular) return;
    const latest = client.getQueryState<DmxDiscountQuote>(key);
    if (!latest?.data || latest.status !== 'success') throw new Error(unavailable);
    const fresh = latest.data;
    if (quantity > fresh.remaining ||
      JSON.stringify(offersFor(fresh, quantity, scope!).selection) !== JSON.stringify(expected)) {
      throw new Error(changed);
    }
  }

  async function recheck(expected: DmxMintSelection | undefined,
    refreshReceipts: (keys: string[], quote: DmxDiscountQuote) => Promise<{missing: string[]; check: () => void}>) {
    if (!config?.v3 || expected?.regular) return;
    const result = await query.refetch();
    if (!result.isSuccess) throw new Error(unavailable);
    const receipts = expected?.pending?.length ? await refreshReceipts(expected.pending, result.data) : undefined;
    check(expected);
    if (!receipts) return;
    const {missing} = receipts;
    if (client.getQueryData<DmxDiscountQuote>(key)?.blockHash !== result.data.blockHash) throw new Error(changed);
    if (warning && review.confirmed && JSON.stringify(missing) === JSON.stringify(review.missing)) return receipts.check;
    setReview({key: reviewKey, missing, confirmed: false});
    throw new Error(warning ? changed : 'Check your wallet activity before minting again.');
  }
  return {display, check, recheck};
}
