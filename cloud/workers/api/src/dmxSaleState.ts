import legacy from '../../../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import { DMX_MAINNET_COLLECTION, DMX_SALE_MAX_QUANTITY, DMX_SALE_PRICE_WEI, validDmxUnitPrice, type DmxSaleChainId, type DmxSaleConfig } from '../../../../shared/ethereum/dmxSale.js';
import { normalizeEthereumAddress } from '../../../../shared/ethereum/protocol.js';
import { EthereumApiError } from './ethereumError.js';
import { ethereumAddress, ethereumBlockSnapshot, ethereumCallBatch, verifyEthereumBlockSnapshot, type EthereumReadContext } from './ethereumRuntime.js';

type SaleBindings = Pick<Env, 'ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS' | 'ETHEREUM_DMX_MAINNET_SALE_ADDRESS' |
  'ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS' | 'ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS'> & { ETHEREUM_DMX_MAINNET_SALE_VERSION: string | undefined };

export function validDmxMainnetSaleVersion(version: string | undefined, controller: string | undefined) {
  return !!controller && version === (controller.toLowerCase() === legacy.controller ? '2' : '3');
}

export function dmxCollectionAddress(env: SaleBindings, chainId: DmxSaleChainId) {
  if (chainId !== 1 && chainId !== 11155111) throw new EthereumApiError('invalid-argument', 'Unsupported DMX sale network.');
  const mainnet = chainId === 1;
  const collection = mainnet ? env.ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS : env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS;
  if (mainnet && collection?.toLowerCase() !== DMX_MAINNET_COLLECTION) {
    throw new EthereumApiError('failed-precondition', 'DMX mainnet collection does not match its release.');
  }
  return ethereumAddress(collection);
}

export function saleConfig(env: SaleBindings, chainId: DmxSaleChainId): DmxSaleConfig {
  const collectionAddress = dmxCollectionAddress(env, chainId);
  const mainnet = chainId === 1;
  const controller = mainnet ? env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS : env.ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS;
  const controllerAddress = normalizeEthereumAddress(controller);
  if (controller && (!controllerAddress || /^0x0{40}$/.test(controllerAddress))) {
    throw new EthereumApiError(mainnet ? 'failed-precondition' : 'invalid-argument', 'Invalid DMX sale controller address.');
  }
  const version = env.ETHEREUM_DMX_MAINNET_SALE_VERSION;
  if (mainnet && controllerAddress && !validDmxMainnetSaleVersion(version, controllerAddress)) {
    throw new EthereumApiError('failed-precondition', 'Invalid DMX mainnet sale version.');
  }
  const v3 = mainnet && controllerAddress && version === '3';
  return {chainId, ...(v3 && {v3: true}), collectionAddress, controllerAddress,
    priceWei: mainnet ? '0' : DMX_SALE_PRICE_WEI, maxQuantity: DMX_SALE_MAX_QUANTITY, remaining: 0, saleOpen: false};
}

export function dmxSaleCacheName(base: DmxSaleConfig): string {
  return 'dmx-sale:' + base.chainId + ':' + base.collectionAddress + ':' + base.controllerAddress;
}

export async function readDmxSaleConfig(context: EthereumReadContext, base: DmxSaleConfig, deploymentBlockHash?: string): Promise<DmxSaleConfig> {
  const snapshot = await ethereumBlockSnapshot(context);
  const collectionRead = ethereumCallBatch(context, ['owner()', 'mintingPaused()'].map(signature => encodeCall(signature, [], [])), snapshot.blockHash);
  if (base.v3) {
    const [owner] = await collectionRead;
    if (decodeReturn(['address'], owner)[0] === legacy.controller) {
      base = { ...base, controllerAddress: legacy.controller };
      delete base.v3;
      deploymentBlockHash = legacy.deploymentBlockHash;
    }
  }
  const controller = { ...context, config: { ...context.config, contractAddress: base.controllerAddress } };
  const [controllerState, collectionState] = await Promise.all([
    ethereumCallBatch(controller, ['collection()', 'PRICE()', 'MAX_QUANTITY()', 'remaining()', 'saleOpen()', ...(base.v3 ? ['predecessor()', 'initialCount()'] : [])]
      .map(signature => encodeCall(signature, [], [])), snapshot.blockHash),
    collectionRead,
  ]);
  if (base.chainId === 1 && controllerState.includes('0x')) {
    throw new EthereumApiError('failed-precondition', 'The configured DMX controller is missing a sale getter.');
  }
  const [collection, price, max, supply, open] = controllerState;
  const remaining = Number(decodeReturn(['uint256'], supply)[0]);
  const unitPrice = decodeReturn(['uint256'], price)[0];
  const openOnchain = decodeReturn(['bool'], open)[0] === true;
  const priceWei = typeof unitPrice === 'bigint' ? unitPrice.toString() : null;
  if (decodeReturn(['address'], collection)[0] !== base.collectionAddress ||
    !validDmxUnitPrice(priceWei, openOnchain) ||
    decodeReturn(['uint256'], max)[0] !== BigInt(base.maxQuantity) ||
    !Number.isInteger(remaining) || remaining < 0 || remaining > 499) {
    throw new EthereumApiError(base.chainId === 1 ? 'failed-precondition' : 'unavailable', 'DMX sale configuration does not match the deployment.');
  }
  const active = openOnchain &&
    decodeReturn(['address'], collectionState[0])[0] === base.controllerAddress &&
    decodeReturn(['bool'], collectionState[1])[0] === false;
  const config = { ...base, priceWei, remaining, saleOpen: active };
  if (base.v3) {
    const initial = Number(decodeReturn(['uint256'], controllerState[6])[0]);
    if (decodeReturn(['address'], controllerState[5])[0] !== legacy.controller ||
      initial < remaining || initial < 1 || initial > 499 || decodeReturn(['address'], collectionState[0])[0] !== base.controllerAddress) {
      throw new EthereumApiError('failed-precondition', 'Invalid DMX V3 handoff.');
    }
    return !active && remaining < 499 ? {...config, hasPurchases: true} : config;
  }
  if (base.chainId !== 1 || active || priceWei === '0' || remaining === 499) return config;
  if (remaining === 0) return { ...config, hasPurchases: true };
  if (!deploymentBlockHash || !/^0x[0-9a-f]{64}$/i.test(deploymentBlockHash)) return config;
  let initial: unknown;
  try {
    const [supplyAtDeployment] = await ethereumCallBatch(controller, [encodeCall('remaining()', [], [])], deploymentBlockHash);
    [initial] = decodeReturn(['uint256'], supplyAtDeployment);
  } catch {
    context.signal.throwIfAborted();
    return config;
  }
  if (typeof initial === 'bigint' && initial <= 499n && initial > BigInt(remaining)) {
    await verifyEthereumBlockSnapshot(context, snapshot);
    return { ...config, hasPurchases: true };
  }
  return config;
}
