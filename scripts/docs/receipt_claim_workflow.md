# Receipt claim Workflow operations

Receipt claims run in `STRIPE_RECEIPT_CLAIM_WORKFLOW`
(`mons-shop-stripe-receipt-claim-v1`). Clients use
`POST /receipts/stripe/claim/start` and `/receipts/stripe/claim/status`.
`STRIPE_RECEIPT_CLAIM_ADMISSION_ENABLED="true"` is the normal setting; `false`
blocks new reservations while accepted operations, status, and recovery continue.

## Recovery and monitoring

The start endpoint requires `X-Mons-Receipt-Claim-Request`, a UUID generated once per explicit client invocation. Transport retries reuse it. A new explicit attempt may resume a retryable failure only after the previous Workflow instance is confirmed terminal. Status requires the claim code, recipient, and operation ID; operation IDs alone are not authorization.

If a failed instance has expired from Workflow retention, an explicit retry first recreates its original generation against the unchanged terminal D1 state. That instance exits without transferring anything. The API asks the client to retry the same invocation until it can verify termination, then advances the generation. An inspection outage never counts as a missing instance.

Watch `receipt_claim_workflow` stage/completion/failure logs and `receipt_claim_workflow_dispatch_pending`. Logs contain operation/generation references, durations and error codes, never claim codes or signed transactions. The five-minute scheduled handler repairs at most eight due operations per invocation. A failed dispatch retains a short lease and reuses the same instance ID on retry. Unknown/unavailable engine state never authorizes a new generation.

Operations retain a 15-minute automatic confirmation window. A terminal retryable outcome requires a new explicit invocation; cron never extends the window. An unresolved submission retains its receiver lock. Before any replacement transfer, the implementation reconciles persisted signatures and exact asset ownership. Never clear the receiver or submission journal merely because a lease or confirmation deadline expired.

Existing processing claims retain their original receiver and known submissions when adopted by a Workflow. Existing claimed results remain readable. Signed transaction bytes are stored in D1 and are not returned by Workflow steps or API responses.

If a completed claim fails response validation, both start and status return
HTTP 409 with `failed-precondition`. The client stops polling and directs the
holder to support. Check the stored result against the confirmed transfer
before taking any further action. A response validation failure does not
reverse the transfer or start another Workflow.

The [receipt target resolver](../../cloud/workers/api/src/stripeReceiptClaimTarget.ts)
checks the order when reserving, retrying, preparing, broadcasting and completing
a claim. A recorded source must match the order. A claim without a source uses
the order's source. Before advancing a retryable generation the Worker checks
the current order again inside the write transaction. A changed assignment
blocks the retry without consuming the new request ID.

When an order lists items, the reservation records whether its matching item
had an asset ID. Exactly one item must retain the same kind and reference, and
any original asset ID must match. Items may move within the list. Admin IRL card
and pack claims require the item and asset ID even for older reservations.
Older Stripe orders without item lists can use their recorded assignments.

A single decimal reference such as `"016"` or `" 16.0 "` identifies box 16.
Duplicate items or assignments for the same box are ambiguous. A missing
singular box ID follows the matching code in keyed records or legacy arrays.
For a direct card, the claim's figure ID identifies the target regardless
of item order. For a legacy box without a matching code or explicit ID,
the first listed item must itself be the unique matching box. A keyed
or listed record with only a status cannot identify the code's target.
A missing reference or a different item kind blocks this fallback even
if a later item is a valid box. Orders without an item list can still
use a recorded assignment.
A malformed ID blocks reservation. A code cannot identify two boxes, and a
box cannot have competing codes. The Worker checks keyed records, legacy
arrays and the single claim, including mirrors added after reservation.
Any recipient recorded on a matching order entry must agree with the
requested or reserved wallet. A stale unclaimed entry without a recipient
is compatible. Other boxes can have different recipients. The Worker updates
only the selected canonical and singular records.

Fulfillment and new reservations use the same
[order resolver](../../shared/stripeReceiptClaims.ts). Once an order has
keyed or array claims, each printable code needs a matching entry there.
A singular claim alone can identify a box only on orders without plural
entries. Conflicting codes, duplicate assignments, ambiguous item references
and inconsistent card assets suppress export for the affected target.
Other valid boxes remain available.
When a record already names a recipient, fulfillment also withholds an
apparently unclaimed code. The named recipient can still resume a valid
reservation.

