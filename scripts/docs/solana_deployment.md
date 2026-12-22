# Solana deployment and metadata compatibility

Little Swag Boxes and Poncho Drifella now use the shared mainnet minter.
Both remain sold out and retain their original collections and receipt trees.
Keep the old metadata aliases and delivery program identities for historical
orders and receipts. See the [retirement receipt](../../releases/solana-legacy-retirement-2026-12-11/retirement.json),
[program upgrade](../../releases/solana-legacy-restoration-2026-12-11/program-upgrade.json)
and [completion report](../../releases/solana-legacy-restoration-2026-12-11/completion.json).
Commit `1e14583bb14f15391943da5f3df5c8fe9da49f40` preserves the one-time tooling.

The mainnet Mi Note Cards collection is already deployed. Its current configuration
uses `https://cdn.lil.org/nft/mi_note_cards/json/collection.json` with image
`https://cdn.lil.org/nft/mi_note_cards/square/166.jpg`. The completed update and its
finalized transaction are recorded in
[`releases/mi-note-cards/collection-metadata-update.json`](../../releases/mi-note-cards/collection-metadata-update.json).
Future one-off Solana operations can use the reusable
[Worker transaction helper](worker_transactions.md), with their own
instructions and verification checks.

The original creation record and completed preorder-conversion manifests remain
historical evidence. Their exact configuration checks bind the original URI and
image; do not rewrite those records or rerun the original creation/conversion
checks as verification of the current collection metadata.

For a new collection, copy the typed `NEW_PREORDER_COLLECTION` configuration
and set its identity, expected authority public key, hosted
`collectionMetadataUri`, symbol, description, image URL, `sellerFeeBasisPoints`
(explicitly use `0` for no royalties), and royalty creators with address/share
entries totaling 100. Preserve existing configurations and deployment records
for verified reruns and recovery.
An optional `solanaRpcUrl` overrides the cluster's default RPC. Publish the
collection metadata JSON and image yourself first. Its name, symbol, description,
image, `external_url`, `seller_fee_basis_points`, and `properties.creators` must
match the configuration; the tool validates hosted metadata and does not upload it.

The deployed `mi_note_cards_devnet` collection retains
`https://cdn.lil.org/nft/mi_note_cards/preorder/collection.json` and its original
`preorder/cover.jpg` image. It shares the mainnet authority and royalty settings,
with the devnet RPC. Verify it with:

```bash
npm run deploy-preorder-collection -- mi_note_cards_devnet
```

Run in an interactive terminal. After validating the configuration, metadata,
and RPC cluster, the command uses the existing hidden private-key prompt
(base58 or JSON array), and checks the key against the expected authority. It
simulates collection creation, shows its details and estimated SOL cost, and
requires `y` before sending. Private keys stay in memory.

The command creates a mutable Metaplex Core collection with Royalties,
BubblegumV2, and UpdateDelegate plugins. The admin is its root update authority
and sole initial delegate. It creates no NFTs, receipt tree, custom program, or
active shop-drop registry entry. Royalties are collection resale settings;
future preorder checkout payment splits are configured separately.

After finalized verification, the public result is saved in
`scripts/preorderCollectionDeployments/<cluster>/<collectionId>.json`, and the
command prints a ready-to-copy `coreCollectionPubkey` assignment. Rerunning the
same command verifies and returns the existing collection instead of deploying
another. New pending journals live under
`.operations/preorder-collection-deployments/<cluster>/`; existing journals under
`.cache/preorder-collection-deployments/<cluster>/` resume in place. Duplicate
journals in both roots stop the command. Per-collection locks are acquired under
both roots to exclude older commands. Preserve pending journals during
interrupted or ambiguous submissions and rerun the command for recovery. Remove
a stale lock only after verifying that its owning process has stopped; keep the
pending journal. Do not delete pending journals to bypass a recovery block.

For a later drop, set its `coreCollectionPubkey` to the saved address and grant
that drop's config PDA permission through the collection's UpdateDelegate plugin
before ordinary drop deployment. The collection admin must match the future
drop's deployer/allowed initializer, or its authority must be transferred first.
`reuseProgramIdFromDropId` independently chooses the existing minting program;
it does not grant collection permissions. The preorder deployment command does
not add future drop delegates.

Provision a reusable cluster-scoped receipt pool from the primary Git checkout.
Before funding a pool, the command checks the primary registry, linked worktrees,
Git indexes, and local Git history for an earlier deployment. Reconcile any
prior deployment with the primary registry before retrying. Finalized verification
saves the collection and tree addresses in
`.operations/receipt-pool-deployments/<cluster>-<poolId>.completed.json`
before removing the pending journal. Keep that completion record across branch changes.

```bash
npm run deploy-receipt-pool -- <poolId> <devnet|mainnet-beta>
```

Create a new drop configuration by following the
[typed example instructions](../newDrops/README.md), then deploy it from
`scripts/newDrops/<dropId>.ts`:

```bash
npm run deploy-all-onchain -- <dropId>
```

The deploy tool rejects already-registered IDs and records the new drop in
[`shared/deployments.json`](../../shared/deployments.json). This public manifest contains
`drops`, `tombstones` and `receiptPools`. Keep secrets and operator evidence out of it.
The deploy tool validates the planned drop against all three maps before sending
transactions. Once the delivery lookup table is confirmed, it rereads the manifest
and validates the funded drop against the latest records. Unrelated edits survive.
Conflicting drop identities, program selection, receipt pool reservations and
discount roots stop registration. The conditional write also stops if the file
changes after the final read. Reconcile the funded addresses before retrying.
Historical launch recipes remain in Git.

