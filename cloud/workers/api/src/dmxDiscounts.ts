import * as sale from '../../../../shared/ethereum/dmxSale.generated.js';
import * as cards from '../../../../shared/ethereum/tarotCards.generated.js';
import { dmxOffers, discountCount as count, invalidDiscount as invalid } from './dmxDiscountOffers.js';
import type { DmxDiscountQuote } from '../../../../shared/ethereum/dmxDiscounts.js';
import { DMX_MAINNET_COLLECTION, validDmxUnitPrice } from '../../../../shared/ethereum/dmxSale.js';
import { ethereumBlockSnapshot, ethereumCallBatch, verifyEthereumBlockSnapshot, type EthereumReadContext } from './ethereumRuntime.js';

export async function readDmxDiscounts(context: EthereumReadContext, db: D1Database, controllerAddress: string, wallet: string): Promise<DmxDiscountQuote> {
  const snapshot = await ethereumBlockSnapshot(context);
  const controller = {...context, config:{...context.config, contractAddress:controllerAddress}};
  const [[owner, paused], [bound, open, amount, stock, state]] = await Promise.all([
    ethereumCallBatch(context, [cards.owner.encode(), cards.mintingPaused.encode()], snapshot.blockHash),
    ethereumCallBatch(controller, [sale.collection.encode(), sale.saleOpen.encode(), sale.PRICE.encode(),
      sale.remaining.encode(), sale.discountState.encode(wallet)], snapshot.blockHash),
  ]);
  const priceWei = String(sale.PRICE.decodeResult(amount)[0]);
  const remaining = count(sale.remaining.decodeResult(stock)[0]);
  if (cards.owner.decodeResult(owner)[0] !== controllerAddress || cards.mintingPaused.decodeResult(paused)[0] ||
    sale.collection.decodeResult(bound)[0] !== DMX_MAINNET_COLLECTION || !sale.saleOpen.decodeResult(open)[0] ||
    !validDmxUnitPrice(priceWei, true) || !remaining) return invalid();
  const [revision, allowance, used, cap, total, disabled, tiers] = sale.discountState.decodeResult(state);
  if (revision === 0n || count(total) > count(cap) || count(used) > count(total)) return invalid();
  const quote = {chainId:1, controllerAddress, wallet, ...snapshot, revision:String(revision),
    allowance:count(allowance), used:count(used), priceWei, remaining};
  const offers = disabled ? [] : await dmxOffers(db, quote, count(cap) - count(total), tiers);
  await verifyEthereumBlockSnapshot(context, snapshot);
  return {...quote, globalRemaining: disabled ? 0 : count(cap) - count(total), offers};
}