The resolver combines matching codes and status-only records. After
trimming whitespace, `claimed`, `processing` and `pending` take precedence
over `unclaimed`, in that order. All three suppress the code in order JSON
and individual and bulk QR exports. A numeric code in `irlClaims` remains
independent of the Stripe code and cannot substitute for a missing or
ambiguous Stripe assignment. Orders without Stripe records retain their
legacy code flow. Empty keyed maps and empty claim arrays count as no
records. Malformed collections still block export.

Packing and ShipStation package weights use the same legacy reference
parser for boxes and loose figures. An item such as a box with reference
`"1.6e1"` still counts as box 16 for packing. That reference blocks
receipt reservation and code export for box 16, even if another item
lists the same box with a valid decimal reference.

The Worker compares drop IDs on claims and orders after trimming whitespace
and converting to lowercase. Workflow writes store the canonical drop ID and
numeric delivery and box IDs on the claim document. Recovery also normalizes
matching identifiers on older pending workflows without extending their
deadlines. D1 can capture failures and discover overdue claims once those
identifiers are normalized. A conflicting assignment during processing
requires manual review. Compare the order, claim and submission journal
before taking action.

Stripe receipt claims and admin IRL finalization scan Helius assets in ascending
ID order. Each grouped or ungrouped scan allows 64 pages of up to 1,000 assets.
An exhaustive scan needs an empty final page, so it can verify at most 63,000
assets. A missing cursor on a nonempty page or an exhausted budget leaves the
scan incomplete and retryable.

## Failure emails

Receipt delivery still has a 15-minute automatic confirmation window. Expiration
and terminal failures require an explicit retry; notification detection does not
advance a Workflow generation, change its deadline, or clear transaction evidence.

`commerce_receipt_claim_failure_outbox` records failed Workflow generations
atomically with the claim update. The five-minute scheduled notification pass
also discovers overdue pending operations, terminal operations missing an intent,
and legacy processing claims without a Workflow after 15 minutes and lease expiry.
Legacy incidents use a hash of the claim identity and processing attempt. Repeated
scans and failure writes reuse the same incident; a new explicit generation can
produce a new failure email. Completed or superseded attempts are suppressed
before publication.

Emails use the existing notification queue and Resend consumer, from
`notifications@support.mons.shop` to `development@support.mons.shop`. They contain
the drop, item, delivery, receiver, operation, timestamps, safe error code summary,
and recorded transaction signature. Claim codes, credential-bearing document
paths, signed transactions, raw exceptions, and shipping details are excluded.

Publication retains the existing ten-minute lease, four attempts, and six-hour
retry window. The saved job and provider idempotency key are immutable across
retries. These are email publication retries, not additional receipt delivery
attempts. `queued` means Queue acceptance; `notification_email_sent` with a Resend
message ID confirms provider acceptance. Inspect Resend delivery events for final
mailbox delivery, and inspect the notification DLQ for exhausted queue retries.

`npm run check:commerce-d1` validates failure-outbox rows and reports their states.
Scheduled logs use `receiptClaimNotifications`; they never include claim codes.
Recover a legacy failure through the existing claim UI/API using its original
code and stored recipient, preserving its request UUID across transport retries.
Verify the final claim and order mirrors, transaction finalization, consumed pack
receipt, and each expected recipient-owned receipt before considering it resolved.

Receipt provider defaults wrap native `fetch` before passing it to provider
objects. Workerd requires the correct receiver for its native function; assigning
bare `fetch` as an object property caused reconciliation to fail before network
I/O. The runtime regression covers the default provider path, including legacy
completed-claim enrichment, without replacing native `fetch` with a Node mock.

## Disable or roll back

Set `STRIPE_RECEIPT_CLAIM_ADMISSION_ENABLED` to `"false"` in `cloud/workers/api/vars.json` and deploy the compatible Worker with `npm run deploy:api`. Keep the Workflow class, binding, status routes, and scheduled recovery deployed until accepted operations settle. Do not roll back to code that resumes synchronous transfer execution for claims already owned by a Workflow. Retain the additive indexes and operation journals. Restore the compatible frontend or disable new starts while investigating; do not reset an operation's recipient or generation manually.

## Validation before deployment

Run `npm run check:api` and the frontend typecheck/client tests. `npm run dry-run:api` bundles and validates the Worker without deploying. Production deployment, admission changes, and real asset transfers are separate operational actions.


The [rollout record](../../releases/receipt-claim-workflow-2026-09-23/README.md)
preserves the completed cutover and deployment snapshots.
