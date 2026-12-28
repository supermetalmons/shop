# 111k mainnet catalog v13

On December 13, 2026 at 03:07:55 Istanbul time, Ethereum mainnet activated *driflady bodies*. The batch made 600 eggs ready for signed holder claims and added 630 paintings to the future reveal pool. Those 630 paintings replaced free, unreserved egg slots. The two groups have no overlap. All 111,111 slots and existing assignments were preserved.

At 03:25:55 Istanbul time, 19 eggs from this batch had hatched and the remaining 581 were publicly ready. All 600 metadata records were published. Two verification passes found no conflicts or pending retries. The scheduler ran successfully at 03:10, 03:15, 03:20 and 03:25. The ledger cleared its temporary rows, and the registry reached revision 24 and catalog revision 6 with no pending operation. [Live verification](verification.json)

Sales, reveals and claims stayed enabled. All 501 checks of mainnet configuration, statistics and the public ready list passed. The first local rollout check exceeded the memory limit while reading large Unicode metadata. The API now stores those documents in memory as UTF-8 when that saves space and preserves the exact text. The original 128 MiB test, all 4,339 API unit tests and all 104 runtime tests passed before deployment.

The [complete input](original-input.json) preserves all 148,623 entries from [v12](../111k-catalog-v12/README.md) and adds 1,230 primary paintings. The [preflight report](preflight.json) records the reviewed definition, local rehearsal and checks of 1,230 originals, 1,230 trait sources and 4,920 WebP variants.

[Normalized source](source.json.gz) · [Manifest](manifest.json.gz) · [Collection blocks](collection-blocks.json) · [Allocation workflow](../../scripts/docs/111k_reveal_ops.md#mixed-allocation)

## Artist correction on December 14, 2026

The preflight recorded evil biscuit for the entire block. The Worker now uses [two artist overrides](../../shared/ethereum/mainnet111kArtistOverrides.json) for new reveals and hatches. Across the 1,230 paintings, 613 credit evil biscuit, 488 credit gremlins2movie and 129 credit meinong.

Of the 337 paintings already published, we corrected 130 to gremlins2movie and 32 to meinong. The other 175 already credited evil biscuit correctly. We verified that every other trait and artwork identity stayed the same.
