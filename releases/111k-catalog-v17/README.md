# 111k mainnet catalog v17

On 24 December 2026 at 09:16:29 UTC, the Ethereum mainnet collection added **888 paintings by `duguccipourmonchat`**. The allocation made 433 eggs ready for signed holder claims and placed 455 paintings in the future crate pool. Each future painting took a free, unreserved egg slot. The total supply stayed at 111,111.

| Collection block | Paintings | Ready eggs | Future crate reveals |
| --- | ---: | ---: | ---: |
| Babyfella | 111 | 67 | 44 |
| Drifaded | 111 | 67 | 44 |
| Drifemask | 111 | 67 | 44 |
| Driframes | 111 | 66 | 45 |
| Gengafellas | 111 | 66 | 45 |
| UkiyoeFellas | 333 | 100 | 233 |
| **Total** | **888** | **433** | **455** |

The five 111-painting blocks together split exactly 60% to eggs and 40% to crates. Each block contributed 66 or 67 egg rewards, with the three extra places going to the first three of those blocks in the export. UkiyoeFellas contributed 100 egg rewards, the nearest whole number to 30% of 333.

## Publication and verification

All 433 ready records were published. By 09:31:01 UTC, one holder had hatched an egg and 432 eggs remained ready. The ledger confirmed the split for each block with no overlap, overwritten assignments, conflicts or pending retries. The registry reached revision 36 with no pending operation. Temporary allocation data was cleared.

The release passed both verification rounds. The scheduled reveal job succeeded on 24 December 2026 at 09:30:07 UTC, after the observation window. All 384 public checks of configuration, sales statistics and the ready list passed. [Live verification](verification.json)

## Catalog inputs

The [supplied export](supplied-input.json) omitted two *imago* GIF entries. The [complete input](original-input.json) restores those entries from [v16](../111k-catalog-v16/README.md) and preserves all 150,772 earlier rows. The [preflight report](preflight.json) covers 888 originals, 3,552 WebP previews, 888 trait records, artist credits, catalog boundaries and the local rehearsal.

[Normalized source](source.json.gz) · [Manifest](manifest.json.gz) · [Collection blocks](collection-blocks.json) · [Allocation workflow](../../scripts/docs/111k_reveal_ops.md#mixed-allocation)
