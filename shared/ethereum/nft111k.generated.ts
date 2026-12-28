import { bindFunction } from './abi.ts';
import type { Hex } from './protocol.ts';

export const mintCrates = /* @__PURE__ */ bindFunction<[quantity: bigint], []>(
  '0x38aa175c', ['uint256'], [],
);
export const mintCratesDiscounted = /* @__PURE__ */ bindFunction<[quantity: bigint, proof: Hex[]], []>(
  '0x295a8da5', ['uint256', 'bytes32[]'], [],
);
export const mintWarehouses = /* @__PURE__ */ bindFunction<[quantity: bigint], []>(
  '0xc43f1d66', ['uint256'], [],
);
export const claimRelic = /* @__PURE__ */ bindFunction<[relicId: bigint], []>(
  '0xd4137c78', ['uint256'], [],
);
export const unboxCrate = /* @__PURE__ */ bindFunction<[tokenId: bigint], []>(
  '0x89fd8197', ['uint256'], [],
);
export const unboxCrates = /* @__PURE__ */ bindFunction<[tokenIds: bigint[]], []>(
  '0x9dddd645', ['uint256[]'], [],
);
export const unboxWarehouse = /* @__PURE__ */ bindFunction<[tokenId: bigint], []>(
  '0xedcbb680', ['uint256'], [],
);
export const unboxRelic = /* @__PURE__ */ bindFunction<[tokenId: bigint], []>(
  '0x9f0a54dc', ['uint256'], [],
);
export const safeTransferFrom = /* @__PURE__ */ bindFunction<[from: string, to: string, tokenId: bigint], []>(
  '0x42842e0e', ['address', 'address', 'uint256'], [],
);
export const redeemForDelivery = /* @__PURE__ */ bindFunction<[tokenIds: bigint[], quote: { orderId: bigint; wallet: string; fee: bigint; deadline: bigint; receiptIdsHash: Hex; configId: bigint }, signature: Hex], []>(
  '0x92aecc3b', ['uint256[]', { orderId: 'uint256', wallet: 'address', fee: 'uint256', deadline: 'uint256', receiptIdsHash: 'bytes32', configId: 'uint256' }, 'bytes'], [],
);
export const claimCrateReceipt = /* @__PURE__ */ bindFunction<[receiptId: bigint, claimId: Hex, deadline: bigint, signature: Hex], []>(
  '0xd9aa72c6', ['uint256', 'bytes32', 'uint256', 'bytes'], [],
);
export const usedClaims = /* @__PURE__ */ bindFunction<[Hex], [boolean]>(
  '0x65c6bbcb', ['bytes32'], ['bool'],
);
export const usedDeliveryOrders = /* @__PURE__ */ bindFunction<[bigint], [boolean]>(
  '0x29b36fdc', ['uint256'], ['bool'],
);
export const deliveryConfigs = /* @__PURE__ */ bindFunction<[bigint], [receiver1: string, receiver2: string, receiver2Bps: bigint, totalReceived: bigint, released1: bigint, released2: bigint]>(
  '0x8ec90b6c', ['uint256'], ['address', 'address', 'uint16', 'uint256', 'uint256', 'uint256'],
);
export const quoteSigner = /* @__PURE__ */ bindFunction<[], [string]>(
  '0xf413bdb3', [], ['address'],
);
export const stats = /* @__PURE__ */ bindFunction<[wallet: string], [snapshot: [allocatedCrates_: bigint, warehousesMinted_: bigint, artworksMinted_: bigint, cratePrice_: bigint, warehousePrice_: bigint, saleActive_: boolean, discountMerkleRoot_: Hex, discountCratePrice_: bigint, discountAllowance_: bigint, discountUsed_: bigint, relicsAllocated_: bigint, relicsMinted_: bigint, maxDiscountedMints_: bigint, totalDiscountedMints_: bigint, publicRelicsMinted_: bigint]]>(
  '0x8bcdcbf3', ['address'], ['(uint256,uint256,uint256,uint256,uint256,bool,bytes32,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)'],
);
export const publicRelicStats = /* @__PURE__ */ bindFunction<[wallet: string], [limit: bigint, minted: bigint, priceWei: bigint, active: boolean, mintable: bigint, freeLimit: bigint, freeUsed: bigint]>(
  '0x4bd22077', ['address'], ['uint256', 'uint256', 'uint256', 'bool', 'uint256', 'uint16', 'uint16'],
);
export const freeMintAllowances = /* @__PURE__ */ bindFunction<[string], [crateLimit: bigint, warehouseLimit: bigint, relicLimit: bigint, cratesUsed: bigint, warehousesUsed: bigint, relicsUsed: bigint]>(
  '0x830a8ba3', ['address'], ['uint16', 'uint16', 'uint16', 'uint16', 'uint16', 'uint16'],
);
export const getRelicClaimedMask = /* @__PURE__ */ bindFunction<[], [mask: bigint]>(
  '0x6122ae65', [], ['uint256'],
);
export const getTokenInfos = /* @__PURE__ */ bindFunction<[tokenIds: bigint[]], [infos: [kind: bigint, displayId: bigint, holder: string][]]>(
  '0x0da63d6f', ['uint256[]'], ['(uint8,uint256,address)[]'],
);
export const MAX_RELICS = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x040bf937', [], ['uint256'],
);
export const baseURI = /* @__PURE__ */ bindFunction<[], [string]>(
  '0x6c0360eb', [], ['string'],
);
export const setBaseURI = /* @__PURE__ */ bindFunction<[baseURI_: string], []>(
  '0x55f804b3', ['string'], [],
);
