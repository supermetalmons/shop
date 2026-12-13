import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { dmxOffers, discountCount as count, invalidDiscount as invalid } from './dmxDiscountOffers.js';
import type { DmxDiscountQuote } from '../../../../shared/ethereum/dmxDiscounts.js';
import { DMX_MAINNET_COLLECTION, validDmxUnitPrice } from '../../../../shared/ethereum/dmxSale.js';
import { ethereumBlockSnapshot, ethereumCallBatch, verifyEthereumBlockSnapshot, type EthereumReadContext } from './ethereumRuntime.js';

export async function readDmxDiscounts(context: EthereumReadContext, db: D1Database, controllerAddress: string, wallet: string): Promise<DmxDiscountQuote> {
  const snapshot = await ethereumBlockSnapshot(context);
  const controller = {...context, config:{...context.config, contractAddress:controllerAddress}};
  const [[owner, paused], [bound, open, amount, stock, state]] = await Promise.all([
    ethereumCallBatch(context, ['owner()', 'mintingPaused()'].map(name => encodeCall(name, [], [])), snapshot.blockHash),
    ethereumCallBatch(controller, [...['collection()', 'saleOpen()', 'PRICE()', 'remaining()'].map(name => encodeCall(name, [], [])),
      encodeCall('discountState(address)', ['address'], [wallet])], snapshot.blockHash),
  ]);
  const priceWei = String(decodeReturn(['uint256'], amount)[0]);
  const remaining = count(decodeReturn(['uint256'], stock)[0]);
  if (decodeReturn(['address'], owner)[0] !== controllerAddress || decodeReturn(['bool'], paused)[0] !== false ||
    decodeReturn(['address'], bound)[0] !== DMX_MAINNET_COLLECTION || decodeReturn(['bool'], open)[0] !== true ||
    !validDmxUnitPrice(priceWei, true) || !remaining) return invalid();
  const [revision, allowance, used, cap, total, disabled, tiers] = decodeReturn(
    ['uint256','uint256','uint256','uint256','uint256','bool','(bytes32,uint256,uint256,bool,uint256)[8]'], state);
  if (revision === 0n || count(total) > count(cap) || count(used) > count(total)) return invalid();
  const quote = {chainId:1, controllerAddress, wallet, ...snapshot, revision:String(revision),
    allowance:count(allowance), used:count(used), priceWei, remaining};
  const offers = disabled ? [] : await dmxOffers(db, quote, count(cap) - count(total), tiers);
  await verifyEthereumBlockSnapshot(context, snapshot);
  return {...quote, globalRemaining: disabled ? 0 : count(cap) - count(total), offers};
}
