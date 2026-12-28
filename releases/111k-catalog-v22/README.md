# 111k mainnet catalog v22

On 28 December 2026 at 22:34:22 UTC, two collection blocks by parker ito went live on Ethereum mainnet. The release made **1,222 eggs ready to hatch** and added **4,333 paintings to future crate reveals**.

| Collection block | Paintings | Newly ready eggs | Future crates |
| --- | ---: | ---: | ---: |
| Cigarettes Look Like 1s | 2,222 | 1,111 | 1,111 |
| PreFellas | 3,333 | 111 | 3,222 |
| **Total** | **5,555** | **1,222** | **4,333** |

The ledger chose the rewards privately. Only the current holder can hatch a ready egg by signing a claim. Each painting for future crates replaced a free, unreserved egg slot. The two groups had no overlap, and all prior assignments stayed intact. Supply remained at 111,111 slots.

## Publication and verification

All 1,222 ready records were published. At 23:03:00 UTC, holders had hatched 17 eggs and 1,205 remained ready. The metadata check confirmed that ready eggs kept their rewards private and that claimed paintings carried the correct block and artist.

The operator command stopped during publication when a deployment check failed. The registry, Worker and active batch still matched the release. Publication continued, and verification resumed from the original journal at revision 48.

Both verification passes finished with no conflicts or pending retries. The scheduled reveal job succeeded after the observation window. Registry revision 51 had no pending operation, and cleanup removed the temporary allocation data. The public checks covered configuration, sale statistics and the ready list. All 894 checks passed. [Verification report](verification.json)

## Catalog inputs and media

The [paintings export](supplied-input.json) preserved all 151,589 previous painting rows. The [complete input](original-input.json) carries forward all 6,248 other rows from [v21](../111k-catalog-v21/README.md), including 1,197 GIF originals.

The [preflight report](preflight.json) covers 5,555 PNG originals, 22,220 WebP previews and 5,555 metadata files. The original files omitted artist credits. The mainnet catalog supplies the confirmed credit of parker ito for both blocks.

[Normalized source](source.json.gz) · [Manifest](manifest.json.gz) · [Collection blocks](collection-blocks.json) · [Allocation workflow](../../scripts/docs/111k_reveal_ops.md#mixed-allocation)
