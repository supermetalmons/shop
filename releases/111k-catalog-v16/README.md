# 111k mainnet catalog v16

On December 18, 2026 at 22:36:35 Istanbul time, **350 eggs became ready to hatch** on Ethereum mainnet. Each has a painting from *derivs* by `meinong`. The current holder signs a claim to hatch the egg. The batch preserved all earlier assignments and the full supply of 111,111 slots. No new paintings went to future reveals.

## Publication and verification

Both verification passes confirmed publication of all 350 records. At 22:50:54 Istanbul time, all 350 new eggs were publicly ready and none had hatched. The ledger reported zero conflicts and no pending retries. It cleared the temporary allocation data and the registry reached revision 33 with no pending operation.

The scheduled reveal job succeeded at 22:50:07 Istanbul time, after the observation window. Of 486 checks of the mainnet configuration, statistics and ready list, 484 passed. Configuration and statistics each returned HTTP 503 once during staging. Both recovered by the next check 22 seconds later. Every ready list check passed. [Live verification](verification.json)

The first API deployment stopped before publication when a local Worker test hit its 128 MiB heap limit. The test passed three times in isolation. The full retry passed 5,541 unit tests and 104 runtime tests with the same code and memory limit.

## Catalog inputs

The [supplied export](supplied-input.json) adds 350 paintings and omits two GIF rows from [v15](../111k-catalog-v15/README.md). The [complete input](original-input.json) restores both rows unchanged. All 150,422 previous rows match. The [preflight report](preflight.json) covers 350 originals, 1,400 WebP previews, 350 trait records, artist credits, the local rehearsal and 198 focused tests.

[Normalized source](source.json.gz) · [Manifest](manifest.json.gz) · [Collection blocks](collection-blocks.json) · [Allocation workflow](../../scripts/docs/111k_reveal_ops.md#mixed-allocation)
