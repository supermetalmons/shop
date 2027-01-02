import { bindEvent, bindFunction } from '../../../shared/ethereum/abi.ts';
import type { Hex } from '../../../shared/ethereum/protocol.ts';

export const name = /* @__PURE__ */ bindFunction<[], [string]>(
  '0x06fdde03', [], ['string'],
);
export const symbol = /* @__PURE__ */ bindFunction<[], [string]>(
  '0x95d89b41', [], ['string'],
);
export const pendingOwner = /* @__PURE__ */ bindFunction<[], [string]>(
  '0xe30c3978', [], ['address'],
);
export const renderer = /* @__PURE__ */ bindFunction<[], [string]>(
  '0x8ada6b0f', [], ['address'],
);
export const contractURI = /* @__PURE__ */ bindFunction<[], [string]>(
  '0xe8a3d485', [], ['string'],
);
export const eip712Domain = /* @__PURE__ */ bindFunction<[], [fields: Hex, name: string, version: string, chainId: bigint, verifyingContract: string, salt: Hex, extensions: bigint[]]>(
  '0x84b0196e', [], ['bytes1', 'string', 'string', 'uint256', 'address', 'bytes32', 'uint256[]'],
);
export const MAX_TOKEN_ID = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x6da612d8', [], ['uint256'],
);
export const REDEMPTION_RECEIPT_OFFSET = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x4ced7b05', [], ['uint256'],
);
export const receiptTokenId = /* @__PURE__ */ bindFunction<[tokenId: bigint], [bigint]>(
  '0x35ab54ce', ['uint256'], ['uint256'],
);
export const redemptionReceiptTokenId = /* @__PURE__ */ bindFunction<[cardId: bigint], [bigint]>(
  '0x55cf49b9', ['uint256'], ['uint256'],
);
export const supportsInterface = /* @__PURE__ */ bindFunction<[interfaceId: Hex], [boolean]>(
  '0x01ffc9a7', ['bytes4'], ['bool'],
);
export const setRenderer = /* @__PURE__ */ bindFunction<[nextRenderer: string], []>(
  '0x56d3163d', ['address'], [],
);
export const acceptCollectionOwnership = /* @__PURE__ */ bindFunction<[], []>(
  '0xb48773ac', [], [],
);
export const rendererContractURI = /* @__PURE__ */ bindFunction<[collection: string], [string]>(
  '0x00844d13', ['address'], ['string'],
);
export const OwnershipTransferred = /* @__PURE__ */ bindEvent<[previousOwner: string, newOwner: string], []>(
  '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0', ['address', 'address'], [],
);
export const RendererUpdated = /* @__PURE__ */ bindEvent<[previousRenderer: string, newRenderer: string], []>(
  '0x10e9b6d73105db46c6a41a698f35efb8e1688178fe274b7b21f0bdc792de3ea5', ['address', 'address'], [],
);
export const BatchMetadataUpdate = /* @__PURE__ */ bindEvent<[], [fromTokenId: bigint, toTokenId: bigint]>(
  '0x6bd5c950a8d8df17f772f5af37cb3655737899cbf903264b9795592da439661c', [], ['uint256', 'uint256'],
);
export const ContractURIUpdated = /* @__PURE__ */ bindEvent<[], []>(
  '0xa5d4097edda6d87cb9329af83fb3712ef77eeb13738ffe43cc35a4ce305ad962', [], [],
);
export const constructorTypes = ['address', 'address', 'address'] as const;
export const setRendererSignature = 'setRenderer(address)';
export const rendererInterfaceId = '0xe9582e66';
