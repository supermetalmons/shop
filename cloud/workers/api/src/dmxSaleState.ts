import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, validDmxUnitPrice, type DmxSaleConfig } from '../../../../shared/ethereum/dmxSale.js';
import { EthereumApiError } from './ethereumError.js';
import { ethereumAddress, ethereumBlockSnapshot, ethereumCallBatch, type EthereumReadContext } from './ethereumRuntime.js';

export function saleConfig(env: Pick<Env, 'ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS' | 'ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS'>): DmxSaleConfig {
  return { chainId: 11155111, collectionAddress: ethereumAddress(env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS),
    controllerAddress: env.ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS ? ethereumAddress(env.ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS) : null,
    priceWei: DMX_SALE_PRICE_WEI, maxQuantity: DMX_SALE_MAX_QUANTITY, remaining: 0, saleOpen: false };
}

export function dmxSaleCacheName(base: DmxSaleConfig): string {
  return 'dmx-sale:' + base.chainId + ':' + base.collectionAddress + ':' + base.controllerAddress;
}

export async function readDmxSaleConfig(context: EthereumReadContext, base: DmxSaleConfig): Promise<DmxSaleConfig> {
  const snapshot = await ethereumBlockSnapshot(context);
  const controller = { ...context, config: { ...context.config, contractAddress: base.controllerAddress } };
  const [controllerState, collectionState] = await Promise.all([
    ethereumCallBatch(controller, ['collection()', 'PRICE()', 'MAX_QUANTITY()', 'remaining()', 'saleOpen()']
      .map(signature => encodeCall(signature, [], [])), snapshot.blockHash),
    ethereumCallBatch(context, ['owner()', 'mintingPaused()'].map(signature => encodeCall(signature, [], [])), snapshot.blockHash),
  ]);
  const [collection, price, max, supply, open] = controllerState;
  const remaining = Number(decodeReturn(['uint256'], supply)[0]);
  const unitPrice = decodeReturn(['uint256'], price)[0];
  const openOnchain = decodeReturn(['bool'], open)[0] === true;
  const priceWei = typeof unitPrice === 'bigint' ? unitPrice.toString() : null;
  if (decodeReturn(['address'], collection)[0] !== base.collectionAddress ||
    !validDmxUnitPrice(priceWei, openOnchain) ||
    decodeReturn(['uint256'], max)[0] !== BigInt(base.maxQuantity) ||
    !Number.isInteger(remaining) || remaining < 0 || remaining > 499) {
    throw new EthereumApiError('unavailable', 'DMX sale configuration does not match the deployment.');
  }
  const active = openOnchain &&
    decodeReturn(['address'], collectionState[0])[0] === base.controllerAddress &&
    decodeReturn(['bool'], collectionState[1])[0] === false;
  return { ...base, priceWei, remaining, saleOpen: active };
}
