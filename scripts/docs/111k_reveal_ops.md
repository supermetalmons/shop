# 111K reveal operations

This runbook covers Mons deployment and maintenance. Share the [mainnet VVV integration guide](111k_mainnet_vvv.md) and [reveal API](111k_reveal.md) with partners.

## Operator setup

The `111k-v32` catalog for new deployments contains 1,399 eggs, 103,746 paintings,
58 videos, 3,000 3D models, 1,687 animations, and 1,221 HTML artworks.
After counting all non-egg artworks, the importer draws from 76,700 available
eggs to fill the 111,111 slots. The runtime supports bundled catalogs and packages activated in the
reveal ledger. Unknown-catalog API requests return `409`, watchdog scans skip them, and
their alarms stop. Superseded testnet registrations
retain ownership records that prevent prefix reuse; their reveal ledgers and CDN
metadata can be deleted through the retirement procedure below. Registration and
initialization require the current default catalog. Never rewrite an existing
catalog identity; use the catalog expansion operation below for live pool changes.

Resolve [media paths](111k_mainnet_vvv.md#artwork-media) and display ratios
from the catalog. Animation IDs can have gaps. Painting alternates share the
primary artwork's slot. The
[catalog guide](../ethereum-metadata/reveal-assets/111k_devnet/README.md) documents
the repeatable importer and source snapshot. Run `npm run check:ethereum-assets`
before preparing a deployment. A fresh registration reserves the version,
manifest checksum and collection-block checksum in the same transaction
that claims the metadata prefix. The Worker checks these values against
its bundled catalog before seeding inventory. If a registration was already
in progress when these checks rolled out, the Worker reserves or verifies
the original catalog before continuing.

For each updated complete source JSON, import with a higher catalog version,
review the generated counts and references, and verify representative public
GET/HEAD responses, content types, and CORS for category boundaries and media
companions. Confirm the egg allocation fits the available inventory. Freeze
the resulting catalog before registration. For an existing deployment, use mixed allocation. A revealed egg hatches only on its owner’s signed claim.

Each registered chain/contract has an independent 111111-asset pool and permanently owns one metadata prefix. The first mainnet deployment already owns the clean `111k/` root under internal ID `mainnet-v1`; follow the [mainnet operations and recovery guide](111k_mainnet.md) for that registered collection. Other new prefixes are `111k-sepolia/<deploymentId>/` and `111k/<deploymentId>/`; retired identities continue to reserve their prefixes after testnet data is purged. Deployment IDs are globally unique across networks. A dedicated URI suffix must equal its deployment ID; the mainnet root retains its ID only in the registry and release manifest. Choose a new ID for each replacement and keep its identity in one manifest throughout registration, status checks, and activation. The [testnet guide](111k_testnet.md) records the current deployment. Never reuse a registered prefix for a replacement contract. Apply OPS migrations before publication or reveal operations.

The relic collection contains 344984 metadata objects, including relic tokens 117172–117189 and terminal relic receipts 3000001–3000018. Every relic receipt uses `https://cdn.lil.org/nft/111k/placeholder.png`. Publish the complete collection to each replacement prefix before deployment and registration; a selected-object preview cannot qualify. New relic publications use `https://cdn.lil.org/nft/111k/relics/1.png` through `18.png`. See [relic metadata verification](111k_metadata.md#relic-metadata-verification) for the completed image and name updates. Owner allocation reserves relic crate supply before sales; claiming does not change the reserved supply. Opening a relic creates 111 ordinary crates, so the artwork reveal pool and receipt assignments retain their existing sizes and behavior.

For a fresh prefix, publish and verify the complete generated, validated placeholder collection. Set the deployment ID once and derive its prefix. Do not rerun an upload after that prefix is registered:

```sh
sepolia_deployment_id='<new-sepolia-deployment-id>'
sepolia_prefix="111k-sepolia/${sepolia_deployment_id}/"
metadata_dir='<generated-directory>'
npm run ethereum:metadata -- upload --network sepolia --prefix "$sepolia_prefix" --directory "$metadata_dir"
npm run ethereum:metadata -- verify --network sepolia --prefix "$sepolia_prefix" --directory "$metadata_dir"
```

The first mainnet [clean-root bootstrap is complete](111k_mainnet.md#completed-root-bootstrap). Additional mainnet collections require another globally unique ID and `111k/<deploymentId>/` with `--network mainnet`. Each network needs its own deployment manifest.

Initialization creates missing objects with conditional writes and rejects differing contents. Resume with the same revision directory and exact prefix. Require each verification report to have `complete: true` and `objectCount: 344984`; selected-object verification never qualifies a prefix for registration. After any upload or restore that attempted writes, wait 65 seconds before another mutation or registration for that prefix, including after a failed command.

Deploy the contract with the exact deployment-specific `ETHEREUM_111K_METADATA_BASE_URI`, then record its address and deployment block from the receipt. Registration checks the chain, creation block, deployed code, and exact onchain `baseURI()` before permanent ownership is recorded. Provisioning repeats those checks before marking the deployment ready.

Fresh contracts deploy with `saleActive()` false. Keep the sale closed through publication, registration, provisioning, and application verification. The owner explicitly calls `setSaleActive(true)` at the approved opening step; reveal activation and storefront configuration do not change this onchain switch. Use the replacement manifest's deployment ID and metadata URI throughout the cutover.

Reveal registrations are independent of the API's global `ETHEREUM_111K_*` storefront configuration. Keep those variables on the current Sepolia or local collection when registering an additional deployment, including mainnet. Change the global contract, chain, metadata URL, and deployment block together only when replacing the supported storefront collection. Mainnet reveal registration does not enable a mainnet storefront configuration.

The shared URI builder derives each metadata address from the validated chain-specific base URI and decimal token ID. Storefront metadata reads and reveal publication do not call `tokenURI`, `previewTokenURI`, or `previewTokenURIs` to reconstruct that address. Inventory ownership, mint existence, receipt confirmation, and canonical block snapshots still require their existing chain checks. Metadata-only reads remain available during an RPC outage when the CDN is available; they do not establish that a token was minted.

The contract owner can change `baseURI()`, but the registered reveal prefix is immutable. Keep the onchain base URI, storefront configuration, and reveal registration aligned; do not change a registered contract's base URI independently. Registration and provisioning verify the initial match. A replacement deployment requires a new contract and a fresh prefix registered together. For Sepolia replacements, preserve the old ledger only through verified cutover, then immediately perform the required testnet retirement phase below in the same deployment task. Mainnet retention is unchanged.

## Mixed allocation

Use `npm run ethereum:mixed-allocation` for new 111k releases. A signed claim by the current owner is the only way a revealed egg becomes artwork. Marking it ready publishes its ready status. Future artworks each consume one free, unreserved egg slot. Sales, reveals, owner claims and the 111,111-slot supply continue throughout activation.

### Define and rehearse a release

Preserve the supplied files unchanged under `.operations/`. Pass a combined
`111k.json` or repeat `--source` once per supplied family. Include the full
history of each supplied family. The tool identifies families by media path and
rejects duplicates. A dimensions-only row may gain a collection block. Preserve
existing dimensions and recorded labels.

| Export | Required rows | Companion rules |
| --- | --- | --- |
| `paintings.json` | `paintings/{id}.png` | Keep the `.png` path for *All Spring…* JPEG originals. Include all existing `paintings/alt/{id}.webp` variants. |
| `videos.json` | `videos/{id}.webp` and `videos/{id}.mp4` | Use identical pixel dimensions and collection block labels for both files. |
| `3d.json` | `3d/{id}.png` | Publish the corresponding `3d/{id}.glb`. |
| `animated.json` | `animated/{id}.png` | Use the root GIF or MP4. The mid MP4 is a separate preview. |
| `html.json` | `html/{id}.png` | Publish `html/clean/{id}.html` for Drifella V and `html/{id}.html` for other blocks. An optional source row at `html/{id}.html` must match the poster dimensions and block exactly. |
| `relics.json` | `relics/{id}.png` | Preserve the existing relic dimensions. Relics are excluded from artwork allocation. |

For each new artwork, record the actual dimensions and exact block name as
`[width, height, collectionBlock]`. A poster and its companion count once.
For *All Spring, This Small Impossibility—To Paint the Sound of a Butterfly's Wings*,
verify the JPEG originals against the CDN receipt. The release checks require
`image/jpeg` for this block and `image/png` for other primary paintings.
Before media checks, publish the media and `{family}/json/v0/{id}.json`
with `collection block` and `attributes`.

For a new catalog, the tool starts with the latest installed catalog's
complete archived `original-input.json`. It preserves omitted families,
including relics and historical owner artwork. For a same-version release
it uses the deployment's predecessor. On a retry, both combined and separate
exports can use the frozen input's original ordering and checksums only
when every row matches, including manually added GIFs.

If the deployment trails the installed catalog, review **all** additions since
its live predecessor, including intervening releases, before promotion.

The tool restores omitted originals under `animated/` and `html/` from the verified input.
On replay it can also restore a page row recorded in the target when its PNG
matches exactly. Required rows must still be present.

For new animations, verify the original format against every poster and block.
For a GIF supplied as a poster alone, pass its reviewed `animated-gif` receipt
from the CDN project's `.cache/111k-receipts/animated/` with `--gif-receipt`
once per batch. Without a receipt, add the verified `animated/{id}.gif` rows
to a private working copy. Posters without a GIF entry use MP4.

1. Discover the active Sepolia storefront from the scoped configuration and registry. Mainnet requires explicit selection. Read `npm run ethereum-reveal-control -- status --deployment-id "$hatch_deployment"`. Check the chain, contract, base URI, deployment block, original registration catalog, effective catalog version and hash, registry revision and any pending operation. Resume matching work with its original journal.
2. Prepare a policy JSON. Set `batchId`, `deploymentId`, `chainId`, `contractAddress`, `metadataBaseUri`, `deploymentBlock`, `originCatalogVersion` (the registry’s immutable `catalogVersion`), `predecessor` (the effective `catalogVersion` and `manifestSha256`), `targetVersion`, and `quotas`. Use a new catalog version for additions. An owner-only release drawing entirely from existing inventory uses the predecessor version and the corresponding complete source, including retained owner artworks.
3. Each quota specifies `collections` (collection-block names) and an `ownerCount`. For example, `{"collections":["DriFPS","Collage Paintings"],"ownerCount":100}` reserves 100 random new works across both collections. Separate quotas give an exact count to each collection. Omitted collections go entirely to future reveals. Empty quotas send all additions to the future pool. Quotas covering all additions produce an owner-only release.
4. Use `ordinaryCount` for eggs whose owners can claim an ordinary artwork. The ledger privately selects unused replacement egg media against the deployment’s original inventory and prior reserves. It keeps an artwork available for every outstanding claim through sellout. These seats are in addition to the preassigned quotas. A release supports up to 2,000 ready eggs in total. All artwork selections and token pairings are drawn privately by the ledger.

Use an ignored `.operations/` bundle. Set the approved block credits in
`shared/ethereum/mainnet111kArtists.json` and any painting overrides before
review. Mainnet packages require full coverage and preserve all prior credits.
Pass a registered custom template with `--template-file FILE` if needed.
For a retained predecessor, `--predecessor-source FILE` selects its exact
normalized source. Run the local review without `--write`. For separate
exports, use an array such as
`inputs=(--source "$paintings" --source "$animated" --gif-receipt "$gif_receipt")`.

```bash
inputs=(--source "$source")
npm run ethereum:mixed-allocation -- run --bundle "$bundle" --policy "$policy" "${inputs[@]}"
```

The first review reads the policy's deployment through the private maintenance
binding. It requires Wrangler access and a Worker with `mixedReleasePredecessor`
support. The read checks the active deployment and catalog revisions, manifest
and collection blocks. It includes artist corrections already applied to the
active catalog. The runner saves the result in `$bundle/predecessor-support.json`
and pins its checksum alongside the input checksums in `$bundle.run/`.

Publication and recovery run in disposable local storage. The rehearsal uses
the saved predecessor credits and checks the proposed credits independently.
If existing credits conflict, reconcile the proposed mapping with the active
one before repeating the rehearsal. If the live catalog or its credits changed
and the saved inputs no longer match, start a fresh review in a new bundle.
Keep the original journal for any release already in progress.

Review `catalogChanges` for additions by family, collection block and media
format, including artist credits on mainnet. Check the complete input, exports,
groups, quotas and media. Save both printed digests. They identify the
definition and `$bundle/catalog-package.json`, including its artist mapping.

Keep the bundle and its sibling `.run` directory together, separate from
your originals. If the initial freeze is interrupted, repeat the original
command without `--write` using the same files in the same order. Once
`$bundle.run/` exists, resume review with `run --bundle "$bundle"`.
If the snapshot was saved just before an interruption and the journal lacks
its checksum, the runner checks it against the active deployment again.
An idle registry revision may advance if the catalog revision, manifest,
blocks and artist credits are unchanged. The original snapshot stays intact.
An existing v2 prepared bundle can start here too. Supply the original
exports and policy when available. For external Sepolia bundles, the runner
saves one private pointer in `.operations/mixed-locations/<deploymentId>/`
before preparation so retirement can find even an interrupted run. To
register an earlier external bundle, repeat the local review from the
checkout that will handle retirement.

### Apply and verify

Before the first packaged release, apply Ops migration
`0041_reveal_catalog_packages.sql` and follow the routine API rollout
procedure. The migration reserves the recorded manifests and collection
blocks for in-use v5–v22 catalogs and keeps earlier known manifest hashes.
Resolve any conflicting history before retrying. Provisioning requires both
origin checksums. Allow time for Durable Object code propagation.

Subsequent catalog updates with supported media use the running application.
Roll out support for new media, code or package formats first. Confirm the
[shop and VVV viewers](111k_mainnet_vvv.md#artwork-media) can display each
format. Check GET and HEAD responses, media types and CORS. For embedded pages,
verify that the CDN bucket and edge rule expose `Content-Security-Policy` and
`X-Frame-Options` to browser requests. Test interactive works with their
dependencies in the actual viewer. The runner never deploys a Worker or
sends a marketplace transaction.

Confirm the target deployment, active sales and reveals, eligible egg capacity
and published media companions. For the current Sepolia storefront leave
`target` empty. For another deployment, set
`target=(--deployment-id "$hatch_deployment")` and use that same selection on
every write. Mainnet requires explicit authorization and its deployment ID.
Use the reviewed digests and the original registry revision.

```bash
target=()
npm run ethereum:mixed-allocation -- run --bundle "$bundle" "${target[@]}" \
  --definition-sha256 "$reviewed_digest" --package-sha256 "$package_digest" \
  --expected-revision "$revision" --write
```

Before local promotion the runner reads the active predecessor again and checks
the frozen package against its history. This catches corrections made after
review, even if the catalog version stayed the same. The runner then promotes
the source locally, checks generated assets and stages
the package through the private maintenance service. Staging verifies the
deployment, predecessor, media and package without changing the active
catalog. It reserves the version across deployments, as do bundled v2
allocations. Every reuse must match the manifest
and collection-block checksums. Batch IDs, quotas and credits can differ.
Reservations survive cancellation and retirement. On conflict, restore the
canonical history and review new additions under a new version.

New packages require the current owner supplement. If later code adds owner
batches, resume with the original supplement and credits. Before applying,
the runner checks the storefront and live media. Activation records the
package hash and catalog revision. Each deployment retains its packages
in SQLite. Check package support before rolling back a Worker.

Publication clears the update pointer so the scheduler can verify the active
package. Until Ops accepts the verification checksum, new catalog claims
and retirement stay blocked. Sales, reveals and holder
claims continue. Check `pendingVerifications` in
`npm run ethereum-reveal-control -- status --deployment-id "$hatch_deployment"`
if the lower-level operation shows `complete` but verification is unfinished.

### Resume a release

Use the same bundle and deployment selection. The runner keeps the original
approval and revision. If you move the checkout, keep `.operations/` with it.
The runner resolves local journals relative to the checkout and keeps external
paths absolute. After publication a pause and reactivation can advance the
registry revision. It must stay stable during verification.

To inspect a reviewed package during an interrupted promotion, run
`run --bundle "$bundle"` without `--write`. The preview reads the frozen
package offline. Resuming with `--write` restores interrupted catalog files
before loading the installed registry.

```bash
npm run ethereum:mixed-allocation -- run --bundle "$bundle" "${target[@]}" --write
npm run ethereum:mixed-allocation -- status --batch-id "$batch" "${target[@]}"
```

- Restore damaged exports or prepared files from the reviewed operation.
  The runner checks them on resume, before each activation and before
  archival. If local promotion was lost, restore the matching checkout
  or run the printed `promote` command with both digests and the saved
  template, then `npm run check:ethereum-assets`.
- Keep `.verified.json` and `.acknowledged.json` beside the application
  journal. The first records the verified observation and schedule privately.
  Resume resends its checksum to Ops if needed. Once acknowledged, interrupted
  archival and indexing resume locally from the frozen files, even after
  another catalog activates. Conflicting installed manifests or block
  bindings stop replay. Restore the reviewed checkout before running
  repository-wide archive checks.
- A conflict with the shared catalog input blocks activation. From v10 onward,
  existing catalog directories must contain `original-input.json`, even if
  they predate the separate checksum file. Restore missing files from the
  reviewed archive. If the batch already activated, resume it to finish
  verification. Preserve both inputs and resolve any conflict before
  retrying local archival.
- If the shared collection blocks differ, restore the exact reviewed
  `collection-blocks.json` at the catalog root before promotion or retry.
  Run `npm run check:catalog-archives` to verify the restored archive.
- If the revision changed before staging or the initial claim lost a race,
  confirm the same idle predecessor, unchanged catalog revision, cleared
  pointer and unstarted batch. Repeat the full approval with the current
  revision and a fresh private `--journal FILE`. Keep the previous journal.

Use the lower-level commands for diagnosis with the same batch, deployment,
original journal and package digest. Use `refresh-scan --write` for an
incomplete or exhausted scan and `refresh-activation --write` for a replaced
validation block. Only an unactivated attempt can be cancelled with
`cancel --write`. After activation, resume forward.

For an operation already running under a bundled definition before this
upgrade, continue with the original `apply --batch-id ID --write` and
journal, then verify and archive as before. The individual `inspect`,
`prepare`, `rehearse` and `promote` commands remain available. Standalone
`rehearse` uses the saved predecessor when present. Older bundles without a
snapshot use installed credits for local replay. Use `run` for new reviews.

### Retained release history

The runner waits for publication, two verification passes separated by the
observation interval, a cleared registry pointer and removal of temporary
allocation data. It requires a scheduled watchdog success after that interval
for the exact deployment, revisions, catalog and package, with a positive
completed count. An explicit Commerce pause permits only independent jobs.

During each pass the ledger records which metadata revisions it has verified.
Holder claims and enrichment invalidate only the changed records. The verifier
continues with other published eggs while updates are pending, then checks the
new revisions. A pass finishes only when every current record is published and
verified. The ledger keeps the second pass's private checkpoints until the
registry confirms the update. If a holder claims during cleanup or the
registry update, the verifier rechecks the changed record before clearing
the checkpoints. This recheck does not count as another pass.
The post-scheduler pass still checks the entire batch. An older partial pass without
per-egg checkpoints needs one complete scan when it first resumes.

The runner checks public configuration and statistics and sends a checksum
of the numerically sorted public ready list to the ledger. The ledger
compares all ready IDs and checks the batch count. A concurrent holder
claim can change membership, so the runner tries up to three snapshots.
Persistent mismatches block completion. After a final check of stored
metadata and sampled public responses, the report records aggregate
results and the deployment watchdog. The ready count can fall between checks.

The [archive](../ethereum-metadata/reveal-assets/111k_devnet/README.md#release-archives)
includes the original input, supplied exports, media checks, verified compressed
source and manifest. New archives use the target catalog's collection blocks
from the reviewed package. The private bundle retains the full history.
The first mainnet expansion for a catalog owns its release page and index
entry. A second deployment using that version, Sepolia releases and
same-version batches use their own `batch-<id>/` directories. The first
release's evidence stays intact.
The runner checks historical owner GIF and MP4 rows against the reviewed
supplement. When both exports include the same original, its dimensions must
match and either export may omit the block label. The archive retains both
complete inputs and links the mainnet release to its own copy.
New archives record the shared input checksum separately in
`original-input.sha256`. Keep it with the catalog when retiring a Sepolia
batch. The runner verifies those bytes before carrying families forward.
For v5 through v9 the runner checks the historical source in place and
writes the compressed pair inside the batch directory. Existing evidence
stays unchanged. `npm run check:catalog-archives` also checks these batches.
New `preflight.json` files include the same `catalogChanges` summary as review.
Git collapses archived input JSON by default. Use `git diff --text` with the
input paths to inspect the full changes.
Review all public files, including decompressed records, before committing.
Keep assignments, raw observations and operation journals private.

### Counting empty mainnet slots

Use the active ledger to count empty slots. The query below returns a row
when no crates have pending reservations. If it returns no row, repeat
after those reservations settle. The available total excludes every egg
already marked ready, including eggs with private rewards.

```sql
WITH pools AS (
 SELECT p.available, p.total FROM reveal_catalog_pools p JOIN settings s
 ON s.active_catalog_generation=p.generation WHERE s.id=1 AND p.category='egg'
), claims AS (
 SELECT COUNT(*) AS ready, COUNT(CASE WHEN t.grail_asset_id IS NULL AND r.egg_id IS NULL THEN 1 END) AS drawAtHatch,
 COUNT(CASE WHEN t.grail_asset_id IS NULL AND b.egg_id IS NULL THEN 1 END) AS pendingReplacement
 FROM owner_hatching_tokens t LEFT JOIN owner_hatching_ordinary_backing b ON b.sponsor=t.token_id
 LEFT JOIN owner_hatching_fixed_rewards r ON r.egg_id=b.egg_id
 WHERE t.status='ready'
)
SELECT pools.available AS futureCrateSlots,
 pools.total-pools.available-claims.ready AS unassignedEggs,
 pools.total-claims.ready AS emptyNow,claims.drawAtHatch,claims.pendingReplacement
FROM pools CROSS JOIN claims
WHERE NOT EXISTS(SELECT 1 FROM assignments WHERE token_id IS NULL)
```

The [December 31 DROWEE conversion](../../releases/111k-owner-hatching-drowee-1/fixed-rewards.json)
assigned a distinct artwork to each of the last 18 ordinary claims from the
[original batch](../../releases/111k-owner-hatching-drowee-1/verification.json).
The 18 replacement eggs entered the crate pool immediately. A signed holder
claim consumes its fixed artwork and leaves the free pool unchanged.
The original batch still records the historical draw type. Use
`owner_hatching_fixed_rewards` to identify the converted claims. Keep fixed
reward support in subsequent Workers and any rollback while these claims
remain ready.

### Historical cutoff migration

New allocation writes use [mixed allocation](#mixed-allocation) exclusively. Historical owner batches support status and verification, and the holder claim API remains active. When restoring an older deployment, check for unfinished operations on **mainnet and active Sepolia**. Keep sales, reveals and holder claims online. Compare outstanding ordinary claims with free non-egg inventory and resolve any existing shortfall.

- Check the registry update pointer and latest cutoff coordinator journal. Resolve unactivated cutoffs and finish publication, observation and cleanup for activated cutoffs under the old Worker.
- Check each deployment’s coordinator for unfinished standalone owner batches. If `owner_hatching_preparations` exists, run this read-only count in its SQLite ledger:

  ```sql
  SELECT COUNT(*) AS unfinished_owner_batches
  FROM owner_hatching_preparations
  WHERE phase NOT IN ('complete', 'cancelled')
    AND json_extract(request_json, '$.mixedReleaseSha256') IS NULL;
  ```

  Use the old release’s `ethereum:owner-hatching` command and original inputs to resume unfinished batches. Confirm the count reaches zero before deploying and keep legacy jobs stopped through code propagation. Completed batches can still have ready eggs awaiting holder claims.

`ethereum:catalog-history inspect|verify --bundle DIR` verifies a frozen historical cutoff bundle. Add `--deployment-id ID --expected-revision N` to inspect or verify the original deployment. `ethereum:owner-hatch-history status|verify` takes the historical deployment, batch and original revision (`verify` requires `--write` to advance its audit cursor). Use the mixed command and the original release journal for the November v10 batch. Its frozen archive can also be rehearsed locally with `npm run ethereum:mixed-allocation -- rehearse --bundle releases/111k-catalog-v10`. Existing claims continue on the same holder API.

<a id="online-mainnet-duplicate-painting-correction"></a>

## Mainnet duplicate painting correction

The [completed correction](../../releases/111k-mainnet-duplicate-correction-2026-11-19/README.md)
exchanged 268 free painting slots for eggs. Keep the committed slot overrides,
correction ledger, original journal and catalog identity. Later catalog
expansions must continue resolving the corrected slots.

Use the historical commands to inspect or verify the recorded operation.

```sh
npm run ethereum:duplicate-correction -- inspect --deployment-id mainnet-v1
npm run ethereum:duplicate-correction -- verify --deployment-id mainnet-v1
```

Supply `--journal "$journal"` to check the original private journal as well.
The service no longer accepts requests to change assignments.

## Mainnet twin metadata

The [completed amendment](../../releases/111k-mainnet-twin-traits-2026-11-19/README.md)
added boolean traits to 94 already published NFTs in 47 pairs. Within each
pair the lower numeric ERC-721 token ID carries `good twin` and the other
carries `evil twin`. Keep these annotations when reading or enriching metadata.

Use the original private manifest in `.operations/` to verify the frozen
cohort and its published metadata. Keep individual records and source
documents private.

```sh
npm run ethereum:twin-metadata -- inspect --manifest "$manifest"
npm run ethereum:twin-metadata -- verify --manifest "$manifest"
```

## Drifella V HTML pages

The v26 package and allocation history preserve their original checksums.
New reveals and hatches resolve the page by the exact collection block.
For previously published Drifella V works, the private `drifellaPages`
maintenance method accepts the active `mainnet-v1` deployment ID and expected
registry revision, plus up to 16 reviewed targets per call. Each target contains
`tokenId`, `predecessorSha256` and `targetSha256`. Verify the original CDN
bytes against the attribute audit and change only the `animation_url` path
when computing the target. Keep both versions and the target list private.

The ledger records each amendment once, advances the stored publication revision
by two and queues conditional publication over the exact predecessor. After
a holder hatch, page amendment or artist correction, public Drifella V reveal
responses use the first even revision at or above the stored revision. Inventory
uses the next odd revision so the full traits take precedence. Ordinary crate
reveals keep their existing base and enrichment revisions. Publication uses
the original hashes and stored revision.

Resume with the same targets after interruption. For a publication conflict,
investigate the object first. After restoring the exact reviewed predecessor
or target, replay the original targets. The Worker checks the R2 bytes before
requeuing the affected entries. Missing or different bytes keep the conflict
open. While the deployment reports a conflict, only existing amendments can
be retried. The next mixed allocation cannot claim the registry until all
Drifella V amendments have matching publication acknowledgements. Confirm
publication and compare the CDN and reveal API with the reviewed targets
after a scheduler interval.

## Mainnet artwork artist credits

Maintain ordered artist names in [the mainnet credit mapping](../../shared/ethereum/mainnet111kArtists.json) under the exact `collection block` label. Check the source names and credits for each new block. For paintings, record exceptions in [the range overrides](../../shared/ethereum/mainnet111kArtistOverrides.json) as `[firstAssetId, lastAssetId, artists]`. Each inclusive range must fit one block. Use catalog painting IDs in ascending order without overlap. Other categories always use the block default.

The first published artwork JSON places one `artist` trait per name immediately after `collection block`. Enrichment preserves those credits. Catalog packages carry the mapping for new reveals and holder hatches. Both credit files contribute to the checksum. A correction to previously published credits still requires the separate backfill procedure below. Check for prior corrections first because an existing artist annotation is immutable.

Keep sales, reveals and claims active. Set `dir` to a fresh private
directory under `.operations/` for each correction. Keep all audits,
CDN snapshots, target lists, journals and per-token evidence there.
For a targeted or explicitly dated correction, save a read-only attribute
audit before building the list.

```bash
: "${dir:?Set dir to the private operation directory}"
: "${artist_deployment:?Set the registered mainnet deployment ID}"
umask 077
mkdir -p "$dir"
npm run --silent ethereum-reveal-control -- backfill-attributes \
  --deployment-id "$artist_deployment" --audit > "$dir/attribute-audit.json"
```

Compare the audit and CDN baseline with the intended credits. Save only
published artworks needing changes in `$dir/targets.json` as a nonempty
array of unique NFT token ID strings. Deploy with `npm run deploy:api`
and verify adoption, including Durable Object code propagation. Use the
original audit's `frozenThroughMs` for the first targeted apply. The
following example assumes a targeted correction. For a default
collection-wide scan omit `--targets`, the `audit_cutoff` calculation
and `--frozen-through-ms`.

```bash
args=(--deployment-id "$artist_deployment" --journal "$dir/journal.json" --targets "$dir/targets.json")
audit_cutoff=$(node --input-type=module -e '
  import { readFileSync } from "node:fs"
  const audit = JSON.parse(readFileSync(process.argv[1], "utf8"))
  if (audit.deploymentId !== process.argv[2] || !audit.audit || !Number.isSafeInteger(audit.frozenThroughMs)) process.exit(1)
  console.log(audit.frozenThroughMs)
' "$dir/attribute-audit.json" "$artist_deployment")
npm run ethereum:artist-metadata -- inspect "${args[@]}"
```

Choose the registered mainnet deployment explicitly. `mainnet-v1` owns
the original `111k/` prefix. Other mainnet deployments use
`111k/<deploymentId>/`. The CLI checks the contract, deployment block,
prefix, registry and catalog revisions, and active package digest on
every run. Keep the same deployment ID when resuming a journal.

The first apply pins the deployment, mapping, cutoff and targets. For an
active package, review the complete mapping before this step. If the
mapping changes, the ledger checks coverage and immutable annotations,
then records the deployed mapping, checksum and `switchedAtMs` atomically.
Future reveals and holder claims use the corrected mapping immediately.
The original catalog package stays immutable. A bundled catalog uses
the deployed Worker mapping directly and has no switch receipt.

A default collection-wide scan covers artwork frozen through the recorded
switch time, including when the response to the first write was lost.
Without a switch it uses the cutoff saved on the first apply.
Explicit target lists and `--frozen-through-ms` retain their original limits.

The next package must preserve those corrected credits. If a pending
release was staged with superseded credits, prepare and review a fresh
batch before claiming the registry. On resume, inspect the same artist
journal first. If the sample was saved, skip its apply command and verify
it before continuing.

```bash
npm run ethereum:artist-metadata -- apply "${args[@]}" --write --max-pages 1 --page-size 4 \
  --frozen-through-ms "${audit_cutoff:?Check the original attribute audit}"
npm run ethereum:artist-metadata -- verify "${args[@]}" --max-pages 1 --page-size 4 --evidence "$dir/sample.jsonl"
```

For a targeted correction, require `published == scanned > 0` on the first
page. A collection-wide scan can also count eggs and already credited works.
Check each sampled CDN file for the expected credits and unchanged
non-artist traits. A failed page may have partial writes. Reconcile those
before retrying with the same journal and targets.

```bash
npm run ethereum:artist-metadata -- apply "${args[@]}" --write --page-size 128 --parallel 4
npm run ethereum:artist-metadata -- verify "${args[@]}" --parallel 4
```

Watch config, stats and ready-egg reads. Slow or stop if publication or reads degrade. Verify canonical checksums, CDN headers and ordered credits for the full cohort. Repeat after a successful scheduled invocation.

```bash
npm run ethereum:artist-metadata -- verify "${args[@]}" --parallel 4 --later-cutoff --evidence "$dir/verify.jsonl"
```

### Check reveals and hatches during rollout

For a targeted or explicitly dated correction, check the interval between
the original audit and adoption of the new credits. A targeted
`verify --later-cutoff` still checks only the original target list.
Use `inspect` with the original journal to check for `switchedAtMs`.

**With a switch receipt**, run the read-only `catch-up` audit on the
original journal. It checks both new reveals and older eggs hatched
after the original cutoff through the switch time. Use a fresh evidence
filename. Retry if publication is incomplete or conflicted.

```bash
npm run ethereum:artist-metadata -- catch-up --deployment-id "$artist_deployment" \
  --journal "$dir/journal.json" --evidence "$dir/intervening.json"
```

**Without a switch receipt**, including bundled deployments and packages
already using the intended mapping, run a second read-only attribute
audit after rollout and publication settle. Omit `--frozen-through-ms`
so the audit includes new reveals. The `catch-up` command requires a
recorded switch.

```bash
npm run --silent ethereum-reveal-control -- backfill-attributes \
  --deployment-id "$artist_deployment" --audit > "$dir/post-rollout-audit.json"
```

Check that both audits succeeded for the same deployment and registry
revision and that the new cutoff is later. Compare `tokens` by `tokenId`.
Review new IDs, eggs that became artworks, and changes to the asset,
metadata revision or checksum. Check the published CDN JSON against
`metadataSha256`, then compare the ordered artist traits with the approved
block credits and painting overrides. Resolve missing rows or publication
mismatches before continuing. Save only published artworks still needing
correction as a private array of unique token ID strings in
`$dir/intervening.json`.

### Correct any missed credits

Skip this step if the list is empty. Review every entry against the CDN
and approved credits. Keep the original targets and journal unchanged.
Use a fresh journal for this separate targeted correction.

```bash
followup=(--deployment-id "$artist_deployment" --journal "$dir/intervening-journal.json" --targets "$dir/intervening.json")
npm run ethereum:artist-metadata -- inspect "${followup[@]}"
npm run ethereum:artist-metadata -- apply "${followup[@]}" --write --max-pages 1 --page-size 4
npm run ethereum:artist-metadata -- verify "${followup[@]}" --max-pages 1 --page-size 4 --evidence "$dir/intervening-sample.jsonl"
```

Check the sample as above before continuing. Resume interrupted writes
with the same follow-up journal. Use fresh evidence filenames on retries.

```bash
npm run ethereum:artist-metadata -- apply "${followup[@]}" --write --page-size 128 --parallel 4
npm run ethereum:artist-metadata -- verify "${followup[@]}" --parallel 4 --evidence "$dir/intervening-verify.jsonl"
```

### Finish verification

After a successful scheduled invocation, verify the corrected cohort again.
For targeted or dated scans, repeat the rollout check. With a switch
receipt, run `catch-up` on the original journal without `--evidence` and
confirm `needsCredit` is zero. Otherwise repeat the post-rollout audit
with a fresh output path and confirm no intervening artworks still need
credits. Check newer reveals and hatches as well.
Run `npm run check:commerce-d1` once after production backfill. Publish
only aggregate results.

## Empty mainnet pool rebuild

The one-time [v9 rebuild](../../releases/111k-catalog-v9/README.md#empty-pool-rebuild)
completed before the first artwork was assigned. Its journal and verification
remain in the release record. Preserve the original catalog registration and
the active allocation base when deploying or rolling back a Worker. Use
[mixed allocation](#mixed-allocation) for subsequent catalog releases.

## Registration and credentials

The operator needs the existing Cloudflare D1/R2 credentials for registry and publication access. New registration also needs `ALCHEMY_MI_NOTE_API_KEY` for read-only chain verification. The CLI resolves that key from the invoking environment, then repository-root `.env.local`, then `.env`. It selects the Alchemy network from the manifest's chain ID and does not change storefront configuration or print the key. Status, state transitions, and unchanged registrations do not require RPC credentials.

Create a private local manifest using the deployment ID and prefix chosen above:

```json
{
  "deploymentId": "<new-sepolia-deployment-id>",
  "dropId": "111k_devnet",
  "chainId": 11155111,
  "contractAddress": "<deployed contract address>",
  "metadataBaseUri": "https://cdn.mons.shop/111k-sepolia/<new-sepolia-deployment-id>/",
  "deploymentBlock": 0,
  "catalogVersion": "<catalog version prepared for this deployment>",
  "publicationDirectory": "./published-metadata"
}
```

Replace both deployment-ID placeholders with the chosen ID, and replace the address and zero deployment block with the actual receipt values. `publicationDirectory` is required for new registrations and is relative to the manifest. It must contain the complete generated and validated publication, including all seven templates and `templates/artwork.json`. Registration verifies all 344984 remote objects and public samples against that snapshot; an 18-relic-only publication is rejected before registration. An optional `templateFile` must match the snapshot exactly. Mainnet uses chain ID `1`, its own contract and globally unique ID, and either the first collection's `111k/` root or a fresh `111k/<deploymentId>/` prefix. Both manifests may reference the same generated revision.

```sh
new_manifest='<manifest.json>'
npm run ethereum-reveal-control -- register --manifest "$new_manifest"
npm run ethereum-reveal-control -- register --manifest "$new_manifest" --write
npm run ethereum-reveal-control -- status --manifest "$new_manifest"
npm run ethereum-reveal-control -- activate --manifest "$new_manifest" --expected-revision <revision> --write
```

Use the same manifest for every command above. Manifest-targeted status, activation, and pause verify the registered deployment ID, drop, chain, contract, metadata URI, creation block, and catalog version before returning a result or changing state. They do not read publication or template files and need no RPC credentials. A missing registration produces an empty status result and cannot be activated. Transitions still require the current revision from that manifest's status result. The CLI rejects mixed or duplicate target options; explicit `--deployment-id` remains available for deliberate administration of a known registration.

The dry run verifies both publication and onchain identity without changing registry, leases, or remote metadata; publication verification can update its local report. The write path acquires a read-only publication lease, verifies publication and chain identity, then retires and atomically checks that exact lease owner when inserting the permanent record. Any validation failure leaves the prefix unregistered. An unchanged existing registration returns idempotently without requiring publication or RPC verification; changed immutable settings are rejected.

Registration transfers the entire prefix to the reveal publisher permanently. Generic metadata upload and restore subsequently refuse writes, including receipt files and paused deployments. Registration preserves the template and checksum. The scheduled watchdog starts provisioning within its five-minute cycle; Durable Object alarms continue it from `provisioning` to `ready`. There is no separate provision command. Activate only after status reports `ready`, using its current revision. Registration does not reveal historical tokens automatically; requests admit that work.

## Publication and recovery

The [correction pipeline](../../cloud/workers/api/src/ethereumRevealCorrections.ts)
applies twin traits and Drifella page changes before artist credits. The twin
audit checks the original amendment before credits, then checks the published
object against the current credited metadata.

Artist maintenance publishes and acknowledges credit corrections directly.
The owner publication queue preserves those credits in subsequent publications
and handles Drifella page changes for owner hatches. Historical twin writes
used a separate operation after the original hatches were published.

When investigating a conflict, check the stored bytes against both the
approved predecessor and the current publication target. Compact reveal and inventory
revisions control client caching and can differ from the publication revision.
The owner queue still checks the stored hatch revision when acknowledging a job.

Generic publishers renew OPS leases through bounded asynchronous queries. Every write and SDK retry checks the lease deadline; failed renewal aborts outstanding writes. A write lease retains a 65-second drain marker on close because an aborted storage request can still complete remotely. A crashed publisher's lease expires after two minutes, followed by the same drain period. Read-only registration verification transfers its lease without a write drain. Registry failures block publication.

Confirmed assignments and metadata bytes are frozen before publication. The `ETHEREUM_REVEAL_PUBLISHER` object performs R2 reads and conditional writes independently of the allocation ledger and receipt verifier. It accepts batches of at most eight and coalesces matching in-flight token writes. To bound decoded metadata in memory, the coordinator claims up to 16 jobs at a time. It dispatches up to eight writes concurrently, commits completed outcomes together in the ledger and releases any undispatched claims.

All batches in a claim window share a 25-second deadline within the coordinator's 60-second publication lease; an expired read cannot start a new write. If R2 I/O stalls until the deadline, the stateless publisher resets itself so abandoned requests cannot accumulate alongside later batches. The allocation ledger remains intact, and its durable outbox retries through a fresh publisher instance. A remotely completed conditional write is reconciled against the same frozen bytes on retry. Bounded batches continue through alarms without requiring a browser to remain open. During this initial media publication, an existing object must match the approved placeholder or the exact frozen base metadata. Unexpected bytes are quarantined as a conflict.

Each publication run drains successive claim windows until five seconds or 512 jobs have been claimed, then schedules any remaining work. While active receipt inspections are running, publication batch starts are spaced by at least 100 ms to prioritize artwork availability while continuing metadata updates. Full publication throughput resumes when active inspections finish. There is no alarm delay between batches within a run. The ledger's one-time recovery repair rechecks previously admitted work and preserves frozen assignments and publication records; it reconstructs crate scope only from retained transaction-associated evidence.

The status command's `lastError` reports `publication-unavailable` while retryable writes remain, and clears after recovery. `metadata-conflict` requires investigation without overwriting the object or ledger. Logs contain deployment/token identities and retry counts, not private assignments or media URLs. API responses can show artwork before its CDN JSON or marketplace copy updates.

The Worker guardrails allow 10,000 new-work admissions and 120,000 total reveal requests per minute per origin/IP pair. Cloudflare applies approximate per-location counters. Keep `Retry-After` exposed through CORS; no partner key is required.

Complete transaction and token results are read from the ledger without chain RPC. Requests durably admit missing work before waiting for up to two seconds of inline verification, then return the available snapshot. This bounds the verification wait; end-to-end response time also includes request handling and network travel. Remaining work continues through durable jobs and alarms independently of the client connection. Requests keep associated jobs active for 30 seconds, with two-second checks while active; quiet work backs off progressively to five-minute checks.

Unresolved transaction watches whose crate scope is still unknown are capped at 10,000 per collection. This includes never-observed hashes, observed wrapped transactions, and recent failed receipts awaiting stable evidence. New admission at capacity returns HTTP 429 with `Retry-After`; it does not silently return `pending` for work that was not saved. Previously admitted work and available results remain accessible subject to the normal read rate limit.

Never-observed hashes are eligible for expiry after 15 minutes only when a fresh lookup finds neither their receipt nor their transaction. RPC errors preserve the watch. A validated matching transaction or receipt records chain presence before optional calldata, ownership, or canonical-block checks, so an observed wrapped transaction cannot disappear because later verification fails. Observed pending watches have no time-based expiry, even if a later lookup temporarily cannot find them. Recent failed receipts remain watched through 64 confirmations. Once an unpack's crate scope is established, its recovery belongs to the crate jobs rather than an independent permanent hash watch.

Each admitted crate has one durable recovery job keyed by the deployment and crate ID. Its associated transaction hashes, receipt candidates, and search progress stay with that job through replacements and reorgs. Transaction response records retain their complete unpack scope separately. Bounded receipt checks and indexed log discovery save progress before retrying failures. Publication requires canonical receipt evidence.

Receipt inspections capture their start before RPC, including verification at capacity. Pending and confirmed results share one freshness rule: captured crate generations and evidence versions for known scope, or a strictly newer inspection start for newly discovered scope. Equal timestamps for newly discovered scope conservatively preserve the current watcher and leave verification queued. A superseded discovery scan can retain verified candidates for admitted crates or tokens, but cannot replace current cursors, provenance, or leases. Distinct unchecked evidence remains eligible for verification even when another hash is the current watcher; repeated identical evidence does not create a new crate evidence version.

Starting a receipt check does not consume its evidence. Confirmation or a terminal failure settles only the evidence captured by that check. Missing receipts, RPC errors, and failures below 64 confirmations retain eligibility and use the existing retry backoff.

Initial admission and foreground readmission after expiry use the same pause, rate-limit, and capacity checks. Both Worker-to-object calls share the request's two-second deadline. A pending response requires persisted continuation; rejected readmission returns the applicable explicit error.

Receipt verification uses the `ETHEREUM_REVEAL_VERIFIER` binding with durable permits and a hard ceiling of 64 concurrent inspections per collection. Normal jobs and capacity-overflow checks share this limit. At full capacity the scheduler prefers 48 active-request slots and 16 background slots; idle capacity can be borrowed without interrupting running work. Discovery keeps one slot for each priority, two total. Publication keeps its independent eight-write limit.

Provider throttling pauses new receipt and discovery dispatch for the cooldown period and halves receipt concurrency once per cooldown episode, down to a minimum of four. After cooldown, each 30 seconds without another throttle restores four slots, up to 64. Frozen-result reads and metadata publication remain available during this backoff. A foreground request can observe completion of its queued hash within the existing shared two-second inline budget; otherwise it receives the current snapshot while durable work continues. These limits bound load and do not promise equal latency for one unpack and hundreds of simultaneous unpacks.

New recovery ledgers start ready. Before restoring a previous ledger, confirm
that `reveal_recovery_migration` has `phase='ready'` for `id=1` and
`reveal_migrations` contains `reveal-recovery-lifecycle-v1`. The Worker checks
both markers when opening an existing ledger. If either check fails, finish
the upgrade with the previous Worker that supports recovery migration.
Never edit the markers to bypass the check.

The watchdog logs `ethereum_reveal_recovery_health` at most once per minute per object, including active and background work due, oldest due age and watch capacity. The ledger caches aggregate counts in `reveal_health_cache` across restarts and recomputes sections affected by changes to assignments, publication, enrichment or crate modes. Recovery decisions always use the underlying records. Deadlines, leases and capacity are read live.

Existing unresolved watches stay admitted and count toward the 10,000-watch limit. Crates without receipt candidates wait on their discovery schedule. An unminted result closes token-only receipt interests while independent transaction and crate recovery continue. Polling respects the two-second discovery retry floor. Saved split ranges remain eligible for immediate continuation.

## Artwork attributes and recovery

Newly revealed non-egg artworks include `collection block` first in their initial metadata, before any remote trait request. The value comes from the local catalog or owner-hatching grail catalog. Missing local collection-block coverage prevents a new artwork from being frozen. Unhatched eggs keep their base traits.

A successful media publication enrolls each non-egg artwork in the deployment’s durable attribute queue. Alarms dispatch up to four concurrent enrichment jobs. A dedicated publisher fetches `{family}/json/v0/{assetId}.json` from the 111k media CDN using the assigned asset ID. Source responses, staged attributes and enriched metadata are each bounded to 512 KiB so large trait collections retain every attribute. As each job finishes, its slot can take another token while slower requests continue. For newly frozen metadata, enrichment requires the source's collection block to match the local block, retains that attribute once at the front, and appends the remaining source traits after the original base attributes in their source order.

Remote HTTP failures, network errors, non-JSON or malformed responses, oversized source or derived metadata, and collection-block mismatches remain retryable. Durable retries continue without an attempt limit, with exponential backoff capped at five minutes. A later corrected source can therefore recover without manual requeue. The publisher logs bounded reason codes in `ethereum_reveal_attribute_preparation_error`, without source bodies or credentials. The watchdog’s `enrichment` counts and `ethereum_reveal_enrichment_error` events distinguish source failures, local invalid input, write failures and object conflicts. Invalid local identities or frozen payloads and inconsistent stored checksums remain blocked for investigation and guarded recovery.

The coordinator saves the enriched JSON and SHA-256 before a dedicated publisher conditionally replaces the exact base object in R2. A retry verifies the stored JSON content type, unencoded body and no-store cache policy on matching enriched bytes. It conditionally repairs incorrect headers before completing the job. Transient storage errors also retry with capped backoff. Retirement drains both publisher instances. Replacement verification preserves the frozen assignment fingerprint and checks the recorded enriched checksum when a sample advances.

The upgrade preserves existing frozen bases and recorded enrichment targets. It does not rewrite their assignments or regenerate historical metadata. Older source failures already marked `invalid` require the guarded `--retry-blocked` recovery below; mainnet recovery is supported with explicit authorization and the same conditional publication checks.

For previously published artwork, run a read-only count against the intended active deployment. The result includes its revision and counts for missing jobs, blocked `invalid` jobs and R2 conflicts. The `conflictRechecks` count tracks previously conflicted objects awaiting confirmation in R2, including rechecks delayed by storage errors.

```sh
target_manifest='<active-reveal-manifest.json>'
npm run ethereum-reveal-control -- backfill-attributes --manifest "$target_manifest"
```

To enqueue the missing jobs, add `--expected-revision <revision>` and `--write` to that command. Each page uses the same queue as new media publications. First attempts for new reveals take priority over historical jobs. Rerunning after an interruption skips existing jobs. The command reports enrollment counts. Publication continues in the background. Before the first mainnet write page or a token recheck, the private maintenance Worker verifies the registered contract's chain, deployment block and metadata URI using its existing RPC credentials. Audits and page continuations do not repeat this chain preflight. Every page rechecks the registry revision, active deployment and receiving ledger identity, and rejects another active catalog operation or writer fence. Mainnet uses its retained registry identity independently of the Sepolia storefront configuration; Sepolia also retains its live storefront and commerce checks. Mainnet recovery requires explicit authorization.

After correcting a trait source or restoring a conflicted R2 object to the exact frozen base or staged enriched bytes, add `--retry-blocked` to preview recovery for the same deployment. Add `--expected-revision <revision>` and `--write` to requeue its eligible `invalid` and `conflict` jobs. The report’s `requeued` count covers those transitions. Invalid jobs without a staged target fetch the source again. Before retrying a staged write, the worker verifies the bytes against their stored SHA-256 and any prior acknowledgment. Inconsistent ledger evidence leaves the job in conflict and R2 untouched. Their conflict continues to block replacement verification through requeue and transient storage errors until the publisher confirms the exact enriched bytes. An object that still differs from both authorized versions is flagged again.

If an already enriched token needs repair, use `--recheck-token <tokenId>` on the same backfill command. The preview reports whether that token has an acknowledged v0 target. With the expected revision and `--write`, the publisher checks the recorded bytes and headers, restores the exact target over the frozen base, and flags foreign or missing content as a conflict. A write-mode checksum failure records a conflict and reports `conflict: 1`, preserving the stored target and acknowledgment for investigation. Replacement cleanup waits for confirmation. This single-token operation retains the original acknowledgment and checksum.

Use `--audit` to enumerate every published artwork token, including unhatched eggs, without changing ledger state or alarms:

```sh
npm run --silent ethereum-reveal-control -- backfill-attributes --manifest "$target_manifest" --audit > attribute-audit.json
```

The audit fixes one `frozenThroughMs` cutoff across bounded pages. Pages follow the immutable frozen-token cohort and reject missing, pending or conflicted current publications within the cutoff. Owner-hatching publication supersedes the original publication and must match its current metadata revision. Finish publication and rerun the audit if this check fails. Reuse the cutoff with `--frozen-through-ms <timestamp>` for a comparable verification after repair. Each record includes the effective category and asset ID, catalog or grail collection block, canonical metadata revision and SHA-256, original frozen metadata SHA-256, a SHA-256 of canonical JSON with `attributes` removed, and the matching enrichment job's state and checksum validity. Canonical metadata includes online catalog mappings and owner hatching overrides. Verify the CDN bytes against the canonical hash and label for every record; compare non-attribute hashes across repair and keep egg bytes unchanged. A later audit with a new cutoff covers reveals admitted during maintenance. Audit cannot be combined with `--write`, `--retry-blocked`, or `--recheck-token`.

## Pausing and replacement

```sh
target_manifest='<manifest-for-the-collection-being-maintained.json>'
npm run ethereum-reveal-control -- status --manifest "$target_manifest"
npm run ethereum-reveal-control -- pause --manifest "$target_manifest" --expected-revision <revision> --write
npm run ethereum-reveal-control -- status --manifest "$target_manifest"
npm run ethereum-reveal-control -- activate --manifest "$target_manifest" --expected-revision <new-revision> --write
```

These commands pause and resume one collection for maintenance. Before a
replacement, finish any pending release verification on the old deployment.
Use its separate `old_manifest` to pause reveal admission and check status
again before closing the old sale. If verification is still pending, keep
the original storefront and sale available, resume admission on that
deployment and finish the original release first. Activate the replacement
using its `new_manifest` from the registration steps above.

For the current catalog, pausing stops new admission while previously admitted recovery/publication continues and frozen results remain readable. Retiring a catalog version stops its API execution and background work. Commerce reset does not delete reveal state. Mainnet and the current collection retain their ledgers and metadata. Use a fresh contract and prefix for a replacement collection.

## Superseded testnet retirement

### Required after every replacement

Replacing the 111k testnet includes purging its superseded deployment. Begin
retirement as soon as the replacement is active and verified; do not accumulate
old deployments or leave cleanup for a later task. A replacement is complete
only after both cutover and retirement verification succeed.

1. Before cutover, apply OPS migration `0011_ethereum_reveal_retirement.sql` and
   Commerce migration `0048_ethereum_retirement_fence.sql`, then deploy the matching
   Worker. Prepare a fresh deployment ID with the release runner;
   it derives the predecessor from matching repository and live configuration.
   The finalizer binds both scopes to the frozen manifest, signed transactions,
   canonical chain evidence, registry, and live commerce configuration. Never
   change an immutable registration, bump the shared catalog solely to unlock
   deletion, or bypass current-deployment and mainnet protections.
   Update the shared metadata default in `shared/ethereum/config.ts` and the
   local fallback in `onchain/ethereum/script/Deploy111K.s.sol` with the API
   configuration. Remove the predecessor from the [fixed container
   publications](../../shared/ethereum/fixedMetadata.ts) and update its tests.
   A replacement can read its containers from the CDN until its own publication
   is verified and added. Finalization rejects live references to the old namespace.
2. Close the old sale/redemptions and clear its scoped commerce state through the
   guarded cutover procedure while commerce control still targets the old scope.
   Verify the new contract, storefront, commerce control, reveal registration,
   metadata, and live acceptance agree. Fence all old admission, recovery,
   publication, callbacks, and alarms; pausing alone leaves background work alive.
   The finalizer records an irreversible retirement timestamp and replacement ID,
   quiesces old writers, and waits at least 65 seconds before purging. This works
   even when the old and new deployments share a catalog. Pending storage
   operations must settle before metadata deletion.
3. Purge old reveal storage and alarms, exact old metadata prefixes, obsolete
   publication leases, and any remaining deployment-scoped backend records.
   Preserve permanent identity/prefix ownership records, the current collection,
   mainnet, pre111k, shared media, profiles, authentication, and unrelated drops.
   Never switch commerce control back to an old deployment just to prune it.
4. Verify old data is absent, old API access is rejected, and the replacement's
   complete expected metadata and frozen artwork remain healthy. Recheck retired
   storage, metadata, and alarms after at least one five-minute scheduler interval
   to prove that writers cannot recreate them.
5. Remove superseded release trees, generated metadata/render scratch, caches,
   and old backup files once backend verification passes. Move any still-required
   shared inputs out of old release folders first. Keep the current signed
   transaction journal intact, even when it records actions against the previous
   contract. Retain only required current evidence, Git history, and a compact
   cleanup record; do not create or retain a legacy archive. Delete any temporary
   safety snapshot required by the guarded commerce reset after verified cleanup.

If retirement fails, keep the replacement task open and resume its scoped journal
until cleanup and verification finish. Do not describe a successful cutover alone
as a completed replacement.

### Automatic finalization

`nft111k:deploy open` automatically runs replacement verification and cleanup
after the opening transaction is confirmed. It requires existing Cloudflare
operator access as well as the deployment RPC credentials. Opening remains
journaled if cleanup fails; retry the same directory without rebroadcasting:

```sh
npm --prefix onchain/ethereum run nft111k:deploy -- finalize --network sepolia --directory "$release_dir"
```

The reusable finalizer can also be invoked directly. Without `--write` it checks
the already-open replacement and prepares its bound cleanup plans without
retiring or deleting remote data:

```sh
npm run finalize:ethereum111k -- --release-directory "$release_dir"
npm run finalize:ethereum111k -- --release-directory "$release_dir" --write
```

`cleanup-finalization.json` and `cleanup-artifacts.json` live beside the frozen
release manifest. Keep them when resuming. The finalizer verifies complete new
metadata key coverage and a stable cutoff of frozen artworks, so newer reveals
can continue normally. A known R2 conflict on any enriched artwork blocks
retirement. Planning and write runs checkpoint each sampled artwork’s enrichment
when its R2 and CDN bytes match, even if another request fails.
Old publication may finish while paused; its deletion
inventory is sealed only after retirement, draining, and verified storage purge.
Each deletion window is acknowledged before advancing, and a fresh listing must
prove the old prefix empty. The finalizer then verifies the replacement, prunes
owned old artifacts, and repeats the retirement checks after five minutes.
After the final artifact check, it rechecks the replacement ledger and sampled
metadata before recording `complete: true`.

After retirement commits, `finalize` can recover from a pause/resume of the same
replacement. It revalidates the replacement and frozen artwork before recording
fresh control revisions, while retaining the original retirement evidence.

Artifact cleanup uses deployment identity, publication journals and matching
release evidence to recognize old files. Finish any running release or
archive operation before planning. The plan covers the retired deployment's
mixed definitions, generated bundle and `.run` files, external bundle pointers,
application journals and their verification and acknowledgment files.
It also covers private scheduler observations and the deployment's verified
`batch-<batchId>/` directories under each catalog version. The shared
catalog root, original exports, mainnet evidence and other deployments'
batches stay in place. Previously reviewed bundles under `.operations/`
can also be matched by their paired definition and run journal.

The finalizer checks the plan against the files before starting deletion.
After interruption it verifies the remaining files against the same
checksum indexes, then checks again for retired artifacts. It rejects
symlinks, scope mismatches,
changed inventories, and references from current/shared inputs. Resolve such a
failure before retrying; do not bypass the guard or delete the current signed
journal. Mainnet, pre111k, shared assets, and unrelated data are protected.

Private release locations are indexed by deployment ID and frozen into the next
replacement manifest. New releases use `.operations/111k-<deployment-id>-release/contract`;
existing frozen releases retain their recorded paths under the
[local artifact policy](local_artifacts.md). For a pre-existing custom directory, pass
`--previous-directory PATH` to `prepare` or a recovery `finalize`. Custom release
directories must be dedicated to release outputs; keep signing keys elsewhere.
Mainnet/shared cache ownership includes publication reports, journals, and snapshots.
Shared caches are removed once every Sepolia owner is proven retired; current,
mainnet, and unknown owners continue to protect the cache.

A pending retirement fence blocks commerce scope changes until the OPS outcome
is resolved. Retry `finalize` first; `ethereum111k-control status` reports any
pending request. To abandon an attempt that has not committed retirement:

```sh
npm run cleanup:ethereum111k -- cancel --release-directory "$release_dir" --write
```

Cancellation invalidates the old revision before releasing the fence. It removes
only the unstarted finalization journal; signed release evidence and the artifact
plan remain. If retirement already committed, cancellation retains the journal
for `finalize` and never reactivates the old deployment.

### November 8 cleanup tooling

The [cleanup record](../../releases/111k-testnet-cleanup-2026-11-08/README.md) records
the completed removal of deployments preceding v16, including its exact manifests,
verification evidence, and historical tooling revision. The fixed v16
`plan`/`apply`/`verify` commands and one-off artifact pruner have been retired from
the active tools. Use replacement finalization above for current releases.

The permanent deployment ownership records and retired-preview publication block
remain active. Retirement never frees a deployment ID or metadata prefix for reuse.

After purging, do not roll back to Worker or publication tooling that ignores `retired_at_ms`, including the historical catalog-only retirement implementation. Preserve the Commerce retirement fences and their recovery support as well. Older code could recreate removed prefixes or accept work for deleted ledgers. Use a forward fix that preserves the permanent marker and writer guards. Never reset the current collection or restore an older active ledger without reconciling every published immutable assignment.

## Local development

`npm run dev:ethereum:api` provisions local Anvil reveal inventory automatically. Local bindings use isolated SQLite and R2; public CDN baseline metadata reads remain read-only. Restarting the local API discards its local reveal state, so restart Anvil and redeploy the contract together. Local deployment uses the committed default metadata namespace; set `ETHEREUM_111K_LOCAL_METADATA_BASE_URI` only when selecting another complete published baseline. Custom local prefixes must be canonical and have published baseline metadata. Local artwork is checked against its local ledger even if another collection has already revealed the shared CDN metadata. Local contracts also start closed; use the Anvil owner to call `setSaleActive(true)` explicitly before test purchases.
