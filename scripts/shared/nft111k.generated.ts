import { bindFunction } from '../../shared/ethereum/abi.ts';

export const saleActive = /* @__PURE__ */ bindFunction<[], [boolean]>(
  '0x68428a1b', [], ['bool'],
);
export const redemptionsPaused = /* @__PURE__ */ bindFunction<[], [boolean]>(
  '0x24f2fe24', [], ['bool'],
);
export const previewTokenURIs = /* @__PURE__ */ bindFunction<[kinds: bigint[], displayIds: bigint[]], [uris: string[]]>(
  '0xfc666a78', ['uint8[]', 'uint256[]'], ['string[]'],
);
export const MAX_UNBOX_QUANTITY = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x7c24d003', [], ['uint256'],
);
export const CRATES_PER_RELIC = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x528d96bd', [], ['uint256'],
);
export const RELIC_RECEIPT_OFFSET = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0xf55db67b', [], ['uint256'],
);
export const deliveryConfigCount = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0xe3636d5b', [], ['uint256'],
);
export const mintRecipientCount = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x67ed839d', [], ['uint256'],
);
export const mintRecipients = /* @__PURE__ */ bindFunction<[bigint], [string]>(
  '0x73147f46', ['uint256'], ['address'],
);
export const mintSharesBps = /* @__PURE__ */ bindFunction<[string], [bigint]>(
  '0x49cfbe40', ['address'], ['uint256'],
);
export const totalMintReceived = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x842886cb', [], ['uint256'],
);
export const totalMintReleased = /* @__PURE__ */ bindFunction<[], [bigint]>(
  '0x1be73d36', [], ['uint256'],
);
export const mintReleased = /* @__PURE__ */ bindFunction<[string], [bigint]>(
  '0xccbb51c3', ['address'], ['uint256'],
);
export const releasableMint = /* @__PURE__ */ bindFunction<[recipient: string], [bigint]>(
  '0xbea48648', ['address'], ['uint256'],
);
