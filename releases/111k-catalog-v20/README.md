# 111k mainnet catalog v20

On 27 December 2026 at 20:35:37 UTC, **400 eggs became ready to hatch** on Ethereum mainnet and **2,044 paintings entered the future crate reveal pool**. Both collection blocks credit gremlins2movie.

| Collection block | Paintings | Requested share for eggs | Newly ready eggs | Future crate reveals |
| --- | ---: | ---: | ---: | ---: |
| clayfellas quest 63 ⅓ | 222 | 80% | 178 | 44 |
| a lady and a fella buy a glue factory | 2,222 | 10% | 222 | 2,000 |
| **Total** | **2,444** | | **400** | **2,044** |

The release rounded each egg quota to the nearest whole painting. The ledger drew the two blocks separately. Only the current holder can hatch a ready egg by signing a claim. Each future painting replaced one free, unreserved egg slot. The pools had no overlap. All previous assignments stayed intact and supply remained at 111,111 slots.

## Publication and verification

All 400 holder records were published. As of 27 December 2026 at 20:51:15 UTC, 398 of these eggs were ready and 2 had hatched. The ledger completed both verification passes with no publication conflicts or pending retries.

The scheduled reveal job succeeded after the observation window. Registry revision 45 had no pending operation, and cleanup removed the temporary allocation data. All 501 checks of mainnet configuration, sale statistics and the ready list passed. [Verification report](verification.json)

## Catalog inputs and media

The [paintings export](supplied-input.json) preserved all 148,034 earlier painting rows. The [complete input](original-input.json) carries forward all 6,248 non-painting rows from [v19](../111k-catalog-v19/README.md), including 1,197 GIF originals.

The [preflight report](preflight.json) covers 2,444 PNGs, 9,776 WebP previews, 2,444 metadata files and all artist credits. One Clayfellas source metadata file listed a different image checksum. Its path and edition matched the supplied PNG. A fresh comparison verified that the published PNG preserved every pixel of the supplied original.

[Normalized source](source.json.gz) · [Manifest](manifest.json.gz) · [Collection blocks](collection-blocks.json) · [Allocation workflow](../../scripts/docs/111k_reveal_ops.md#mixed-allocation)
