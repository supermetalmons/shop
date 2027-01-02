import { bindEvent, bindFunction } from './abi.ts';
import type { Hex } from './protocol.ts';

export const buy = /* @__PURE__ */ bindFunction<[quantity: bigint], []>(
  '0xd96a094a', ['uint256'], [],
);
export const buyDiscounted = /* @__PURE__ */ bindFunction<[quantity: bigint, tierId: bigint, expectedRevision: bigint, proof: Hex[]], []>(
  '0x3f53a449', ['uint256', 'uint256', 'uint256', 'bytes32[]'], [],
);
export const collection = /* @__PURE__ */ bindFunction<[], [string]>(
  '0x7de1e536', [], ['address'],
);
export const PRICE = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x8d859f3e', [], ['uint256'],
);
export const MAX_QUANTITY = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0xe41ee46a', [], ['uint256'],
);
export const remaining = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x55234ec0', [], ['uint256'],
);
export const saleOpen = /* @__PURE__ */ bindFunction<[], [boolean]>(
  '0x99288dbb', [], ['bool'],
);
export const ownedCards = /* @__PURE__ */ bindFunction<[wallet: string, cardIds: bigint[]], [owned: bigint[]]>(
  '0x2a5ec1a5', ['address', 'uint256[]'], ['uint256[]'],
);
export const predecessor = /* @__PURE__ */ bindFunction<[], [string]>(
  '0xb719d032', [], ['address'],
);
export const initialCount = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x0306d1f3', [], ['uint256'],
);
export const discountState = /* @__PURE__ */ bindFunction<[wallet: string], [revision: bigint, allowance: bigint, used: bigint, totalCap: bigint, totalUsed: bigint, paused: boolean, tiers: Array<[root: Hex, unitPriceWei: bigint, cap: bigint, enabled: boolean, used: bigint]> & { length: 8 }]>(
  '0x62ad77a2', ['address'], ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', '(bytes32,uint256,uint256,bool,uint256)[8]'],
);
export const allocationOperator = /* @__PURE__ */ bindFunction<[], [string]>(
  '0x0a18047c', [], ['address'],
);
export const allocatePaidOrder = /* @__PURE__ */ bindFunction<[orderId: Hex, quantity: bigint], [cardIds: bigint[]]>(
  '0xd16b6bcd', ['bytes32', 'uint256'], ['uint256[]'],
);
export const allocatedCards = /* @__PURE__ */ bindFunction<[orderId: Hex], [bigint[]]>(
  '0xc02b39ea', ['bytes32'], ['uint256[]'],
);
export const allocationOrderOf = /* @__PURE__ */ bindFunction<[bigint], [Hex]>(
  '0x40f4307d', ['uint256'], ['bytes32'],
);
export const CardsPurchased = /* @__PURE__ */ bindEvent<[buyer: string], [cardIds: bigint[]]>(
  '0xeb684e1b063ad79beec27750a6687dbd5df80352a342178bff15f3b2aa432c8b', ['address'], ['uint256[]'],
);
export const DiscountApplied = /* @__PURE__ */ bindEvent<[buyer: string], [tierId: bigint, revision: bigint, quantity: bigint, unitPriceWei: bigint, cardIdsHash: Hex]>(
  '0x15f8a142d432900d5de84114feab9762aabf6ed0add79aa6a108cfa6555e8c4d', ['address'], ['uint256', 'uint256', 'uint256', 'uint256', 'bytes32'],
);
export const PaidOrderAllocated = /* @__PURE__ */ bindEvent<[orderId: Hex], [cardIds: bigint[]]>(
  '0x8bf230865a36b478e59365aa499b733cdafeada7fdb041e0b8f6bacebe5a8a59', ['bytes32'], ['uint256[]'],
);
