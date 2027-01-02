import { bindEvent, bindFunction } from './abi.ts';
import type { Hex } from './protocol.ts';

export const claim = /* @__PURE__ */ bindFunction<[tokenId: bigint, deadline: bigint, signature: Hex], []>(
  '0x5eddd157', ['uint256', 'uint256', 'bytes'], [],
);
export const claimTo = /* @__PURE__ */ bindFunction<[recipient: string, tokenId: bigint, deadline: bigint, signature: Hex], []>(
  '0x5320a138', ['address', 'uint256', 'uint256', 'bytes'], [],
);
export const claimed = /* @__PURE__ */ bindFunction<[tokenId: bigint], [boolean]>(
  '0xdbe7e3bd', ['uint256'], ['bool'],
);
export const mintTo = /* @__PURE__ */ bindFunction<[recipient: string, cardIds: bigint[]], []>(
  '0xc847bc64', ['address', 'uint256[]'], [],
);
export const mintToAuthorized = /* @__PURE__ */ bindFunction<[cardIds: bigint[], quote: { authorizationId: Hex; recipient: string; deadline: bigint }, signature: Hex], []>(
  '0xa9ee73b5', ['uint256[]', { authorizationId: 'bytes32', recipient: 'address', deadline: 'uint256' }, 'bytes'], [],
);
export const redeem = /* @__PURE__ */ bindFunction<[inputCardIds: bigint[], outputCardIds: bigint[], quote: { orderId: bigint; wallet: string; recipient: string; fee: bigint; deadline: bigint; configId: bigint }, signature: Hex], []>(
  '0xe00641ca', ['uint256[]', 'uint256[]', { orderId: 'uint256', wallet: 'address', recipient: 'address', fee: 'uint256', deadline: 'uint256', configId: 'uint256' }, 'bytes'], [],
);
export const MAX_CARDS = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x7e744a76', [], ['uint256'],
);
export const INITIAL_CARDS = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x77d858a8', [], ['uint256'],
);
export const RECEIPT_OFFSET = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x9f293f65', [], ['uint256'],
);
export const MAX_AUTHORIZATION_LIFETIME = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x8f199ac9', [], ['uint256'],
);
export const owner = /* @__PURE__ */ bindFunction<[], [string]>(
  '0x8da5cb5b', [], ['address'],
);
export const ownerOf = /* @__PURE__ */ bindFunction<[tokenId: bigint], [string]>(
  '0x6352211e', ['uint256'], ['address'],
);
export const quoteSigner = /* @__PURE__ */ bindFunction<[], [string]>(
  '0xf413bdb3', [], ['address'],
);
export const mintingPaused = /* @__PURE__ */ bindFunction<[], [boolean]>(
  '0xe1a283d6', [], ['bool'],
);
export const redemptionsPaused = /* @__PURE__ */ bindFunction<[], [boolean]>(
  '0x24f2fe24', [], ['bool'],
);
export const usedRedemptionOrders = /* @__PURE__ */ bindFunction<[bigint], [boolean]>(
  '0x6f4160a4', ['uint256'], ['bool'],
);
export const TarotClaimed = /* @__PURE__ */ bindEvent<[wallet: string, tokenId: bigint, receiptTokenId: bigint], []>(
  '0x6f1b7e4e6ae18f3bc6366a5171d73ed12a02fa2de7819226e86e0cae8a19baaf', ['address', 'uint256', 'uint256'], [],
);
export const CardsMinted = /* @__PURE__ */ bindEvent<[recipient: string, authorizationId: Hex], [cardIds: bigint[]]>(
  '0xa52f7f6ba9fe7832fd854bbd02442e7f592451ee01cb5d68c78d0736d7761205', ['address', 'bytes32'], ['uint256[]'],
);
export const CardsRedeemed = /* @__PURE__ */ bindEvent<[orderId: bigint, wallet: string, recipient: string], [fee: bigint, inputCardIds: bigint[], outputCardIds: bigint[], receiptIds: bigint[], configId: bigint]>(
  '0x17ee2b7419cafc7dd42b30aca68366c520261c254a2cee79a0427949693b3434', ['uint256', 'address', 'address'], ['uint256', 'uint256[]', 'uint256[]', 'uint256[]', 'uint256'],
);
export const Transfer = /* @__PURE__ */ bindEvent<[from: string, to: string, tokenId: bigint], []>(
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', ['address', 'address', 'uint256'], [],
);
export const passkeyTokenMethods = [
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function supportsInterface(bytes4 interfaceId) view returns (bool)"
] as const;
