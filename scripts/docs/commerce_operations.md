# Commerce operations

Current tooling supports the latest Commerce schema, row-based inventory, and
the authoritative notification, checkout, pack-status, and delivery-recovery
tables. Applied SQL and historical schema checksums remain immutable. Append
migrations and regenerate the schema manifest for future schema changes.

After catalog or schema changes, run `npm run generate:db`, then
`npm run check:db-generated`. Commit the generated files in
`scripts/generated/`: `commerceSchemaManifest.json`, `dataSchemaManifest.json`,
and `opsSchemaManifest.json`. Generation replays each database's SQL and rejects
changes to recorded migrations or checkpoints. DATA and OPS manifests also
record table ownership; their existing latest-schema validation is unchanged.
Adding these local manifests requires no database migration or deployment.

Commerce retains the preorder asset lookup and order JSON for historical
checks. Permanent card claims govern pack exclusions. Wallet inventory
comes from the regular Solana collection queries.
Notification publication, Stripe lifecycle, pack-status retries, and delivery
recovery use their dedicated state tables. Parent JSON no longer carries duplicate
notification, checkout lifecycle, or projection metadata.
Applied migrations and prior schema checkpoints remain unchanged.

Figure allocation reads the drop header and a compact availability index in one
D1 batch. Each row of `commerce_inventory_words` covers 32 consecutive pool
positions. Its masks record availability, rare and common cards, and positions
whose ID differs from the position plus one. D1 returns ordered numeric tuples
of word number, neither, rare, common and mapped masks. The Worker reconstructs
availability from the three disjoint rarity masks. It counts eligible bits and
draws by rank in the original pool order. It uses the same random bounds, rarity
fallbacks and final shuffle as the array picker. Each draw removes its bit from
the local snapshot before the next draw, including across boxes in a shipment.

Mi Note resolves positions through the approved manifest after checking the
authorization, generation, eligible IDs and total available plus assigned count.
Dense drops resolve ordinary positions directly. Reordered legacy pools require
one additional batch of indexed lookups for the selected nonstandard positions.
If a competing request took a selected card, the transaction retries. Disjoint
claims can commit independently. An existing box reuses its original assignment.

Migration `0055_inventory_sampling.sql` builds the index from the remaining
inventory of each ready drop, preserving holes and existing assignments.
Initialization builds it when a new drop becomes ready. Consuming a card clears
its bit, removes an empty word and updates the counts in `commerce_inventory_sampling`
in the same transaction as the assignment. The original inventory rows and
ownership documents remain authoritative. Do not edit the derived tables.

The migration encodes the Card NFT 2 rarity lists by one-based figure ID.
The digits 0, 1 and 2 mean neither, rare-equivalent and common respectively.
The migration test compares every ID with `shared/cardNft2RevealIds.ts`.
Any future rarity change must update the index through a new migration.

Routine readiness checks read the sampling counts. The full audit recomputes
the masks from inventory rows and the shared rarity lists, checks both counts
and validates manifest ownership and generations. Run it after any restore,
repair or direct data change. A draw checks its snapshot and selected cards.
It cannot detect every unrelated row change made with database guards disabled.
The explicit `getDudeInventory` diagnostic still checks the full source snapshot.
Both paths reject more than 100,000 available cards.

## Inspect current state

```sh
npm run check:commerce-ready
npm run dude-inventory-control -- status
npm run notification-outbox-control -- summary
npm run stripe-checkout-state-control -- summary
npm run pack-status-outbox-control -- summary
npm run delivery-recovery-state-control -- summary
npm run commerce-authority-control -- status
npm run check:queue-backlogs
```

`check:commerce-ready` is read-only. It verifies the current schema, migration
history, preorder catalog, inventory headers, storage controls and migration
audit record in two batches. The standalone check fails for pending migrations
or a missing or stale audit. The routine `deploy:api` release applies migrations
from a verified historical checkpoint and runs a full audit when required.

After validating the schema, the full audit CLI sets `pending_attempt` in
`commerce_migration_audit` before running integrity and business checks. This
invalidates any prior success. Only the latest attempt can clear that field,
and only if the account, database and ordered migration history still match.
Readiness also checks the migration checksums. A failed or interrupted audit
stays pending. After fixing the cause, rerun `npm run deploy:api` to resume.
If the full release stopped before the audit began, retry `npm run deploy:api:full`.
Other maintenance still requires the checks below.

`npm run check:commerce-d1` is the full integrity audit. Its optional
`--for-deployment` flag retains the same complete validation. Use this audit for
persisted schema or row-semantics changes, data migrations/backfills, restores,
repairs, inventory initialization/manifest changes, or suspected corruption.
`npm run deploy:api:full` includes it after migrations and before publication.
The explicit full checks in the maintenance procedures below remain required;
do not run them twice for the same unchanged maintenance flow.

