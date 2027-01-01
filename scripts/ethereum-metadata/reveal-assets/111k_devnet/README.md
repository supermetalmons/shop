# 111k reveal asset catalog

[manifest.json](manifest.json) is the generated `111k-v33` reveal catalog for fresh
deployments and explicit catalog expansion. [source.json](source.json) preserves the
ordinary artwork dimensions from the complete release input. Both import commands
validate and exclude known relics and owner-supplement animations. The catalog uses the media root
`https://cdn.lil.org/nft/111k/`; metadata JSONs still use the deployment's
`cdn.mons.shop` prefix. See the [reveal runbook](../../../docs/111k_reveal_ops.md)
for publication and registration.

## Fresh deployment allocation

| Category | Allocated | `image` | `animation_url` | Ratio |
| --- | ---: | --- | --- | --- |
| Eggs | 890 | `eggs/{id}.png` | — | 1:1 |
| Paintings | 104,255 | `paintings/{id}.png` | — | Per ID |
| Videos | 58 | `videos/{id}.webp` | `videos/{id}.mp4` | Per ID |
| 3D | 3,000 | `3d/{id}.png` | `3d/{id}.glb` | 1:1 preview |
| Animated | 1,687 | `animated/{id}.png` | `animated/{id}.mp4` or `animated/{id}.gif` | Per ID |
| HTML | 1,221 | `html/{id}.png` | `html/clean/{id}.html` for Drifella V, otherwise `html/{id}.html` | Per ID |
| **Artwork total** | **111,111** | | | |

Category-local IDs are independent of onchain token IDs. Animation IDs skip
the historical owner supplement. Resolve them through
`categories.animated.assetIds`. The other primary categories use consecutive
IDs starting at 1. A fresh deployment uses IDs 1–890 from the 76,700
available egg PNGs. Each import recalculates
the egg allocation as `111111 - nonEggArtworkCount` and rejects an insufficient
egg inventory or more than 111,111 non-egg artworks.

Paintings 1–68,980 also have `paintings/alt/{id}.webp` variants. Later paintings
have only the primary image. The catalog records alternate paths and ratios
separately. Each painting occupies one slot. The 365 originals in *All Spring,
This Small Impossibility—To Paint the Sound of a Butterfly's Wings* use
`image/jpeg` at the canonical `paintings/{id}.png` URLs. Other primary paintings
use `image/png`. Video MP4/poster pairs also count as one artwork each.
3D models default to GLB and animated originals default to MP4. A matching
`animated/{id}.gif` entry selects a GIF original for that poster. The
[`animated/mid/{id}.mp4` preview](../../../docs/111k_web_assets.md) is a separate
web asset. Each poster and its animation count as one artwork.

Videos are not uniformly 16:9: 53 have that ratio, four use 427:240, and one uses
54:31. Always render the stored per-asset ratio. Ratios describe media proportions,
not original pixel dimensions or model geometry.

The separately cataloged 85,556 receipts all use
`https://cdn.lil.org/nft/111k/placeholder.png` at 466:503. They are not part of the
artwork allocation or a per-category receipt metadata mapping. Unrevealed artwork
and every artwork, crate, and relic receipt metadata template use this same
placeholder. Crates use `crate.webp` at 4:3 and warehouses use `warehouse.webp` at
3:2 under the same CDN root. New relic publications use `relics/{id}.png` for
IDs 1–18 under that root; existing publications retain their recorded image URLs.

## Import an updated dimensions map

