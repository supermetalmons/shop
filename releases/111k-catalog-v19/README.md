# 111k mainnet catalog v19

On 25 December 2026 at 15:18:20 UTC, **673 eggs became ready to hatch** on Ethereum mainnet and **673 artworks entered the future crate reveal pool**. The ledger drew from both collections together. Only the current holder can hatch a ready egg by signing a claim.

| Collection by evil biscuit | Format | Artworks |
| --- | --- | ---: |
| Drifella VII | Animated GIF | 1,195 |
| Pokefella - Bulbafella Returns | Painting | 151 |
| **Total** | | **1,346** |

Each future artwork replaced one free, unreserved egg slot. The two allocations had no overlap. Supply stayed at 111,111 slots and all existing assignments were preserved.

## Publication and verification

The operator resumed the same batch from its original journal at registry revision 39 after an interruption during publication. All 673 holder records were published. At 15:35:54 UTC, 671 eggs were still ready and holders had hatched two.

The ledger completed two verification passes with no conflicts or pending retries. The scheduled reveal job succeeded at 15:35:07 UTC after the observation window. Registry revision 42 had no pending operation, and the ledger had cleared the temporary allocation data. All 510 checks of the mainnet configuration, sales statistics and ready list passed. [Verification report](verification.json)

## Catalog inputs

The [supplied export](supplied-input.json) added 1,346 PNGs. The [complete input](original-input.json) includes the 1,195 new GIF originals and carries forward both *imago* GIFs omitted from the export, preserving every source row from [v18](../111k-catalog-v18/README.md). Each GIF and poster count together as one artwork.

The [preflight report](preflight.json) covers the original artist credits, 1,346 PNGs, 1,195 GIFs, 1,195 MP4 previews, 5,384 WebP images, 1,346 trait records and the local rehearsal.

[Normalized source](source.json.gz) · [Manifest](manifest.json.gz) · [Collection blocks](collection-blocks.json) · [Allocation workflow](../../scripts/docs/111k_reveal_ops.md#mixed-allocation)