The full audit runs `PRAGMA quick_check` and `PRAGMA foreign_key_check` and
validates parent records, indexes, and query plans. Bootstrap retains both
database-wide integrity checks before initialization.

Migration `0056_ethereum_checkout_expiry_and_claims.sql` indexes crate claims by
order and backfills `ethereum_checkout_expiry` from unquoted drafts. Checkout
and quote triggers maintain the queue in the same transaction. Deleting a
checkout cascades to its queue entry. Scheduled cleanup rechecks the source
scope, expiry, quote and attempt before deleting up to 100 drafts. The full
audit checks queue membership and deadlines against the source records.

Migration `0057_shipped_notification_tracking.sql` freezes the tracking URL
for each saved shipment email. D1 compares the stored and proposed URLs on
both updates and upserts. Legacy emails without a saved URL keep using their
original tracking line. Terminal transitions can remove the payload and URL
together, and a new notification generation can save its own link.

Migration `0058_shipped_notification_cancellation.sql` makes cancellation
final for a shipment notification generation. If staff authorize a new
email after cancelling an unattempted one, the Worker creates a fresh
generation and keeps the order's existing idempotency key.

Migration [0062](../../cloud/workers/api/commerce-migrations/0062_delivery_recovery_inputs.sql)
rebuilds `commerce_documents_delivery_owner_status` with the validated delivery
ID, order creation time and document metadata check. The index stores these
generated values for existing orders and D1 maintains them on each write,
including writes from the previous Worker. The migration leaves order JSON,
document revisions and recovery leases untouched. Use `npm run deploy:api:full`
for this rollout. No separate backfill or Commerce pause is needed for 0062.

The full audit and `npm run delivery-recovery-state-control -- validate` compare the
indexed fields with the TypeScript rules in the same read as the order and
recovery journal. A null delivery ID skips scheduling for an ineligible order.
Invalid document metadata or missing recovery state fails the wallet summary.
The index preserves JavaScript whitespace trimming and the Kelvin sign's
lowercase mapping to `k` for legacy IDs. Changes to those normalization rules
require a new migration. Changes to the configured drop list take effect at
read time.

Small checks use batched queries; documents,
outboxes, checkout state, recovery state, and dispute history are validated in
pages of at most 100 rows. Every shared row parser and integrity check still runs.
Total database work and transferred data grow with the records being checked;
the existing response-size limit still fails closed on oversized payloads.

Each table scan captures its final key when that scan starts. Parent checks use
the same SQL statement as the child rows. Active writes may appear between
pages; new keys behind the cursor or beyond the captured final key are checked
on the next run. The report is not one database-wide snapshot. Failure summaries
retain every error-code group, so their output can grow with distinct failures.

State-control commands are read-only inspectors; their old `prepare` and
`activate` commands have been retired. Inventory preparation remains available
for new drops.

Notification, checkout, pack-status, and delivery-recovery inspectors accept
`summary`, `validate`, and `status`. Use `summary` for routine inspection. It reads
control state and SQL aggregates without fetching business-record pages, and
reports `validation: "not_run"`. Aggregate database work still grows with the
records being summarized. The inspectors and the full audit share
[row and parent checks](../shared/commerceRowValidation.ts). Delivery recovery
also rejects a stored `receiptRecovery` field on a delivery order, even when
its value is JSON null. The summary reports this count as `legacyMetadataCount`.
`validate` reports `validation: "passed"` or `"failed"` and gives the reason in
`validationError`. Existing `status` commands keep their full validation and output shape.
Validation scans use the shared final-key and cursor guards, with pages of 25
rows or five delivery-recovery rows to preserve payload-size bounds.

Inspection includes pending ages, failure reasons, and processing
leases. It does not send emails or contact payment or chain providers. Inventory
status checks ownership documents and reports configuration matches, stock
counts, and orphan reservations; the integrity check also validates availability.

## Pause and resume maintenance

Validate one fixed checkout before maintenance:

```sh
npm run check
npm run commerce-authority-control -- status
npm run commerce-authority-control -- paused --expected-revision <CURRENT_REVISION> --write
```

The coordinator pauses every configured consumer Queue and waits 15 minutes
5 seconds while Commerce remains active. It then pauses Commerce and waits
another 15 minutes 5 seconds for in-flight requests and scheduled work. Preserve
both drains. Continue only after `paused_at_ms` is set and retain the returned
paused authority revision.

Mutations require that revision, explicit `--write`, and the shared renewable
maintenance lease. An active lease rejects concurrent maintenance. After an
interruption, inspect state and rerun the same operation; an expired lease can
be reacquired. An uncertain result is not a reason to erase journals or guards.

After maintenance and any required compatible publication succeed:

