# Cloudflare deployment

Install the pinned Cloudflare CLI with `npm ci` at the repository root. For interactive use,
sign in to the Cloudflare CLI. Automation can supply a scoped `CLOUDFLARE_API_TOKEN`.
`login` signs in to the default profile. To reauthenticate a named profile, run
`npm exec -- cf auth create <name>` from the API workspace. Use `whoami` to
check the credentials selected for that workspace. Deployment checks and
uploads run in the selected Worker's workspace so they use the same
directory-scoped profile.

```bash
npm run cf:api -- login
npm run cf:api -- whoami
```

Deployment assumes the configured Workers, custom domains, `mons-shop-data`,
`mons-shop-ops`, and `mons-shop-commerce` D1 databases, Queues, dead-letter queues,
bindings, schedules, and secrets already exist. The npm commands validate and deploy application
changes; they do not create infrastructure, rewrite resource IDs, or pause
consumers. Provision a new environment explicitly before using these commands.

Run release npm commands from the repository root. Checks and builds use the
working tree, including uncommitted changes. Keep the checkout stable during
the release. The Cloudflare Vite plugin writes each Worker's Build Output into
a private directory under its workspace. Scans, startup profiling, and
`cf deploy --prebuilt` use that artifact. The browser scanner reads its
private dotenv file and manifests from the working tree.
For a persistent local artifact, use `npm run build:api` or
`npm run build && npm run build:frontend-worker`.

Both workspaces reject native Cloudflare Preview builds because their bindings
point at production resources. Run `npm exec -- cf dev` in a Worker workspace
to start its local dev server. Both dev servers restrict access to private operator files.

The atomic Commerce SQL file import, the DMX full-invocation scheduler tail, and
the private service-binding proxies use pinned Wrangler. File imports and tails
use an explicit config so Wrangler takes the shop account ID from the operator
environment even inside another Cloudflare project. The same scoped token
works with both CLIs. For interactive OAuth these tools have separate logins.
Operators migrating from a global API key can set a scoped `CLOUDFLARE_API_TOKEN`
or remove `CLOUDFLARE_API_KEY` and `CF_API_KEY` from the environment and private
dotenv files before using `npm run cf:api -- login`.

## Worker releases

| Target | Validate locally | Publish | Publish with full Commerce audit |
| --- | --- | --- | --- |
| Storefront | `npm run dry-run:frontend` | `npm run deploy` | — |
| API | `npm run dry-run:api` | `npm run deploy:api` | `npm run deploy:api:full` |
| API then storefront | `npm run dry-run:both` | `npm run deploy:both` | `npm run deploy:both:full` |

