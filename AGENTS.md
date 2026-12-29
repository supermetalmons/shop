Avoid code comments except for TODOs or essential context.

## API rollout validation

Use `npm run deploy:api` for routine API releases. It runs bounded Commerce
schema, control-state, and inventory-readiness checks without paging business
records. Do not run the full Commerce audit merely because code is being deployed.

When deploying both Workers together, use `npm run deploy:both` to run shared
checks once and publish the API first. The same Commerce audit rules apply
to `npm run deploy:both:full` as to `npm run deploy:api:full`.

Use `npm run deploy:api:full`, or explicitly run `npm run check:commerce-d1`,
when changes affect persisted Commerce schemas or row semantics, after data
migrations, backfills, restores, repairs, or inventory initialization/manifest
changes, or when investigating suspected data corruption. Unrelated UI,
documentation, and reveal-allocation tuning do not require it. Avoid repeating
a successful full audit within the same unchanged maintenance flow.

## DMX mainnet withdrawals

For a requested DMX mint withdrawal, use the saved recipient in
`scripts/dmx-sale/mainnet-withdraw.mjs` unless the user specifies another
address. Follow `scripts/dmx-sale/V3.md#withdraw-mint-proceeds`. A balance
check alone never authorizes a withdrawal.

## 111k egg hatching

When the user asks to hatch eggs or release 111k collection blocks, follow
`scripts/docs/111k_reveal_ops.md#mixed-allocation` end to end. Accept a combined
`111k.json` or one or more family exports such as `paintings.json`, `3d.json`,
`animated.json` and `videos.json`. Pass each supplied file as a separate
`--source` to mixed allocation. Preserve the originals. The tool carries
forward other families and recorded GIF and MP4 animation rows. Check new
animation formats against published originals and use the CDN's verified
GIF receipts when the export contains only posters.

Use `npm run ethereum:mixed-allocation -- run` for preparation, rehearsal and
review. Unless the user requests preparation only, continue with the reviewed
package through promotion, checks, staging, live apply and verified archival.
After package support is live, catalog-only releases use the existing Worker.
Deploy application changes when the release requires new code or media support.
Default to the current active Sepolia 111k storefront and discover its identity
and revision.
Resume existing matching bundles with their original journal revision. Finish
publication, scheduler observation, and temporary-generation cleanup before
reporting completion. This is an in-place catalog expansion, not a testnet
replacement. Mainnet application and sending marketplace-refresh transactions
require explicit instructions; keep refresh calldata unsigned by default.

### Keep hatch assignments private

Keep selected token IDs, reserved artwork IDs, draw order and token-to-reward
pairs in the allocation ledger. Publish complete catalog inputs, media checks,
counts and aggregate verification results. Only a signed holder claim can hatch
a revealed egg. Swap future artworks exclusively into free, unreserved egg slots.
Keep private operator bundles and raw evidence in
`.operations/` and scratch data in `.cache/`.

Review release evidence before publishing, including decompressed records.
The ready list and artwork names after a holder claims are public. Keep
individual tokens and unpublished reward assignments out of release evidence.

## 111k testnet replacements

Every replacement of the 111k testnet includes purging the superseded deployment
in the same task. Start that cleanup immediately after the replacement is active
and verified, with the required writer fences and drain periods. Remove the old
backend data and obsolete repo/local artifacts and verify their absence before
reporting the replacement complete. Never defer cleanup to a later deployment.

Follow `scripts/docs/111k_reveal_ops.md#superseded-testnet-retirement`. The release
runner's `open` command automatically verifies the replacement and finalizes
cleanup, including same-catalog replacements. Retry interrupted cleanup with
`finalize` against the same frozen release directory; `verify` stays read-only.
Deploy the retirement migration and Worker support before cutover. Pausing alone
is not retirement; use the irreversible per-deployment marker and writer drain.
Never falsify catalog identity or bump the catalog solely to permit deletion.

Keep the replacement's required assets and signed release evidence, immutable
ownership tombstones, Git history, and a minimal cleanup record. Remove obsolete
release trees, generated caches, and old backups; do not retain a legacy archive
unless explicitly requested. Preserve mainnet, pre111k, shared media, profiles,
and unrelated drops. Verify the replacement stays healthy and retired data does
not reappear after a scheduler interval before completing the task.

## Canvas artwork rendering

When asked to render paintings or artworks on canvases, use the approved A Light
workflow in `scripts/painting-canvas/README.md`. Run `npm run render:canvases --`
with the requested painting IDs or local images. This is the sole approved look:
35% photographic weave, the saved folded geometry, and the fixed Blender setup.
Keep all rendering headless. Do not recreate variants or change the preset unless
the user explicitly requests a new appearance. Use `--verify` to check reproduction.

## Commercial invoices

Only create an invoice when explicitly asked. Follow `scripts/invoice/README.md`
and use `npm run render:invoice -- --input .operations/invoices/request.json`.
Use the saved layout and supply all invoice details at render time. Keep both
addresses, customer and order data, and generated PDFs in Git-ignored
`.operations/`. Never commit them or attach invoice generation to fulfillment.

## 111k receipts

Use `scripts/111k-receipts/README.md` and `npm run render:receipts --` for receipt
images. Preserve the approved template, 2000×2000 PNG output, and the saved
artwork placement. Composite the published painting `/alt` image with its
original proportions and transparent edges. Resolve artwork asset IDs from
public metadata; receipt image filenames use the original NFT token ID.
Use `--verify` to check reproduction. Change the appearance only when requested.

For receipt-only Ethereum mainnet redemptions, follow
`scripts/ethereum-receipts/README.md` and `npm run ethereum:receipts --` end to end.
Freeze the exact holder, original token IDs, rendering manifest, uploaded image
hashes, and gas budget before signing. The operator flow uses zero delivery fee,
mints receipts to the holder, and creates no shipping order. Mainnet broadcasts,
metadata publication, and any subsequent transfers require the user's explicit
instructions for that operation. Rendering alone does not authorize them.

Resume the existing operation journal after interruption. Finish canonical
redemption verification, conditional metadata publication, and the scheduler
observation before reporting completion. Keep signing keys in their existing
external keystores and only credential references in private signer profiles.
Compact an operation only after successful completion and transaction finality;
retain full recovery journals for unfinished operations.

## 111k framed media

Use the approved white acrylic presets, `08-soft-clear` and `15-high-key`,
for 111k framed videos, animations and knife models. Render headlessly with
`npm run render:video-frames` or `npm run render:knives`. Both commands use
the saved plates in `scripts/video-frames/acrylic/presets/`. Preserve the
front-facing camera, shadowless white surround and 16:9 opening. Aspect-fit
moving images and keep the full widescreen knife orbit in view.

Use `--verify` to check the approved assets and `--variant` to choose a single
preset. Generate comparison samples only when requested. See
`scripts/video-frames/README.md` for commands and output naming.

When standalone frameless knife videos are requested, use
`npm run render:knives -- --frameless` with the requested IDs or local models.
This approved option renders at 4K with 4× MSAA, downsamples to 1080p with
Lanczos, and encodes H.264 at CRF 12 with the slow preset. Preserve its 16:9
graphite background, lighting, complete-object framing and five-second 60 fps
idle motion. Framed rendering remains the default.
