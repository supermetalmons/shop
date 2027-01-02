import { parseAbi } from 'viem';
import contracts from '../../onchain/ethereum/fixtures/dmx-interface.json' with { type: 'json' };

export const collectionAbi = parseAbi(contracts.TarotCards);
export const saleV1Abi = parseAbi(contracts.DMXSaleController);
export const saleV2Abi = [...saleV1Abi, ...parseAbi(contracts.DMXSaleControllerV2)];
export const saleV3Abi = [...saleV2Abi, ...parseAbi(contracts.DMXSaleControllerV3)];