Dry runs check the selected packages without reading live deployments,
running remote D1 operations or publishing. They cannot be resumed or promoted.
Use `npm run check:api` to include the API source tests with its dry run.
Follow the [API rollout rules](#api-worker) when selecting a full audit.

Each release and dry run copies the current source into a disposable workspace in
`cloud/workers/api/.cache/`. The copy includes uncommitted changes, nonignored
new files and public assets, excluding Finder's `.DS_Store` files. Under
`releases/`, it copies only the [declared build and test inputs](../shared/workerReleaseInputs.ts)
and release index inputs. Declare each new fixture in that file and use
`releaseInput(directory, file)` for test reads so TypeScript checks the path.
The runner includes the release index and numbered
111K catalog READMEs and verification summaries automatically. Other historical
evidence stays in the checkout and changes to it do not invalidate the build.
Adding undeclared evidence to the build copy fails verification.

Archive tests rebuild historical exports in temporary directories using
[compressed catalog sources and public metadata](../../tests/helpers/catalogArchiveInputs.ts).
The original checksums still apply. Keep raw exports out of the release
snapshot when the tests can reproduce them. Run `npm run check:catalog-archives`
in the full checkout to verify the published files, including the v6 and v7
cutoff bundles.

Builds, tests and D1 checks use that copy. The storefront
build leaves the checkout's `dist/` untouched. The runner checks for interrupted 111k imports
in the checkout without copying recovery journals. Only the browser scanner
reads the original private scan configuration and manifests.

Keep the checkout and installed dependencies stable. The runner links the
installed dependencies and checks both source trees after the source tests,
before each migration, database check and Commerce preflight, and immediately
before the first upload. If the source changes, the runner stops at the next
check. Any migrations that have already run remain applied.

The runner checks the production account and Worker name, the frontend's API
binding and the API's D1 bindings. It hashes each package before validation,
after the Cloudflare dry run and immediately before uploading it. The scanner,
tests and publication use the same private package.

Publishing requires read access to deployments and versions for each selected
Worker. Keep one version at 100% traffic and avoid concurrent deployments
from other checkouts. The runner records the active deployments before
database preparation and checks them again before the first upload. All
publication commands in one checkout share a lock. If the runner stops
during a CLI upload, D1 migration or full Commerce audit, wait for the
surviving process to exit. The next command recovers the lock.

The release ID printed before publication identifies the private journal at
`.operations/worker-releases/<release-id>/`. Each upload carries a tag derived
from `release.json`. The runner checks the CLI receipt, deployment history,
live version, tag and traffic before recording the deployment and version IDs
in `complete.json`. Standalone releases check only the selected Worker.
If a standalone upload is unconfirmed, inspect its receipt and Cloudflare's
live deployment before retrying. A new standalone command builds a new
release. Only paired releases save a frontend package for recovery.

## Paired Worker releases

Use `npm run deploy:both` when releasing the API and storefront together.
It runs generated data and Ethereum asset checks once, checks both Workers'
types and tests, and splits the shop tests between `test:api` and `test:unit`.
It validates both packages before starting any database changes, including
API startup, Chromium history, the [frontend release scan](#frontend-worker)
and both Cloudflare dry runs. The runner verifies the API before publishing
the storefront. There is no automatic rollback.

### Resuming a paired release

After a temporary failure, run the resume command printed by the runner from
the same checkout. Both release modes use the same command.

```bash
npm run deploy:both:resume -- <release-id>
```

The ID appears before API publication. If the process was interrupted, find
the ID in `.operations/worker-releases/<release-id>/release.json`. The private
directory holds the validated frontend build, its digest, the API package
digest, original deployments and publication receipts. The runner
tags both versions with a digest of that release record. Preserve the directory
until verification succeeds.

Resume checks the API receipt, live version, tag and recorded deployment ID.
If the runner stopped before it recorded the new API deployment ID, the live
deployment must immediately follow the previous API deployment in Cloudflare
history. A rollback to the same version, missing history or an intervening
deployment blocks publication.

Before another upload and before marking a release complete, the runner checks
frontend history back to the recorded starting deployment. It rechecks earlier
pages for changes and expands the 100-entry search limit when the journal
records enough attempts to push the starting deployment further back. Every
subsequent deployment must use a distinct version tagged for this release at 100% traffic.
This allows consecutive interrupted attempts. A rollback, another release,
split traffic or incomplete history stops recovery and preserves the package.

When the runner reports blocked recovery, keep the journal and inspect the
live deployments before starting a new release. A transient metadata lookup
failure or a version that has yet to appear can be checked again by resuming.

Resume holds the 111K asset import lock and checks for interrupted imports at
startup. Each upload rechecks the journals immediately before starting.
Complete any interrupted import before retrying.

When another upload is needed, the runner restores the saved storefront in
a fresh directory, checks its digest, reruns the
[browser release scan](#frontend-worker) with the current private
manifests and runs the frontend Cloudflare dry run. It skips builds, source
tests, D1 operations and API publication. Changes to local storefront code or
`dist/` cannot change the package. A different live release or split traffic
blocks publication.

Each frontend attempt has a separate receipt file. A declined attempt with
a null version ID leaves the package available for retry. The runner checks
for a completed attempt again after the dry run, before any new upload.
If the CLI already recorded a successful frontend deployment, resume verifies
both Workers without publishing again. If traffic switched to the tagged
frontend before the CLI finished updating triggers, resume can redeploy the
same package to finish that step. A missing API completion receipt requires
checking Cloudflare and starting a new paired release. A tag alone cannot
confirm that the API triggers were updated.

After live verification, the runner writes `complete.json` with both deployment
and version IDs and removes the saved frontend build. A completed release
can only be verified. Standalone `npm run deploy` builds a new storefront.

## Frontend Worker

Bundle validation requires `ETHEREUM_PRE111K_ACCESS_CODES` as the same JSON array
configured in the API Worker's secret. Supply it through a private environment
variable or the gitignored `cloud/workers/frontend/.env.bundle-scan` file. Only
the validator loads that file; Vite and the frontend Worker do not. Missing or
invalid scan configuration fails validation, and diagnostics never print codes.

Publishing and release dry runs additionally require the private Tarot manifest.
The release scanner checks the configured Sepolia
contract and all 777 unique, ordered claim links before scanning the output.
It also matches the credential-set fingerprint recorded in
`releases/dmx-sepolia-v3/credential-set.json` after successful provisioning
verification. The pin is read from the repository, independently of the private
manifest path. A missing or mismatched pin blocks release scans; the check does
not contact D1. Run `npm run tarot:ops -- verify-codes` to establish a missing
pin from the fully verified deployment. Existing conflicting pins are never
overwritten automatically.
Use the default `.operations/dmx-sepolia-v3/claim-links.private.json` or set
`ETHEREUM_TAROT_PRIVATE_MANIFEST` for the validator. Keep this file outside
`dist`; only the Node validator reads it, and it is never a Vite input or Worker
upload. Ordinary builds and local scans do not require a Tarot manifest.

When mainnet is configured, release scans also require the private mainnet
manifest and its verified fingerprint in `releases/dmx-mainnet-v1/credential-binding.json`,
even while mainnet claims are disabled. The default manifest is
`.operations/dmx-mainnet-v1/claim-links.private.json`; override its location with
`ETHEREUM_DMX_MAINNET_PRIVATE_MANIFEST`. Missing or mismatched inputs block release.

Each command below runs the storefront history tests in headless Chromium.
Install it with `npx --no-install playwright install chromium` or set
`SHOP_HEADLESS_CHROMIUM` to an existing Chromium executable. Relative paths
resolve from the checkout root, including during snapshot builds. A failed
test stops the release before the bundle scan and publication.

```bash
npm run check:frontend
npm run dry-run:frontend
npm run deploy
```

`check:frontend` scans the Vite build in `dist/`. To check that build against
the release manifests, run `npm run build && npm run validate:browser-bundle:release`.
Release commands build in the disposable copy's `dist/` and move Vite's
chunk manifest into the private release directory before packaging the frontend Worker.
Chromium uses the manifest to identify the chunks to delay. It reads the HTML,
JavaScript and CSS from the same packaged assets that the release scanner checks.
Both `dry-run:frontend` and `deploy` run `cf deploy --prebuilt --dry-run`.
Only `deploy` proceeds to publish and verify the tagged version.
Run these commands in the [POSIX validation environment](../../README.md#validation).

### DMX Sepolia replacement

Follow the [DMX cutover and retirement procedure](tarot_cards.md#sepolia-cutover-and-retirement)
for the v2-to-v3 replacement. Deploy both a fresh renderer and the gas-optimized
collection with a new Sepolia authorization signer; keep `releaseVersion: 2` in
both frozen deployment manifests. Keep all 777 existing physical NFC codes and
URLs: `tarot:ops -- rebind` verifies the v2 source manifest/pin and the new
collection release before provisioning replacement hashes and creating the new
v3 pin. Update `TAROT_CREDENTIAL_PIN_PATH` to the v3 destination before rebinding.
Use the `.operations/dmx-sepolia-v3/` manifest for the strict frontend scan;
update any `ETHEREUM_TAROT_PRIVATE_MANIFEST` override in the private scan
environment. Mainnet staging files and network-scoped saved scans stay intact.

Verify OPS migration `0017_dmx_sepolia_retirement.sql` and API retirement support
are deployed before cutover. Once the replacement contracts and rebound
credentials are verified, point the API at the replacement with its matching
signer secret and claims disabled. On v2, set both minting and redemption pauses
and rotate `quoteSigner` to `0x000000000000000000000000000000000000dEaD`. Require
three canonical confirmations and verify both pause flags and the signer.
Deploy the frontend, then enable the replacement in the API and complete live
acceptance.

Fence v2 with its immutable OPS retirement marker before deleting its credential
rows, superseded signer material, and obsolete release/private artifacts. Keep
the earlier v1-to-v2 marker unchanged. The v2 renderer generates metadata
onchain, so this replacement has no static metadata deletion or CDN purge;
preserve all shared DMX WEBPs. Preserve every retirement marker and minimal
cleanup evidence, then repeat absence and replacement-health checks after a
bounded observation period. Tarot has no
scheduler writer. Disabling the old API alone does not revoke already-issued
signatures. This is an OPS rollout and uses `deploy:api`, not the full Commerce
audit. Record actual completion in the
[DMX Sepolia v3 release](../../releases/dmx-sepolia-v3/README.md).

## API Worker

Validate the API bundle and configuration without publishing:

```bash
npm run dry-run:api
```

Before production rollout, inspect the [Commerce maintenance procedure](commerce_operations.md).

The focused production primitives are:

```bash
npm run db:migrate:data
npm run db:migrate:ops
npm run db:migrate:commerce
npm run db:migrate:api
npm run check:pack-status-d1
npm run check:ops-d1
npm run check:commerce-ready
npm run deploy:api
```

The migration commands target the remote databases by default. To initialize
the local databases used by `cf dev`, run `npm run db:migrate:api -- --local`.
Each target uses its own migration directory and the API workspace's local state.
Use `npm run db:migrate:api -- --dry-run` to preview all three commands. Both
flags also work with the individual database commands.

`db:migrate:api` applies all three D1 migration sets. Standalone migrations
do not publish a Worker or run an audit. After applying Commerce migrations
this way, run `npm run check:commerce-d1` before publishing.

Both API release modes pin the database IDs and SQL before building. They
verify bindings against the packaged Worker, apply private copies of the SQL
and stop if the bindings, migrations or manifests change during the release.

After applying and checking DATA and OPS, the runner verifies the Commerce
schema and migration history. An unknown checkpoint stops the release. A
verified earlier checkpoint triggers migration and one full audit. A missing
or pending audit also triggers a full audit. Otherwise `deploy:api` skips
database-wide scans. Both modes check remote readiness immediately before
publishing with `cf deploy --prebuilt --no-provision`.

Run one database release or maintenance operation at a time. Preflight
and publication are separate operations. The runner cannot prevent another
operator from changing the remote database between them.

If an explicit full release stops before the audit starts, retry it with
`npm run deploy:api:full`. Once the audit starts, a routine retry detects
unfinished verification. If only publication failed, `npm run deploy:api`
reuses the completed audit for the same database and migration history.

Select the full audit for changes to persisted Commerce schemas or row
semantics, after data migrations, backfills, restores, repairs, inventory
initialization or manifest changes, or when investigating suspected corruption.

```bash
npm run deploy:api:full
```

This always runs the full Commerce audit before publication, including when
the schema is current. `npm run check:commerce-d1` also remains
available as a standalone full audit. UI, documentation, and unrelated reveal
allocation changes use the routine gate. Do not repeat a full audit already
completed for the same unchanged maintenance flow.

The API dry run builds the Worker, scans all packaged modules for embedded credentials,
and profiles startup with `cf workers check --prebuilt`. Both the dry run and
publication use `--no-provision` for the existing databases, queues, and R2 bucket.
The typed config declares the deployed SQLite Durable Objects and Workflows. See Cloudflare's
[binding permissions](https://developers.cloudflare.com/workers/authorization/#bindings).

Both API and frontend release checks verify generated catalog and schema files.
`generate:db` updates the catalog first, then replays all three D1 migration sets
to build the committed `scripts/generated/commerceSchemaManifest.json`,
`scripts/generated/dataSchemaManifest.json`, and
`scripts/generated/opsSchemaManifest.json`. The manifests preserve migration
checksums and schema fingerprints for historical checkpoints; Commerce also
preserves versioned preorder catalogs, while DATA and OPS record table ownership.
Run `npm run check:db-generated` to verify the generated files. Generation refuses
changes to recorded SQL or checkpoints. Adding these local manifests requires no
database migration or deployment; DATA and OPS retain their existing latest-schema
validation. Current Commerce inspection and deployment require the latest
checkpoint, initialized inventory in `rows` mode, and all four state controls in
`table` mode. Applied
migrations and historical seeds must never be edited; append a migration and
regenerate for schema changes.

Use the [Commerce operations guide](commerce_operations.md) for read-only
status, new-drop inventory initialization, pause/resume, and recovery.
The current registry includes frozen Mi Note inventory manifests. When
provisioning a replacement database, restore authoritative Commerce data
and run the full audit before publication.
[`bootstrap:commerce`](commerce_operations.md#initialize-an-empty-database)
requires a registry without frozen inventory manifests. Historical recovery
uses the source revision recorded in that guide.

Delivery recovery reads its authoritative table, preserving pending transaction
journals and leases. Broad recovery requests must explicitly send `cursor: null`
for the first page. Cached clients that omit it receive a refresh error;
targeted recovery requests retain their existing contract.

Receipt retries recognize both missing assets and MPL Core's one-byte burned
accounts. Existing automatic website recovery resumes interrupted batches with
only the unprocessed assets, preventing repeat burns and duplicate receipts.

D1 changes and Worker publication are separate platform operations. Production
recovery is fix-forward: if any step fails, stop, inspect the remote state,
correct the problem, and rerun the same command. The currently deployed Worker
remains active until publication succeeds, while every applied D1 migration
remains recorded in its database. After a production defect, publish a
corrected version through the same checks. Do not edit applied SQL or attempt
to reverse the deployment workflow by hand.

Publish only code that uses the authoritative state tables. Earlier Workers
that read or write removed JSON metadata are not
rollback targets; use a compatible correction.

### Drop notification segments

The API Worker's `RESEND_DROP_SEGMENT_IDS` JSON variable maps canonical drop
families to Resend segment IDs in `cloud/workers/api/vars.json`. Before adding
a family, create or reuse a Resend segment named with that family's key, configure
its ID, and regenerate API types with `npm run types:api`. Mainnet and devnet
variants use the same family segment. Signup requests do not provision segments;
a missing mapping makes that family's signup fail without reporting success.

Deploy the API before the frontend when introducing family-aware signup. The API
continues to accept email-only requests for generic signup and older clients.
Historical contacts with no recorded family remain unclassified; do not backfill
them into drop segments. Adding these groups does not send a broadcast.

## Pack-status D1

The API Worker binds the existing `mons-shop-data` database as `DATA_DB`.
Each pack-status request reads one summary by drop ID. Maintenance tools also
check the immutable event history and cache-generation metadata.

`cloud/workers/api/migrations/0001_current_schema.sql` is the clean pack-status
baseline. Never edit a migration after it has been applied. Append a new numbered
migration and regenerate the schema manifests.

Apply pending production migrations and verify the result with:

```bash
npm run db:migrate:data
npm run check:pack-status-d1
```

The integrity check validates the supported summaries, projection and event
invariants, cache metadata, SQLite quick check, and foreign keys against the
remote database.

The authoritative rebuild derives summaries from Commerce D1 orders and
assignments, then writes the public summaries to the pack-status D1 database:

```bash
npm run rebuild-pack-status -- --all
npm run rebuild-pack-status -- --all --write
npm run check:pack-status-d1
```

The first command is read-only. A write replaces the selected summaries
atomically, preserves D1 event rows, requires their counts to remain unchanged,
and increments cache generation once. Run a write only while reveal,
fulfillment, delivery, and admin mutations are quiesced. The tool refuses
pending, failed, or unknown durable delivery projection outboxes.

Delivery projection retry state lives in
`COMMERCE_DB.commerce_pack_status_outbox`. Rebuild and wipe tools require the
authoritative table. Inspect mode, readiness,
pending age, and failures with `npm run pack-status-outbox-control -- status`.
The [Commerce operations guide](commerce_operations.md) covers
bootstrap, maintenance, and recovery.

Do not mark every legacy delivery order as projection-pending. Historical
summary rebuilds can include orders without per-order event documents, so
replaying those orders individually can double-count them. New ready orders
receive their durable pending outbox row atomically and are retried by the Worker
schedule.

## Operations D1

The API Worker binds `mons-shop-ops` as `OPS_DB`. Its schema is separate from pack
status. Append new files in
`cloud/workers/api/ops-migrations/`; keep applied migrations immutable and
regenerate the schema manifests.

Apply and verify this database independently with:

```bash
npm run db:migrate:ops
npm run check:ops-d1
```

The integrity check validates the schema baseline, every strict table, expiry
indexes, foreign keys, SQLite quick check, singleton controls, and current
table shapes. Receipt-transfer caller and asset buckets use exact ten-minute
fixed windows. Expired buckets are cleaned in bounded batches by the existing
five-minute Worker schedule. The retained ready-notification cursor is historical
storage; active recovery
and health checks do not use it.

Reveal submissions live in Ops D1. Inspect or pause that subsystem with:

```bash
npm run reveal-submissions-control -- status
npm run reveal-submissions-control -- pause --write
npm run reveal-submissions-control -- resume --write
```

Profiles and append-only encrypted saved addresses live only in the Ops D1
database. The Ops integrity check validates their schema and current row
integrity without hard-coded production count floors.

Ethereum address saves use the same atomic profile-write rules as Solana.
The `0010_ethereum_profile_address_guards.sql` migration preserves existing
addresses and makes an address conflict roll back its accompanying email update.
Apply the pending Ops migrations before publishing the updated API Worker.

## Worker secrets

Cloudflare Worker secrets are the runtime secret system. The required inventory
is declared in `cloud/workers/api/cloudflare.config.ts` and includes Alchemy, OpenSea,
Helius, the cosigner and address-decryption keys, Resend, notification enqueue,
ShipStation, and Stripe values.

Create or rotate a secret from the repository root. Supply the value through the
prompt or standard input. Append `--dry-run` to preview the redacted request.

```bash
npm run cf:api -- set-secret '<SECRET_NAME>'
```

To list the configured names, run the following command.

```bash
npm run cf:api -- secrets
```

Do not store runtime secrets in `release.env`, repository files, command
arguments, logs, or frontend environment variables.
`SHIPSTATION_SHIP_FROM` is one JSON object. Its Worker secret value is the
canonical fulfillment origin address. The origin uses `America/New_York`.
If the origin changes time zones, update `shipFromCalendar` in
`cloud/workers/api/src/shipstation/common.ts` with it. Each rate refresh
sends the local calendar day as `ship_date` at midnight UTC, following
[ShipStation's update format](https://docs.shipstation.com/shipments/update).
Use `"name": "mons shop"` and `"company_name": "mons.shop"` for this origin.
USPS rejects `"name": "mons.shop"` because its full-name validation requires
two parts containing at least two alphabetic characters each.

## Background work

Queue consumers and the five-minute schedule recover accepted operations. Use
subsystem admission and maintenance controls instead of disabling the shared
schedule. See [fulfillment operations](fulfillment_operations.md) for Queue,
notification, and admin recovery, and [receipt claim operations](receipt_claim_workflow.md)
for receipt Workflow recovery.
