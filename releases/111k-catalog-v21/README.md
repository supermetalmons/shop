# 111k mainnet catalog v21

On 28 December 2026 at 17:58:19 UTC, **1,000 eggs became ready to hatch** and **111 paintings entered the future crate pool** on Ethereum mainnet. All 1,111 paintings belong to *Cows* by Jim Spindle.

The ledger drew the 1,000 holder rewards privately. Only the current holder can hatch a ready egg by signing a claim. Each of the other 111 paintings replaced a free, unreserved egg slot. The two groups had no overlap, all previous assignments stayed intact, and supply remained at 111,111 slots.

## Publication and verification

At 18:30:32 UTC, holders had hatched 36 eggs and 964 remained ready. All 1,000 records were published. The claimed paintings displayed the correct block and artist, and the ready eggs kept their rewards private.

The operator resumed twice from the original journal after interruptions during publication. Both verification passes finished with zero conflicts or pending retries. The scheduled reveal job succeeded after the observation window. Registry revision 48 had no pending operation, and cleanup removed the temporary allocation data. All 1,071 checks of the public configuration, sale statistics and ready list passed. [Verification report](verification.json)

## Catalog inputs and media

The [paintings export](supplied-input.json) preserved all 150,478 earlier painting rows. The [complete input](original-input.json) also retains all 6,248 other rows from [v20](../111k-catalog-v20/README.md), including 1,197 GIF originals.

The [preflight report](preflight.json) covers the 1,111 original 1024 × 1024 PNGs, 4,444 WebP previews, 1,111 metadata files and all artist credits.

[Normalized source](source.json.gz) · [Manifest](manifest.json.gz) · [Collection blocks](collection-blocks.json) · [Allocation workflow](../../scripts/docs/111k_reveal_ops.md#mixed-allocation)
