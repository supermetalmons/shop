# Approved 111k receipt images

This renderer preserves the receipt template and artwork placement approved on
28 November 2026. It creates local 2000 × 2000 PNGs from the published painting
alt images. It never uploads media, updates metadata, signs transactions or burns
NFTs.

![Approved receipt layout](reference/layout-preview.webp)

## Render original artwork tokens

```sh
npm run render:receipts -- --token-ids 2900,4009 --output /absolute/path/receipts
```

IDs are original artwork token IDs from Ethereum mainnet collection
`0x08cded8258730bda384ff198001e47a1b50f7f9d`, deployment `mainnet-v1`.
The command verifies the scoped public collection configuration, reads each
original token's public metadata and derives its painting asset ID from
`metadata.image`. Painting asset IDs are independent of NFT token IDs.
Only canonical revealed painting images are eligible. Missing alt images fail;
the original image is not substituted.

Each output is named `<originalTokenId>.png`. The accompanying
`render-manifest.json` records collection identity, original and receipt token
IDs, metadata and source URLs, byte checksums, preset identity, output checksums
and exact placement. It contains the intended receipt media URL
`https://cdn.lil.org/nft/111k/receipts/<originalTokenId>.png`; producing the file
does not publish that URL. Receipt token IDs are `1,000,000 + originalTokenId`.

The output directory must be explicit. Existing images or a rendering manifest
require `--overwrite`; linked output files and directories are rejected. Frozen
manifest output paths are provenance only. Every new file is written under the
newly supplied output directory.

Publication saves existing images in `.receipt-publish/` and moves the previous
manifest there before replacing any image. The new manifest is published last.
Ordinary publication errors restore the previous batch. If the process is killed
or rollback fails, the recovery directory remains and blocks another render;
partially replaced images have no published manifest claiming they are complete.
Keep the recovery files until the batch is restored. `publication.json` lists all
affected files and which previously existed: restore saved PNGs first, remove
affected files that did not previously exist, and restore any saved manifest last.
If an earlier rollback already restored a PNG, its backup will have been moved
back into place. Remove `.receipt-publish/` only after checking the restored
manifest's image hashes, then retry. If no manifest previously existed, leave it
absent after restoring the prior files. An already published manifest whose image
hashes all match also permits removing a leftover recovery directory.

## Freeze inputs before burning

Render and retain the manifest before an artwork burn. The onchain `tokenURI`
query rejects a burned original, while newly minted receipt metadata may still
contain its placeholder image. Never derive the painting asset ID from a receipt
token number or the placeholder.

To reproduce a prepared rendering after the original was burned:

```sh
npm run render:receipts -- --manifest /absolute/path/render-manifest.json \
  --output /absolute/path/receipt-reproduction
```

Frozen manifests must be regular files of at most 5 MiB; links and special files
are rejected. The frozen mode uses the recorded alt source and requires its SHA-256 to match.
It first uses an existing `sourcePath`, then its content-addressed local cache,
then the exact canonical source URL. A changed local source or changed remote
bytes are rejected. It does not refresh the original metadata or replace the
frozen catalog revision. For an operation archive, preserve the source WebPs next
to the manifest and update `sourcePath` to those local relative paths before
freezing the operation's journal. Operation evidence belongs in `.operations/`.

## Exact approved recipe

The complete 4061 × 4061 source template is bundled in `assets/`; rendering has no
dependency on Downloads files or earlier work-in-progress outputs. `preset.json`
pins the template checksum, source provenance and settings:

- Resize the template to 2000 × 2000 with Lanczos, at 8-bit depth.
- Remove only fully transparent outer padding from the alt image. Preserve faint
  alpha edges, artwork proportions and all visible artwork.
- Resize to fit 1038 × 1038 with Lanczos, allowing the original approved upscaling.
- Center at `(1000,1074)`, using `Math.round(center - dimension / 2)` independently
  for each coordinate. Portraits are normally 962 × 1038 at `(519,555)`; squares
  are 1038 × 1038 at `(481,555)`. The 963-pixel-wide reference also begins at x519.
- Composite with `Over`, export 8-bit PNG with compression level 9. Preserve the
  source sRGB interpretation; do not add a canvas render, crop artwork or flatten
  its transparency onto a separate background.

Use the repository's Node.js version and ImageMagick **7.1.2-13 Q16-HDRI** with
WebP and PNG support. A different ImageMagick version is rejected. All work is
headless and uses local native image composition. PNG byte checksums may vary
with embedded file metadata; approved appearance is checked using decoded RGBA8
pixels.

## Verify reproduction

```sh
npm run render:receipts -- --verify
node --test scripts/111k-receipts/render.test.mjs
```

Verification needs no network access. It checks the bundled template and preview,
renders the exact portrait, square and odd-width alt fixtures, then compares their
placements and every decoded RGBA8 pixel against the approved published receipts.
The reference manifest records source and published-file provenance. The full
layout sample is unnecessary for rendering and is retained only as the small
preview above.

Downloaded sources use `.cache/111k-receipts/sources/` with content-addressed names.
Verification uses `.cache/111k-receipts/verification/` and removes each temporary
run directory when finished. Intermediate rendered layers are removed after each
render, including caught failures. Interrupted runs may also leave
`.receipt-work-*` directories, which can be removed after publication recovery.
Generated output directories and private operation evidence are separate from
this disposable cache.