New drops must allow 1–15 mints per transaction. Both prices must round to
positive whole lamports, with the discount no higher than the regular price.
The initializer allows 8 UTF-8 bytes for the name prefix, 12 for the figure
prefix, 10 for the symbol and 96 for the normalized metadata base.

Each pooled drop reserves `receiptMaxId` leaves when configured, otherwise
`maxSupply`. Replacement receipts consume tree space without increasing sale
supply. The deploy tool checks the tree's minted count against existing
reservations before funding and again before registering the new drop.

Run `node --import tsx --test tests/integration/deploymentRegistry.test.ts`
to check the manifest, its serialization and the storefront and API projections.
The tool accepts HTTPS, `ipfs://`, or raw CID metadata bases and normalizes raw
CIDs to canonical `ipfs://CID` values.

Metadata URI history is part of live on-chain compatibility:

- Existing legacy `/json/...` drops must keep their recorded
  `metadataPathFormat`, base aliases, and program behavior.
- The first compact-metadata drop in a program lineage must use a fresh program
  (`reuseProgramId = false`) so it cannot change legacy URI behavior.
- Later compact drops may reuse that lineage with `reuseProgramId = true`; use
  `reuseProgramIdFromDropId` to pin the source drop explicitly.
- Do not delete URI migration records, legacy codecs, aliases, or compatibility
  tests merely because current drops use compact metadata.

Those records, compatibility helpers, and their verifier are retained
operational evidence, not obsolete deployment tooling.

The completed URI rollout commands have been retired. Historical recovery uses
the pinned source and artifacts described in the
[URI migration release record](../../releases/mainnet-uri-migrations-2026-08-05/README.md#historical-tooling-and-recovery).

Verify the historical mainnet URI migrations before changing URI logic:

```bash
npm run verify:mainnet-uri-migrations
```

Upgrade an existing program only through the canonical registered drop:

```bash
npm run upgrade-onchain -- <dropId> --dry-run
npm run upgrade-onchain -- <dropId>
```

Rehearse upgrades on the corresponding devnet drop first. Reused program drops
skip program build and deployment during ordinary `deploy-all-onchain`; an
intentional upgrade must use `upgrade-onchain`.

For the shared mainnet minter, use `card_nft_2` with `--worker-signer`,
`--expected-elf-sha256 <reviewed-elf-hash>` and a provider `--rpc-url` to keep
the authority key in Cloudflare. Use `--dry-run` to check the build, registered
configs and loader buffer. It reports the remaining writes, buffer funding,
estimated fees and fee cap in lamports. On resume it checks the original program
state and counts unresolved batch transactions until their journals record
finality. A matching deployment requires no further funding or fees, even when
final verification is pending. The dry run leaves the signer and journals untouched.
The authorized run with `--yes` uploads the reviewed binary and verifies the
deployed bytes against the simulated allocation. Only the transaction runner
retries signed messages. If a submission remains pending, the CLI stops.
Inspect the saved operation before resuming with the same reviewed hash.
Resume skips batches with matching receipts, verified cleanup and matching
finalized buffer bytes. The transaction runner reconciles incomplete batches.
Preserve `.operations/worker-upgrades/` and the [Worker transaction journals](worker_transactions.md)
when resuming an interrupted upgrade. An unfinished upgrade requires its original
authority and config audit hash, even if the new program already landed. A change
to either or a missing hash stops the upgrade and still permits signer cleanup.
Program and buffer reads must be at least as recent as the latest readiness check.
The completion receipt counts the recorded writes and batches. Its fee cap also
includes any buffer creation and the final upgrade. Once a later deployment
supersedes a completed upgrade, an authorized rollback to the earlier ELF uses
a new buffer and journals. Keep the earlier records for verification.

Fresh deployments, upgrades, and `npm run test:onchain:sbf` share an isolated
build stage. It copies the current on-chain sources and pinned `Cargo.lock`,
selects the requested program identity, and runs Anchor with `--locked`.
The shared mainnet build uses the `mainnet-program-id` feature, Anchor 0.32.2,
cargo-build-sbf 4.3.0 and platform-tools v1.57 targeting SBPF v3.
The deployed program includes the restricted import instruction. Its
[lifecycle tests](../../onchain/programs/box_minter/tests/fixtures/README.md)
exercise opening and redemption for both sold-out collections.
Fresh identities are applied only to the temporary source and Anchor config;
the checkout and its existing build output remain unchanged. Dependency or
lockfile repairs must be performed separately before retrying a build.

The stage freezes and hashes the resulting ELF, runs SBF integration tests
against that exact file, and checks its hash before returning it to deployment
or upgrade orchestration. Temporary source and binary files are cleaned up on
completion or failure. Existing upgrade audit, dry-run, skip-tests, and recovery
options retain their policies.

Read-only holder, collection-export, and claim-audit tools share the script RPC
transport and Helius credential resolution. Credentials prefer the process
environment, then `.env.local`, then `.env` in the current checkout, with the
primary checkout as a worktree fallback. DAS calls require Helius credentials.
Transient HTTP failures use bounded retries; collection export also retains its
request pacing and transport retries, while permanent RPC/HTTP failures stop
immediately.

Stripe test Checkout performs a pre-payment availability check but does not
reserve on-chain supply. If supply sells out before webhook fulfillment, the
checkout is marked for manual refund review with its Stripe session identifier.

Completed preorder-conversion commands are available only in the
[recorded historical checkout](../../releases/mi-note-cards/preorder-upgrade/README.md#historical-tooling).
Their original closed-sales and metadata assumptions do not verify a live drop.