For a live release, [mixed allocation](../../../docs/111k_reveal_ops.md#mixed-allocation)
accepts individual family exports directly. Repeat `--source` for each supplied
file. The runner restores recorded animation and HTML originals from the
verified input and accepts `--gif-receipt` for new GIF originals. The standalone import commands below require a complete working
input.

The importer accepts a complete JSON object mapping relative media paths to
`[width, height]` integer pairs or `[width, height, collectionBlock]` tuples.
Collection blocks must be nonempty strings and agree across companions.
Include both rows for video pairs. For 3D and HTML works, record the PNG
dimensions and block. An optional `.html` row must match the PNG tuple.
Legacy pairs remain supported. Preserve existing block labels on expansion.

Retain all 1,197 GIF entries for *imago* and *Drifella VII* in future inputs.
If an export omits them, copy those rows from the previous catalog
into the working input and keep the supplied export unchanged. Each GIF must
match its PNG poster's aspect ratio and block. Include only one original
animation format per poster. Run these commands from the shop repository.

```sh
npm run ethereum:assets -- import --source /path/to/updated/111k.json --catalog-version 111k-v34
npm run ethereum:assets -- collection-blocks --source /path/to/updated/111k.json
npm run check:ethereum-assets
```

The first imported revision is `111k-v4`. Use a higher explicit catalog version
whenever the source, allocation settings, or generated manifest changes. An
identical import at the same version is a no-op. The importer rejects changed
content at the same version and refuses lower versions. Advancing the version
retains the previous manifest in the supported catalog registry as part of the same
recoverable write. The collection-block check verifies all previously bound catalog
versions are still available. Before writing a higher revision, the importer
checks candidate media against retained catalogs, including before the first
collection-block import. It checks supplied labels against recorded bindings.
Two-value dimension maps can still use a separate labeled source.
For additions to an existing
pool, use the [catalog expansion operation](../../../docs/111k_reveal_ops.md#mixed-allocation)
instead of a standalone import. It preserves existing token artwork, reserves owner rewards privately, and exchanges future artworks for free eggs.
Other incompatible catalog changes still require a fresh deployment.

`--source` defaults to the preserved source, and `--catalog-version` defaults
to the current revision. `--available-eggs` overrides the saved available egg
count when new egg inventory is supplied; it does not directly set the
allocated count. The source snapshot and settings are preserved with the
generated manifest. No command here uploads assets or changes a deployment.

If an import is interrupted, rerun the same command. Before validating the
catalog, the importer restores the previous files from its recovery journal
under `.cache/111k-assets/`, then retries. Keep that directory until recovery
finishes. Check mode reports pending recovery without changing files.

```sh
npm run ethereum:assets -- import --check
```

Check mode regenerates in memory and compares the source, manifest, shared
descriptor, compact catalogs and per-category reference JSONs without writing files.
The API and frontend check commands include this verification. Imports validate supported
paths, positive safe-integer dimensions, primary IDs with the historical
animation gaps, alternate IDs, media pairs and supply before writing outputs.

## Compact catalogs and exact reproduction

[`revealCatalogHistory.json`](../../../../shared/ethereum/revealCatalogHistory.json)
is the source for historical manifests, beginning with `111k-v5`. Each upgrade
appends the previous manifest in compact form and copies its reviewed descriptor
to [`revealCatalogChecksums.json`](../../../../shared/ethereum/revealCatalogChecksums.json)
in the same recoverable write. Each checksum covers the full manifest serialized
with `JSON.stringify` before compaction. Imports, checks and exports expand
every entry, verify each checksum and enforce version order. They also check
that every version recorded in [collection-blocks.json](collection-blocks.json)
still has its original manifest hash. Revisions can skip numbers, and a new
catalog can await its collection-block update.

To reproduce a historical manifest or the complete array of prior manifests,
run these commands from the repository root. The output uses the original
two-space indentation and trailing newline. The full array excludes the
[current manifest](manifest.json).

```sh
mkdir -p .cache
npm run --silent ethereum:assets -- export-history --catalog-version 111k-v32 > .cache/111k-v32.json
gzip -dc releases/111k-catalog-v32/manifest.json.gz | cmp .cache/111k-v32.json -
npm run --silent ethereum:assets -- export-history > .cache/111k-history.json
```

If history or its checksums are missing or inconsistent, restore both files
from the same reviewed revision and run `npm run check:ethereum-assets`.
The importer can rebuild [`revealCatalogCurrent.json`](../../../../shared/ethereum/revealCatalogCurrent.json)
from the current manifest with `npm run ethereum:assets -- import`. It leaves
historical entries and their recorded hashes unchanged at the same revision.

The Worker bundles the compact files for registration and historical reads.
For live expansions, the [mixed release runner](../../../docs/111k_reveal_ops.md#mixed-allocation)
stages a package containing the compact target, exact collection block ranges,
artist mapping and allocation definition in the deployment's reveal ledger.
The ledger checks the package digest again when loading a generation after
restart. The registry records the active package digest and catalog revision.
A subsequent Worker build can include the same catalog without changing the
package selected by the ledger.

### Release archives

Under `releases/111k-catalog-v*/`, generated sources use `source.json.gz` from
v9 and generated manifests use `manifest.json.gz` from v10. Earlier sources
are the original inputs and stay in plain JSON. The installed files here and
private operation bundles also stay in plain JSON.

The runner archives and checks a completed release. New catalog directories
store the SHA-256 of the exact shared `original-input.json` in
`original-input.sha256`. This checksum stays at the catalog root when a
deployment's batch is retired or mainnet supplies a different complete input.
Earlier catalogs use the checksum in their normalization record, definition
or primary preflight. If a mainnet archive stopped before writing its
primary preflight under the earlier format, resume its verified journal.
The runner restores the checksum only after the original input, collection
blocks, decompressed source and manifest match the verified package.

For manual recovery, restore the reviewed source, manifest, original input
and its recorded checksum together. Run the following commands with the
release version.

```sh
npm run ethereum:assets -- archive --catalog-version "$catalog_version"
npm run check:catalog-archives
```

The archive command checks the normalized source against the catalog's
SHA-256 and the manifest against the exact formatted catalog. It verifies the
decompressed bytes before removing the generated JSON copies. The command
locks the selected version and stages compressed files under `releases/.cache/`.
After an interruption, rerun the same archive command to remove abandoned
temporary files and finish the conversion. Keep original exports, complete inputs
and verification evidence unchanged. The read-only check runs during
`npm run check`. It checks generated archives from v9 onward, mixed batches
from v5 onward, and the original v6 and v7 cutoff bundles. For v5 through v9,
each mixed batch contains its own compressed source and manifest. The original
historical files stay in place.

Every packaged release requires matching preflight and verification records,
including the release, deployment, package, registry and scheduler identities.
When the batch ID or definition checksum matches an installed release, both
must agree with that release. The check also compares the archived allocation
counts with the quotas in the installed definition and recomputes its
collection-block checksum from the archived ranges and target binding.
Separate batches may use the same target catalog.

For mainnet v11–22, the checker matches the registry version and manifest
checksum to the installed target. It checks that the registry is active,
the operation pointer is clear, publication totals account for holder
claims, a scheduled run succeeded after the observation deadline and all
cleanup counters are zero. Mainnet v15–22 also require `supplied-input.json`
and its `suppliedInputSha256` checksum in `preflight.json`.

The checker derives the expected artwork and media file counts from the
predecessor and target catalogs, including posters and painting alternates.
Packaged releases require both promotion and application media receipts or
a verified recovery recheck in `preflight.json`. The checker validates every
supplied receipt. Earlier mainnet releases keep the application receipt in
`verification.json` and use their original field names.

The check confirms publication, a successful scheduled run after the observation
deadline, the ready list, final verification pass and cleanup. An unpaused run
must include at least one Commerce job alongside the independent reveal job.
Holder claims can lower the batch's ready count between the public check and
final verification.

A shared catalog can exist before the mainnet release. The archive check
reconstructs the target version's `collection-blocks.json` from the installed
catalog and compares the exact bytes at every pinned root, including roots
with mainnet receipts. The runner compares that file with the reviewed package
before promotion and each activation request. Preserve its formatting because
the mainnet release reuses the file in place. Once a pinned
catalog has a release page, supplied exports or either receipt at its root,
the check requires both receipts and verifies the full set of supplied exports.

For new mixed releases, `preflight.json` records `catalogChanges` alongside
the original and supplied input hashes. Review this summary for counts by
family, block, file format and mainnet artist. The archive check verifies the
preflight checksum and input bytes, then recomputes the additions from the
two catalogs and archived collection blocks. When the current artist mapping
matches the archived checksum it also recomputes the credits. After a mapping
change the recorded names stay bound to the original preflight checksum and
the check verifies the aggregate credit counts.

Git hides the large archived input diffs by default. Use
`git diff --text HEAD^ HEAD -- releases/111k-catalog-v23/original-input.json`
with the release commits and path under review. The original exports stay
byte-for-byte intact.

## Collection blocks in reveal responses

[collection-blocks.source.json](collection-blocks.source.json) preserves the ordinary
artwork dimensions and block labels separately from the frozen catalog source.
[collection-blocks.json](collection-blocks.json) contains only the generated ranges,
normalized source checksum, and verified catalog bindings. The API Worker imports this compact
artifact; the full source and generator are not bundled into the Worker or browser.

Generate it for the current catalog after importing or promoting artwork additions:

```sh
npm run ethereum:assets -- collection-blocks --source /path/to/111k.json
npm run check:ethereum-assets
```

The input must exactly cover the current catalog paths and dimensions, with a
collection block on every entry. The generator verifies compatible ancestor media,
binds exact catalog versions and hashes, and retains earlier bindings and labels.
The source checksum records the normalized ordinary source bytes. When dimensions
and labels arrive separately, this step updates the HTML reference page to match
the block for HTML asset 1. The catalog, its source, descriptor, allocation, and
publication state remain unchanged.

Both reveal endpoints add `collectionBlock` using the effective artwork category
and asset ID. Unhatched eggs and unsupported catalog identities return `null`.
Existing frozen reveals receive the field on their next API response without
rewriting assignments. Metadata and background attribute enrichment are unchanged.

`npm run check:ethereum-assets` verifies both the media catalog and collection-block
artifact. It fails if a newly promoted catalog lacks a matching binding or complete
coverage. Check mode uses the saved source and does not require the original file:

```sh
npm run ethereum:assets -- collection-blocks --check
```

Generation shares the asset-import lock and keeps a recovery journal under
`.cache/111k-collection-blocks/`. If interrupted, rerun the same command without
`--check` to restore the previous source, block artifact, and any changed HTML
reference template before retrying. Check mode reports pending recovery without
changing files.

## Manifest and metadata references

Storage format version 2 is distinct from the `111k-v33` catalog revision.
`source.sha256` hashes the exact source bytes. `importSettings` records the
available egg inventory and square egg ratio. The compact shared descriptor
pins the catalog version and SHA-256 of `JSON.stringify(manifest)`; browser
code imports that descriptor without importing the full dimensions catalog.

Each category records its count and primary `pathTemplate`. Receipts use a
fixed `placeholder.png` path shared by every receipt ID. Media with a separate
poster also records an `imagePathTemplate`. HTML requires the canonical global
`https://cdn.lil.org/nft/111k/` root. The resolver uses the collection block to
select `html/clean/{id}.html` for *Drifella V: Alien Triptych Frame Card*.
Other HTML blocks use the manifest's `html/{id}.html` template.
Other categories may override `baseUrl`.
Ratios use either `aspectRatio: [width, height]` or
a reduced, sorted `aspectRatioPalette` with `aspectRatioIndexById`. For a category
with `assetIds`, use the asset's zero-based position in that list as the index.
Otherwise use `id - 1`. The `gifAssetIds` list holds actual animation IDs.
Painting alternatives store their ratios under `variants.alt`.
Complete alternative coverage retains the
original representation. Partial coverage adds a sorted, unique `assetIds` list;
its ratio indexes correspond to positions in that list. IDs must reference primary
paintings. With no alternatives, `variants` is omitted. Existing v2 manifests and
their hashes remain unchanged.

The importer generates `{category}.template.json` for each category in the
manifest using the same media resolver as the reveal service.
`{{tokenId}}` is the onchain ID and `{{assetId}}` is the
assigned category-local media ID. The references show asset 1's ratio; runtime
metadata uses the actual assigned asset's ratio. They are examples, not baseline
metadata or preassigned token identities. All 111,111 artwork baseline objects
still use the unrevealed artwork template until confirmed reveal.

Revealed eggs use `Egg #{{assetId}}` as their name, matching the assigned egg
image ID, and `a unrevealed gan egg. what will hatch from it?` as their description.
These values apply when egg metadata is first frozen; existing frozen metadata
is preserved. Other artwork categories retain the baseline name and description.

## Deployment verification

Before publishing a new release, verify public GET/HEAD responses, media content
types, and anonymous cross-origin access for first and last allocated assets in
each category, including PNG posters and GLB, MP4, GIF and HTML companions. Check egg inventory
boundaries as well. The v4 preparation checked representative public media paths
and confirmed that eggs 1 and 76,700 are 1024 × 1024 PNGs. The v5 media update
uses a 1448 × 1086 crate WEBP, 1536 × 1024 warehouse WEBP, and 932 × 1006
placeholder PNG, preserving all existing artwork counts and source dimensions.
The v6 catalog added paintings 30,991–40,348 and reduced the egg allocation by
9,358. The v7 catalog added paintings 40,349–47,128 and reduced the egg allocation
by another 6,780. The v8 catalog added paintings 47,129–52,329 at 466:503 and
reduced the egg allocation by another 5,201. The v9 catalog added paintings
52,330–68,980 with per-asset ratios and replaced egg IDs 38,653–55,303, reducing
the egg allocation by another 16,651. The v10 catalog adds paintings 68,981–75,442.
The mainnet batch reserves 300 of them and all 124 GAN videos from the owner
supplement for holder hatching, and exchanges 6,162 free egg slots for the
other paintings. The [v11 mainnet release](../../../../releases/111k-catalog-v11/README.md)
adds 14 paintings for signed holder claims. The [v12 mainnet release](../../../../releases/111k-catalog-v12/README.md) adds 333 paintings from
Parker Ito’s *EFAN: An E-Girl Wakes Up Transformed into a Fan* at a 5:6 ratio.
The [v13 mainnet release](../../../../releases/111k-catalog-v13/README.md) adds 1,230 paintings from *driflady bodies*. Individual paintings credit evil biscuit (613), gremlins2movie (488) or meinong (129). It made 600 eggs ready for holder claims and placed 630 paintings in the future reveal pool.
The [v14 mainnet release](../../../../releases/111k-catalog-v14/README.md) adds
456 paintings credited to `parker ito` at 1055 × 1408 pixels each. Its allocation
policy reserves 228 paintings for signed holder claims and replaces 228 free,
unreserved egg slots with the remaining paintings for future reveals.
The [v15 mainnet release](../../../../releases/111k-catalog-v15/README.md)
adds 109 paintings and two square GIFs from *imago*, credited to `「Patrician」`.
The policy reserves all 111 works for signed holder claims.
The [v16 mainnet release](../../../../releases/111k-catalog-v16/README.md)
adds 350 paintings from *derivs* by `meinong`. All 350 are reserved for signed holder claims.
The [v17 mainnet release](../../../../releases/111k-catalog-v17/README.md)
adds 888 paintings by `duguccipourmonchat` across six collection blocks.
It made 433 eggs ready for signed holder claims and placed 455 paintings in the future crate pool.
The [v18 mainnet release](../../../../releases/111k-catalog-v18/README.md)
adds 81 paintings from Petra Cortright’s *Toy Wife Machine*. All 81 went to eggs
for signed holder claims.
The [v19 mainnet release](../../../../releases/111k-catalog-v19/README.md)
adds 1,195 *Drifella VII* GIFs and 151 *Pokefella - Bulbafella Returns* paintings
by evil biscuit. One draw across both blocks assigns 673 works to ready eggs
and 673 to future crates.
The [v20 mainnet release](../../../../releases/111k-catalog-v20/README.md)
adds 2,444 paintings by gremlins2movie. Of the 222 paintings in *clayfellas quest 63 ⅓*,
178 went to ready eggs and 44 to future crates. Of the 2,222 paintings in
*a lady and a fella buy a glue factory*, 222 went to ready eggs and 2,000 to future crates.
The [v21 mainnet release](../../../../releases/111k-catalog-v21/README.md)
adds 1,111 paintings from *Cows* by Jim Spindle. It made 1,000 eggs ready for
signed holder claims and placed 111 paintings in the future crate pool.
The [v22 mainnet release](../../../../releases/111k-catalog-v22/README.md)
adds 5,555 paintings by parker ito. It reserves 1,111 works from *Cigarettes Look Like 1s*
and 111 from *PreFellas* for holder claims. The other 1,111 and 3,222 paintings,
respectively, enter future crate reveals.
The [v23 mainnet release](../../../../releases/111k-catalog-v23/README.md)
adds 2,003 paintings from *Chair NFT 2: At Eternity’s Gate* by parker ito.
It made 1,001 eggs ready for signed holder claims and placed 1,002 paintings
in the future crate pool. Media checks covered all 2,003 PNGs, 8,012 WebP
previews and 2,003 metadata files.

The [v24 mainnet release](../../../../releases/111k-catalog-v24/README.md)
added 3,159 paintings. It made 1,703 eggs ready for signed holder claims
and placed 1,456 paintings in the future crate pool.

| Collection block | Artist credits | Ready eggs at activation | Paintings for future reveals |
| --- | --- | ---: | ---: |
| Fashion Terrorist 2 | parker ito | 66 | 0 |
| Horses?6: Can a Horse Be a Fortune Cookie? | parker ito | 666 | 0 |
| hyperstacks | Original credits for each new painting | 260 | 390 |
| i am not a painter, but i'd like to make an Image | meinong | 711 | 1,066 |

The [v25 mainnet release](../../../../releases/111k-catalog-v25/README.md)
made 236 eggs ready for signed holder claims and added 166 paintings to
the future crate pool. All 69 animations use MP4 originals.

| Collection block | Artist | Ready eggs | Future crates |
| --- | --- | ---: | ---: |
| drippy drifguins 1 & 2 | good cookie | 167 | 166 |
| fella signal | evil biscuit | 69 | 0 |

The [v26 mainnet release](../../../../releases/111k-catalog-v26/README.md)
introduced the first HTML block, *Drifella V: Alien Triptych Frame Card*
by evil biscuit. It made 333 eggs ready for signed holder claims and
added 222 works to the future crate pool. Each interactive page and
its 2000×2800 PNG poster share one slot.

The [v27 mainnet release](../../../../releases/111k-catalog-v27/README.md)
added 666 interactive HTML works. It made 350 eggs ready for signed holder
claims and added 316 works to the future crate pool.

| Collection block | Artist | Ready eggs | Future crates |
| --- | --- | ---: | ---: |
| DrifTraits | rax | 200 | 133 |
| Drifella XI | evil biscuit | 150 | 183 |

Drifella XI contains flashing lightning.

The [v28 mainnet release](../../../../releases/111k-catalog-v28/README.md)
added 2,111 paintings from *Micro-horses? and Friends: Gallop to the End Of The Earth.*
by gremlins2movie. It made 300 eggs ready for signed holder claims and added
1,811 paintings to the future crate pool.

The [v29 mainnet release](../../../../releases/111k-catalog-v29/README.md)
added 2,010 paintings. It made 744 eggs ready for signed holder claims
and added 1,266 paintings to the future crate pool.

| Collection block | Artist | Ready eggs | Future crates |
| --- | --- | ---: | ---: |
| Drifess Story | meinong | 400 | 933 |
| Elite Conspiracy 2 | evil biscuit | 333 | 333 |
| super metal lands | meinong, supermetalxbosch | 11 | 0 |

The [v30 mainnet release](../../../../releases/111k-catalog-v30/README.md)
added 12 paintings from *untitled test from mifella studios* by mifella.
All 12 went to newly ready eggs for signed holder claims. None went to
future crate reveals.

The [v31 mainnet release](../../../../releases/111k-catalog-v31/README.md)
added 1,715 paintings from *Degraded Milady* by gremlins2movie.
The ledger reserved 400 paintings for newly ready eggs and added the
remaining 1,315 to the future crate pool.

The [v32 mainnet release](../../../../releases/111k-catalog-v32/README.md)
added 4,239 paintings. The ledger reserved all 365 *All Spring…* paintings
by parker ito and 210 of the 3,874 new *driflady* paintings for signed holder
claims. The remaining 3,664 *driflady* paintings entered the future crate pool.
The new *driflady* works credit evil biscuit, meinong, gremlins2movie,
tojiba brand manager, turtle and dido pynell. Earlier credits stayed unchanged.

The [v33 mainnet release](../../../../releases/111k-catalog-v33/README.md)
made 509 eggs ready to hatch. The ledger reserved all 509 *comic nft*
paintings by creamy biscuit for signed holder claims.

Existing deployments retain access to catalogs v5 through v32 until their own catalog updates activate.

Generate and validate the complete 344,984-object baseline revision, then follow
the reveal runbook for fresh-prefix publication, verification, contract
deployment, registration, provisioning, and activation. Historical release
records remain evidence for their original deployments; they are not destinations
for a new import.