```sh
npm run check:commerce-d1 -- --for-deployment
npm run check:pack-status-d1
npm run check:ops-d1
npm run commerce-authority-control -- d1 --expected-revision <PAUSED_REVISION> --write
npm run check:queue-backlogs
```

The coordinator restores Commerce authority before resuming consumers. A failed
publication leaves the previous Worker running; applied migrations stay applied.
Keep maintenance paused, fix the cause, and publish a compatible correction.
Never restore an old allocator or a Worker that reads or writes removed parent
metadata.

## Initialize an empty database

Configure the intended fresh D1 databases and Queue bindings before these
commands. Bootstrap accepts only an empty Commerce database or verified partial
initialization from an earlier bootstrap attempt. It refuses business records,
revision tombstones, unfinished wipes, and unexpected initialization state.

Apply every migration before initializing storage:

```sh
npm run db:migrate:api
npm run commerce-authority-control -- status
npm run commerce-authority-control -- paused --expected-revision <CURRENT_REVISION> --write
npm run bootstrap:commerce -- --expected-revision <PAUSED_REVISION> --write
npm run check:commerce-d1 -- --for-deployment
npm run check:pack-status-d1
npm run check:ops-d1
npm run deploy:api
npm run commerce-authority-control -- d1 --expected-revision <PAUSED_REVISION> --write
npm run check:queue-backlogs
```

Even when migrations leave the fresh database paused, run the coordinator to
complete its drains and set `paused_at_ms`. Bootstrap verifies the exact current
schema, initializes registry-defined inventory with fresh generations, and moves
empty state controls through their existing guarded transitions. It remains
paused and does not deploy, resume Queues, call providers, or create business
records. Publish the frontend only after the API is ready.

Bootstrap is resumable after interrupted writes or lost acknowledgements. It
verifies existing inventory and completed transitions before continuing. It
never replenishes ready stock or imports frozen historical JSON. On failure,
leave Commerce paused, resolve the reported mismatch, and rerun with the current
paused revision. Do not use bootstrap on a previously used database whose rows
were deleted.

## Initialize a new inventory drop

After registering a new drop, complete the pause above and run:

```sh
npm run dude-inventory-control -- prepare --drop <DROP_ID> --expected-revision <PAUSED_REVISION> --write
npm run dude-inventory-control -- status --drop <DROP_ID>
npm run check:commerce-d1 -- --for-deployment
```

Inventory must already use `rows` mode. A missing or unfinished drop must have
no legacy pool or assignment documents. Preparation initializes its configured
range with a fresh generation, or verifies ready stock without replenishing it.
Without `--drop`, it processes the configured inventory drops. Existing stock
and ownership remain unchanged. Publish configuration changes before resuming
allocation through the normal authority coordinator.

## Recovery and ongoing maintenance

- Notification retries reuse saved payloads, job identities, and retry budgets.
  `queued` means Queue acceptance, not email delivery. For
  `legacy_shipped_delivery_unknown`, inspect Queue and Resend history before a
  deliberate resend; automatic replay could send a duplicate.
- Checkout and delivery recovery preserve processing claims, generations,
  revisions, and pending transaction journals. Do not clear an unresolved
  submission or receiver lock merely because its lease expired. Use the existing
  receipt/preorder recovery interfaces after resolving the underlying cause.
- Pack-status rebuild uses authoritative outbox rows. Pending, failed, or unknown
  projection state blocks rebuilding. Never enqueue all historical ready orders:
  previous summary rebuilds may already include them without individual events.
  New projections retain stable event identities across retries.
- `wipe-drop --dry-run` previews repository and database cleanup without pausing.
  Mutation refuses drops with pack-status or reveal history, requires the
  completed pause marker to be at least 65 seconds old, holds the authority
  lease, and keeps a wipe guard until the repository commit finishes. Preview
  includes authoritative state rows; parent deletion cascades through them.
  Recovery generation/revision checks remain required. Mutation asks for
  confirmation unless `--yes` is supplied. Keep Commerce paused until the updated
  API and frontend are published and any interrupted commit is resolved.
- `npm run check-irl-claims` inspects IRL claim state. Notification and packing
  operations are documented in [Fulfillment operations](fulfillment_operations.md).

## Historical populated-database cutovers

The inventory, notification, checkout, pack-status, and recovery cutovers are
complete in production. Their import tooling and runbooks remain in commit
`521fd4761c340ff3bbfd1a3d46f67a3e73a34e4b`. For historical recovery, use an isolated
checkout of that revision and follow its recorded runbooks, including any
earlier migration checkpoint they require. Keep the scripts, dependencies,
schema checkpoint, and compatible Worker release matched. Current bootstrap
does not migrate populated historical databases.

All applied SQL, write fences, schema checksums, and compatibility records remain
in this checkout. Mainnet program and metadata compatibility is independent of
these retired database import commands.
