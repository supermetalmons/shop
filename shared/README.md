# Shared domain core

This directory is the canonical home for code and data used by the frontend,
Cloudflare Worker, and repository tools.

## Boundary rules

- Keep modules runtime-neutral: no retired-provider SDKs, Node-only, DOM, React, Solana SDK,
  secret, or environment-variable dependencies.
- Put pure calculations, serialized API contracts, codecs, normalization,
  deployment data, and shared presentation data here.
- Import individual modules directly. Do not add a barrel that could pull
  server-only dependencies into the browser bundle.
- Convert runtime-specific values at the edge. For example, shared codecs
  return bytes; frontend and server adapters may convert those bytes to
  `PublicKey` or `Buffer`.
- Model intentionally different policies with options or edge adapters instead
  of forking the shared implementation.

The directory lives at the repository root so every consumer imports the same
canonical implementation directly.

## Authenticated API contracts

Define each route with [`validatedRoute`](api/validatedRoute.ts) in its
[feature module](api/). Supply the path, a response decoder and an optional
timeout. The default is 20 seconds. The [type-only index](api/contracts.ts)
derives request and result types from each decoder without loading other
features in the browser.

The decoder receives untrusted JSON and the original request. Check the
response shape and any relevant identities, selectors or cursors. Return the
public result on success. Return `null` or throw on failure. The browser
binds [`endpoint(route, message)`](../src/api/endpoint.ts) and uses the
message or error factory for a null result. The client owns HTTP status
transitions, retries and checks that require earlier requests.

Register the path and access policy in the Worker. For Zod request schemas,
[`bindRequestSchema`](../cloud/workers/api/src/authenticatedRequest.ts)
pairs the parsed body with a typed `respond` function. Other handlers call
[`apiResponse`](../cloud/workers/api/src/httpResponse.ts) with the route,
request and success payload. Apply header-dependent compatibility rules
before decoding. Keep error responses in the feature handler. [Stripe
checkout](stripeCheckoutSession.ts) requires HTTPS for hosted sessions
before persisting them. A completed mainnet DMX checkout may return to a
local HTTP storefront. The shared decoder checks the exact success URL
against the requested return URL and the live session ID. When the caller
omits the return URL, the browser supplies the page origin. The Worker
uses the request origin as the same fallback for direct API requests.

Solana checkout reads the collection and mint configuration in one RPC call.
It checks [deployment settings](committedDropConfig.ts) and availability
before creating a Stripe session. Fulfillment reads both accounts again
and applies the same deployment checks before issuing receipts.
Fulfillment retries a collection mismatch only when all other deployment
checks pass. A supply, metadata or payment routing mismatch takes priority.

Read checkouts through the [Stripe repository](../cloud/workers/api/src/stripeCheckout/repository.ts)
on `repository.stripeCheckouts` or `transaction.stripeCheckouts`. Each snapshot
keeps order metadata separate from [lifecycle state](stripeCheckoutState.ts).
Use `state.status` and `state.documentVersion` for decisions. The transaction
applies only the supplied fields and can advance the version without rewriting
unchanged metadata. Generic Commerce reads still combine both rows for callers
that consume the document format.

The [Stripe fulfillment transitions](../cloud/workers/api/src/stripeCheckout/transitions.ts)
use the [webhook rules](stripeWebhook.ts) for paid events and check lease ownership
before a worker completes or releases an attempt. Duplicate events preserve
active leases. Inline retries keep the lease, while queue retries release it.
DMX allocation warnings survive a lease handoff until repair or terminal review.
The [Commerce transaction](../cloud/workers/api/src/stripeCheckout/commerce.ts)
commits terminal checkout changes and notification outbox entries together.

DMX [checkout lookups](api/dmxOrders.ts) and [shipment history](api/profile.ts)
share the [Worker's order projection](../cloud/workers/api/src/dmxStripeOrderProjection.ts).
The guest, network and Stripe session identify an order. Only the fulfilled
checkout's linked delivery can confirm the cards. The Worker checks the buyer,
quantity, card sequence and any stored allocation proof before returning them.
If the delivery has an `offchainOrderHash`, it must match the Stripe session
and payment mode.
Explicit lookups can also query Stripe or return a provisional allocation.
History reads use one guarded Commerce batch per page. The shipment cursor
advances over the original page before filtering. The query checks that each
checkout's document path, ID and drop agree before following its delivery link.
Both records come from the same snapshot, even when the delivery is on another
page. The extra row used to detect another page does not request a checkout.

Compare `revision.checkout` first, then positive `revision.delivery` values
within that checkout version. A dispute with delivery version zero withdraws
the link even if a cached delivery has a higher number. Only a checkout read
started after that dispute can restore a watched order at the same checkout
version. A live allocation preview can change at the same persisted version.
The order's `assignment` is `none`, `provisional`, `confirmed` or `disputed`.
A disputed order contains no cards.

History carries the same pair in `orderRevision` on confirmed shipments.
An owned checkout with a missing or mismatched delivery link reports a
dispute with delivery version zero. Before fulfillment, an indexed lookup
checks for multiple shipments for the same buyer, drop and session, even
across history pages. Conflicting shipments block previews until the
checkout identifies the delivery.

Malformed checkout records are omitted from history individually. Explicit
lookups still reject malformed data, and database failures fail the request.
Continue through empty pages until `nextCursor` is null. Each cursor belongs
to the buyer and the requested network's drop. Requests without a chain ID
use Sepolia. Genuine legacy shipments retain their original shape.
A Stripe shipment that loses its session ID stays hidden. The Worker
checks for the original session field, fulfillment mode, allocation proof
and offchain order hash before treating a row as legacy.

Exercise new endpoints with a local Worker response in
[`tests/integration/`](../tests/integration/). Both release checks run these
tests. The Worker retains the [Mi Note preorder protocol](api/preorders.ts)
for existing API clients. Keep all five routes out of the storefront bundle.

### Ethereum API contracts

Use [`ethereumRoute`](api/ethereumRoute.ts) for each Ethereum endpoint. Each
contract supplies the method, path, 30-second browser timeout and response
decoder. The [111K Worker registry](../cloud/workers/api/src/ethereumRouteDefinitions.ts)
derives allowed methods from the [public](api/ethereumPublic.ts),
[profile](api/ethereumProfile.ts), [commerce](api/ethereumCommerce.ts) and
[reveal](api/ethereumReveal.ts) contracts and assigns access policy by path.
GET and POST on `/ethereum/addresses` have different decoders. The two GET
contracts for config cover the configured storefront and an explicitly selected
collection.

For public requests with explicit collection selectors, set `scoped: true` in
the decoder context and pass the expected chain, contract and any known drop
and deployment IDs. The [public contracts](api/ethereumPublic.ts) require
the complete identity even on an empty page or a pending confirmation.
Catalog revisions can advance. The configured storefront also accepts the
legacy responses described in the [public API guide](../scripts/docs/111k_public_api.md).

Pass the validated request and relevant context to
[`validatedResult`](../cloud/workers/api/src/httpResponse.ts) before returning a
Worker success. The [browser transport](../src/ethereum/request.ts) sends only
the specified query and body. Its decoder can also check the expected wallet,
collection or callback. Keep checks against earlier operations, such as matching
an event to a saved wallet request, in the browser. Checkout and reveal retain
their own error messages and retry handling.

The other storefronts register their contracts in their own Worker handlers.
Use [`apiResponse`](../cloud/workers/api/src/httpResponse.ts) to validate and
serialize a successful response in one step.

- [DMX sales](api/dmxSale.ts) select routes by chain. The Worker always
  returns a block hash for inventory. The browser can read older pages without
  a hash and restarts when the snapshot changes. A hidden storefront returns
  a closed sale configuration even on the discount path. Only a matching
  wallet quote can supply a discount.
- [DMX redemptions](api/dmxRedemption.ts) and [pre111k reservations](api/pre111k.ts)
  check prepared transactions against the original request. The browser
  checks again before sending with the current wallet, expiry and purchase terms.
- [Tarot and passkey claims](api/tarot.ts) share card and operation checks.
  The [Tarot client](../src/ethereum/tarotApi.ts) owns credential handling,
  claim headers and retry rules. Pass verification context separately from
  the request body.
- [Passkey sign-in and registration](api/passkeyAuth.ts) check WebAuthn
  options and bind the session to the requested network, credential and wallet.
  The Worker sets the session cookie. The browser runs the WebAuthn ceremony.
- [Passkey wallet contracts](api/passkeyWallet.ts) check inventory cursors,
  open transfers and the signing challenge. Submission and polling use the
  same operation ID and recovery rules. A failed attempt stays under observation
  until the Safe nonce is consumed or the private approval is closed.
  The [wallet client](../src/passkeys/client.ts) handles retries and checks
  that the active collection stays the same across inventory pages.
- [Browser sessions](api/browserSession.ts) share a decoder for anonymous and
  DMX guest session metadata. Each session retains its own cookie and storage key.

Exercise both sides with the [local Worker fixture](../tests/helpers/ethereumApiWorker.ts).
The [route coverage test](../tests/integration/ethereumPublicApiContracts.test.ts)
compares 111K paths and methods with the published API. The
[Worker registry tests](../cloud/workers/api/test/workerRoutes.test.ts) cover
DMX, pre111k, Tarot and all 15 passkey actions. The
[passkey integration test](../tests/integration/passkeyApiContracts.test.ts)
exercises Worker dispatch and browser recovery together using an in-memory
database and a simulated sponsor.

### Delivery identity

Shipment history, shipment presence, recovery, pack status and retries in the
ready-to-ship and shipped notification outboxes use the
[same delivery identity checks](../cloud/workers/api/src/deliveryOrderIdentity.ts).
The Commerce key and path must agree on the drop and delivery. A missing or null
stored delivery ID inherits the path ID. A supplied ID must match as a positive
safe integer or its decimal spelling after trimming whitespace. Conflicting
drop IDs and malformed delivery IDs exclude the order from these operations.

Receipt recovery also requires the drop segment of the document path to match
a configured Solana drop ID exactly. It skips unknown and mixed-case paths
before probing or leasing an order. The wallet summary counts all processing
orders in `remainingProcessing`. Only eligible identities contribute to
`nextCheckAt`, so the deadline can be null even when the count is positive.

The [wallet summary](../cloud/workers/api/src/commerceQueries.ts) reads the
validated delivery ID and positive, finite order creation time from the
[owner/status index](../cloud/workers/api/commerce-migrations/0062_delivery_recovery_inputs.sql).
For prepared orders, an explicit probe time takes precedence. If the order
has no usable creation time, the fallback is the current time. Exhausted
probes never contribute a deadline. The recovery journal's own creation
time is independent. Keep the [audit](../scripts/shared/commerceRowValidation.ts)
and migration parity tests in sync with any changes to these rules.

Ready-to-ship and shipped email retries check the idempotency key and any saved
email's drop and delivery IDs against the parent order before publication.
[Stripe checkout retries](../cloud/workers/api/src/stripeCheckout/notificationOutbox.ts)
validate saved notification jobs against the checkout without reloading the
delivery order. Staff fulfillment retains its separate legacy ID handling.

### Fulfillment reads

The [fulfillment product registry](fulfillmentProducts.ts) combines Solana
deployments with the Ethereum products. Product kind selects the packing
export format. Each product also specifies **All drops** membership, claim
codes, buyer notifications and ShipStation settings. A null `shipStation`
disables labels. For enabled products, the customs family and units per
box determine the declaration. [Staff access](fulfillmentAccess.ts) and
individual order restrictions still apply.

Solana exports include eligible box and card codes. DMX exports use original
card numbers and omit codes. 111K exports use crate receipt links and
preserve the artwork and relic numbers. The [Ethereum protocol](ethereum/protocol.ts)
defines the receipt range for both link generation and route validation.

Staff clients send the selected `visibility` and `includeUndated: true` to
`/fulfillment/orders` for scrolling and complete exports. The Worker applies
the [filter](fulfillmentOrderVisibility.ts) before the page limit, address
decryption, chargeback checks and notification lookups. The [response
decoder](fulfillmentOrders.ts) checks each order against the selected drops
and visibility, validates nested items and rejects non-advancing cursors.

Send `dropId` for one drop or `dropIds` for 2–20 distinct drops. The latter
requires both `visibility` and `includeUndated: true`. The Worker verifies
access to every drop before reading orders. D1 merges the selected ranges
before applying one page limit, sorting by processing seconds, nanoseconds
and full document path in descending order. Undated orders come last.
Multi-drop cursors include `dropId` alongside `processedAt` and `id` so the
path breaks ties even when two drops have the same delivery ID. Only
`nextCursor: null` finishes a complete read.

On single-drop reads, omitting `visibility` preserves the legacy list including IRL redemptions.
Explicit `all` excludes those redemptions. Older clients can omit
`includeUndated` and retain their original cursor behavior. Missing
`relics` default to an empty list.

The staff-only `/fulfillment/duplicate-figures` route requires access to
`little_swag_boxes`. One indexed read projects figure and box references
from all ready non-IRL orders in that drop, including shipped and undated
orders. The [Worker](../cloud/workers/api/src/fulfillmentDuplicates.ts)
groups the figures by media ID and returns only representative figure IDs,
media IDs and duplicate counts. It does not load addresses or notification
records.

The manual review badge reads `/fulfillment/manual-review-count` with
`dropIds` for 1–20 distinct drops. The Worker verifies access to every drop
before counting distinct reviewable Stripe sessions per drop in D1.
The response echoes the selected drops and gives their combined `count`.
Opening the menu calls `/fulfillment/manual-review-checkouts` with the same
selection. The single-drop `dropId` form remains supported. The default
page covers 25 records across all selected drops, newest first. Ties sort
by ascending drop ID, then descending session ID and document path. The
Worker requests Stripe details for the page only, using each drop's payment
mode and the operator's address permissions. Continue past empty filtered
pages while `nextCursor` is present.

Use `npm run deploy:both` to publish the API first. Older storefronts can
still send `dropId`. The [current storefront](../src/fulfillment/useFulfillmentManualReview.ts)
requires the count route and combined pagination. Keep both available
when rolling back the API. A failed read leaves earlier pages visible
and offers a retry at the same cursor.

Migration [0059](../cloud/workers/api/commerce-migrations/0059_fulfillment_visibility.sql)
adds a virtual visibility column and a partial index on ready delivery
orders. The first rollout requires the full Commerce audit and API-first
publication. The audit checks for ready documents that resolve to the same
delivery ID within a supported fulfillment drop, including legacy numeric spellings. Such rows
could otherwise show up under conflicting filters. Older Workers reject
the new request fields.

### Fulfillment tracking

Staff clients send `X-Mons-Order-Tracking: 2` when listing orders, saving
status or working with ShipStation. The Worker returns the Commerce document
version as `fulfillmentTrackingVersion` alongside the tracking code from that
same read or committed write. A write response uses `null` for an empty code.
The order list omits an empty code. The client compares versions within one
order and applies the newest tracking value independently of the returned
status or label.

Use [`staffOrderTracking`](fulfillmentOrderTracking.ts) for staff order lists,
write responses and pending label or rate checks. It derives visible tracking
and the linked label from one order snapshot. If an unlinked order still
has a conflicting label, staff controls follow the stored label's eligibility
rules, even when a terminal ID already hides its tracking. Buyer history and
shipment emails use `readOrderTracking(order).canShowToBuyer(value)`.

Older tabs retain their existing response shapes. During a rollout a response
without a version may represent a later write. The UI waits for a status save
to settle before enabling label operations on that order, even if the editor
closes. [Client tracking updates](../src/fulfillment/orderTracking.ts) handle
unversioned replies and keep the highest observed version. If an older
Worker returns the same link after a staff member selects **Use carrier
link**, the editor keeps any saved status and asks them to retry. If they
close the editor and switch order filters during the save, the retry warning
appears on the order list. Only a versioned save confirms that change of
ownership when the URL stays the same.

The [Worker tracking rules](../cloud/workers/api/src/shipstation/tracking.ts)
write private `fulfillmentTrackingOwnership` in the same transaction as the
status or label update. The record stores the mode, tracking code, status and
the ID of the label that received a number. If an older Worker changes the
tracking code, the next update infers ownership from the current order.
An unchanged manual code stays manual across label and status changes.
Undoing an edit or changing only whitespace preserves that choice.
Both a voided status and an entry in `shipstation.voidedLabelIds` retire
the label. Staff can still see an existing manual choice, but buyer
history and emails suppress retired tracking regardless of ownership.
On orders without ownership metadata, a matching carrier URL is treated
as automatic. A new edit that selects a retired number or URL returns
HTTP 409 so staff can choose another link.

When verified tracking changes, the Worker keeps the label ID, number
and carrier details needed to recognize the previous link in the private
`fulfillmentLabelTracking` field. This includes the original purchase
response, other verified active candidates, and carrier details received
before a number arrives. A confirmed void retires those values even
after a replacement is adopted. A current label can establish its
own number and usable tracking URL again. A void can use a prior partial
observation for that label if there is one distinct compatible result.
Carrier and service codes are compared case-insensitively. The service
can distinguish a GlobalPost link from a USPS link even when the carrier
and number are known. Buyer history, edits and
email use the same eligibility rule. They never guess links by pairing
old fragments with one another.

| Mode | When the provider changes tracking |
| --- | --- |
| `automatic` | Follow the active label. Removing stale tracking during shipment correction leaves automatic updates enabled. |
| `manual` | Preserve the staff value even if a later number happens to match it. **Use carrier link** and **Save** restore automatic updates even when the URL stays the same. |
| `cleared` | Keep tracking empty for the same numbered label while Shipped, including temporary gaps in provider data. |

A first number or replacement label can populate empty tracking. A service
change without a fresh number clears automatic tracking. Leaving
Shipped resets a clear. A known conflict between the shipment and label
prevents publishing that label's tracking to a buyer.

### ShipStation reconciliation

The [purchase handler](../cloud/workers/api/src/shipstation/purchase.ts)
owns provider calls. Stores pass a [named command](../cloud/workers/api/src/shipstation/orderTransitions.ts)
and its inputs to `mutateDeliveryOrder`. Inside the Commerce transaction,
the command handler checks the current order and returns the result,
any order changes and any email decision it needs. A conflict reruns the
handler against the latest order. Provider calls stay outside the retry loop.

Keep each guard with the changes it authorizes. The
[shipment](../cloud/workers/api/src/shipstation/shipmentTransitions.ts)
and [rate](../cloud/workers/api/src/shipstation/rateTransitions.ts) handlers
check claim ownership before linking a shipment or saving quotes.
[Postage submission](../cloud/workers/api/src/shipstation/purchaseTransitions.ts)
requires a live preparation for the same attempt and a current quote.
Stale cleanup leaves a newer claim intact.

The [email decision](../cloud/workers/api/src/shipstation/shipmentEmail.ts)
requests an order preview only when it needs to check tracking or buyer
eligibility. A confirmed void can retire
tracking during another review. Only the matching review can release
its active hold. The [transaction](../cloud/workers/api/src/fulfillmentStorePersistence.ts)
commits the order and any outbox cancellation together, then reports
tracking from the final order version. Only a staff status change can
schedule a new shipment email.

The [state model](../cloud/workers/api/src/shipstation/purchaseState.ts)
distinguishes what this Worker knows about dispatch from what a later
request can prove from the saved claim.

| Local phase | If the operation stops |
| --- | --- |
| Checking | No claim write was attempted. Recheck the order before offering a quote retry. |
| Claiming | No postage request was sent. Clean up only the matching attempt, even if the submission write lost its acknowledgment. |
| Submitted | Release on a definite provider rejection. Otherwise reconcile without sending another purchase. |
| Accepted | Verify the returned label on its shipment or preserve the uncertain outcome. Record confirmed voids immediately. |

The [staff workflow](../src/fulfillment/shipStationWorkflow.ts) locks the
selected quote during review and keeps a pending request ID through
uncertain status checks. Changes to the shipment, label, package or
purchase uncertainty invalidate the review. The dialog accepts rates and
clears package edits only when the order accepts the same response.
After staff submit a purchase, a package correction discards the quote
and keeps the request pending. The dialog preserves the corrected package
when it receives a paid label or needs a status check. A definite decline
then requires fresh rates.
Unrelated tracking edits still follow the order version independently.
Cached PDFs and void confirmations belong to one shipment and label.

The [staff dialog](../src/fulfillment/FulfillmentShipStationModal.tsx) renders
the [current step](../src/fulfillment/useShipStationWorkflow.ts) for the order.
Each step exposes the actions staff can take. An uncertain purchase allows
a status check or confirmation of an existing label. Only a reviewed quote
can authorize a new purchase.

[Reconciliation](../cloud/workers/api/src/shipstation/labelReconciliation.ts)
collects provider observations for lookups, rate refreshes, purchases and
recovery. It checks each active candidate by ID before adoption. The
[decision functions](../cloud/workers/api/src/shipstation/labelDiscovery.ts)
evaluate these observations without making network calls or writing data.
The [label transitions](../cloud/workers/api/src/shipstation/labelTransitions.ts)
check the shipment, label and claims again in the transaction that applies
the decision and updates tracking ownership and history.

A listing can block a purchase on an error. Discovery checks each distinct
active candidate by ID, including candidates listed after a valid label.
All scans verify newly listed voids for labels in tracking history.
A staff label lookup also checks other listed voids for a pending shipment
email. Rate and purchase scans select candidates independently of buyer
email and outbox state.
Only a direct response for the correct shipment can supply a replacement
label, tracking number and PDF. Among verified active candidates the newest
provider creation date wins. Label ID breaks ties and orders undated
candidates consistently. A failed check prevents adoption or purchase.
If a scan or adoption fails, the Worker tries to keep directly verified
tracking for the same shipment. This private history write leaves the
current label, quote and purchase claims untouched.
Reprinting an active label can reuse its previously verified tracking.
During an error on the same label and shipment, the private
`retainedVerifiedDetails` flag marks preserved purchase and carrier details.
An error's tracking number is diagnostic only. A later active response must
supply a fresh number before automatic tracking resumes.
An inactive label reported against a different shipment requires
a verified active replacement, unless the provider confirmed the void on
the original shipment.

A confirmed void is terminal. The Worker saves it on the current label or in
`shipstation.voidedLabelIds` before making another provider request. A
concurrent claim on the same shipment can stop the operation with HTTP 409
while the void remains recorded. The current label's provider timestamp
still identifies older errors when its ID is in that list. An active label
retains its verified creation time in the private `providerCreatedAt` field,
including across reprints that omit the date. An approved void uses that
time to advance `shipstation.latestVoidedLabel` for the shipment. Local
observation times never advance it. Later scans can ignore older errors
even when the voided label drops off the list. If saving a confirmed void
fails, the Worker retries that same observation once within the cleanup
deadline. This also applies to a void confirmed on the original shipment
after the order moved to another shipment. A lost acknowledgment can be
resolved from the saved void ID without overwriting a replacement label.

If no active label is verified, the Worker compares other errors with the
later of the current error's creation time and the latest verified void's
creation time. The Worker saves the provider's error timestamp privately
as `errorCreatedAt` for later partial listings. If one endpoint reports a
whole second and another supplies milliseconds within that second for the
same label, the Worker keeps the finer timestamp. Both purchase scans do
this for every competing error before deciding which errors are older.
Before ordering errors, the Worker combines duplicate observations of each
label. Incompatible provider dates for a checked or competing error
require staff review before either scan can clear a purchase. Checking
the label again preserves the saved date while the conflict persists.
When a listed active label resolves to an error, only its timestamp can
refine the direct lookup. The lookup supplies the status and tracking.
Local observation times never establish error order. A void seen only in a
listing cannot dismiss an error, regardless of its date or position in the
list. Both scans require a saved or directly verified void for that cutoff.

For errors with equal creation times, the Worker keeps the IDs and tracking
numbers seen together in the private `errorPeers` field. Reordered or
partial lists keep the checked error stable. A known peer can reuse its
saved tie time when a later response omits milliseconds. An omitted number
leaves a known peer unchanged. A new ID or a different number requires
another check. If a whole-second timestamp could conceal a newer error
within that second, or the provider returns conflicting tracking numbers,
the Worker returns HTTP 409 for staff review. A verified active label takes
precedence. An error can become retryable only after a direct lookup and
confirmation that the shipment is pending.

The Worker combines stored and verified label details to identify obsolete
tracking and cancel stale email retries. A shipment correction that keeps
the same carrier link preserves manual ownership and pending mail. A change
of carrier can retire an old link even when the number stays the same.
Before the first email is prepared, the Worker checks the current tracking
URL. Once the email is saved, retries use its original URL, even after a
staff edit. Discovery records confirmed voids immediately. It pauses
pending mail while it verifies replacements, keeping the job ID, review
ID, expiry and any affected URL privately in `fulfillmentShippedLabel`.
A concurrent lookup cannot release another review's hold. Renewing the
hold for the same job preserves the retired URL. An explicit void saves
the void and reconciles the pending job in one transaction.

Only a manual transition to Shipped can authorize mail. The publisher
checks committed tracking and the order version before handing the job
to the queue. A provider lookup in progress cannot prevent a new email
from being queued before its result is recorded.

The shipped outbox entry freezes `trackingUrl` alongside the rendered
payload. Retries use the original URL even after a staff edit. Only older
payloads without that field require the original `Tracking:` line. The URL
stays out of the queue's log context and is removed with the saved payload.

The final decision uses the verified shipment state. Only a linked,
active replacement with the same usable carrier URL can authorize an
email with a retired link. A matching number on an untrackable label
cannot do so. If discovery is interrupted, the hold expires after two
minutes and the scheduler checks the recorded voids before sending.
A publisher that pauses before sending releases its unused attempt.
Reconfirming an unchanged void preserves fresh quotes.

Only the request holding a live purchase claim can resolve it. For up to
two minutes, concurrent lookups and rate refreshes return the saved state
with `purchaseUnknown` and skip provider calls. Other purchase and void
requests receive HTTP 409.

After **Check label status** allows a retry on an errored label, the
dialog remembers its shipment ID, label ID and tracking number, including
the absence of a number. A change to any of them invalidates the check
and the quote, even if another tab refreshed the same rate and price.
Staff must check the label again, get fresh rates and confirm the purchase.
Editing the buyer's tracking link does not change this approval.

The purchase request includes `reviewedError` only for these retries.
It contains `shipmentId`, `labelId` and, when present, `trackingNumber`.
The Worker compares those fields with the order when claiming the quote
and again before requesting postage. Missing or stale approval blocks
a new charge with HTTP 409 and `check-status`. Previously purchased labels
can still be recovered. Publish the API first. Staff using an older tab
must reload the storefront before retrying an errored label.

The label purchase route returns `error.details` with
`kind: "shipstation-label-purchase"` for purchase conflicts and provider
rate limits. The staff client uses the action to decide what to do next.
Error messages are for display only.

| Action | Staff workflow |
| --- | --- |
| `check-status` | Discard the quote, keep the pending request ID and block another purchase until a label check resolves the uncertainty. |
| `refresh-rates` | Discard the quote and request ID. Get fresh rates and review the new price. |
| `review` | Keep the quote available. Only another explicit confirmation sends a new request with a fresh ID. |

Both purchase scans use the most restrictive action across all observed
lookup failures. A status check takes priority over refreshing rates,
and both take priority over keeping the quote. If a stored label is
missing, a verified replacement can still be adopted. If replacement
discovery fails, staff must check status. This also applies when the
Worker lacks the ShipStation API key.

A rate limit stops further provider lookups and normally returns HTTP
429. If the order reread finds a conflicting shipment, an active label
or an unresolved purchase, the Worker can return HTTP 409 with
`check-status` instead. A verified active label requires a status
check even when the label was never saved.

Before keeping the quote, the Worker checks the shipment, rate ID, total,
and dates against the current day at the shipping origin. It rereads the
order after a failed initial lookup. For a definite rejection after
claiming the purchase, it uses the quote from the cleanup transaction
and checks the available provider rate and shipment dates. This includes
the shipment date observed while checking a previous label error.

The Worker checks the selected rate's identity, validity, price and
ship date on both successful and failed provider responses. A failed
response can invalidate a quote but can never authorize a purchase.
Supplied account and service identifiers must be nonempty strings.
Ship dates must be valid ISO dates or timestamps. The Worker compares
the calendar day as supplied, without shifting it to UTC.
At least one of the response or its nested `rate` object must supply a
complete quote. The carrier account, service and each charge must agree
wherever they appear, even when two different sets of charges have the
same total. Either object can mark a service as untrackable.
The same checks apply to each quote when requesting or polling rates.
The Worker excludes quotes with inconsistent charges, provider errors
or rate IDs longer than the purchase limit of 64 characters. Purchase
checks the full list of saved quotes.

When a pending shipment has a malformed date, staff can still check
label status and refresh rates. A refresh remembers a malformed date
observed while checking a previous label error, even if the next read
omits the date. Before correcting the date, the Worker discards the old
pending rate request under its refresh claim. This prevents a retry from
resuming that request if the correction is interrupted.

Refresh sets the ship date to the current day at the shipping origin
and requests fresh quotes. If the update omits the date during a repair,
the Worker reads the shipment once to confirm the correction. A missing,
malformed or past date on that read blocks quotes. If either the update
or the confirmation reports multiple packages, the Worker stops before
requesting rates.

Empty or malformed provider rejections require a status check during
label discovery, rate lookup, shipment lookup and postage submission.
This includes truncated JSON, malformed error lists and non-boolean
error flags. A valid JSON object with no errors can still report a
plain rate limit.
Cleanup still uses valid expiry and price information from the response.
When a generic provider message reports both insufficient funds and an
expired rate, the expiry still invalidates the quote.

The Worker records the shipment date before checking whether the shipment is
still pending. A status check can take priority while cleanup still
removes a stale quote. A later lookup failure or client disconnect
preserves any rate rejection already observed during the scan.

After a definite failure, only the attempt that owns the claim can
remove the rejected quote. Cleanup matches the shipment, rate ID and
total, keeping other rates available.

A replay with a missing quote requires fresh rates. If a
previously failed request ID still has a valid quote, the Worker
requires a status check. An ordinary decline can be retried with a
fresh request ID after staff confirm the purchase again.

A lost reply, malformed purchase response or unrecognized HTTP 409 or 429
requires a status check. This includes older Workers that omit the
recovery action. A plain rate limit with an explicit `review` action
keeps the quote available.
The client can keep a quote when the transport explicitly reports a
failure before sending the request. Missing callbacks leave the outcome
uncertain.

Each purchase attempt has a server-generated `attemptId` in addition to
the client's request ID. The Worker saves the claim in the `preparing`
phase, verifies the rate and searches again for a label. Immediately
before requesting postage, it rechecks ownership, shipment, lease, quote
and dates in the transaction that changes the phase to `submitting`.
Only a successful commit allows the request to leave the Worker.

An attempt that knows it has yet to send the request can release its own
claim even if a database acknowledgment was lost. If cleanup also fails,
the next status check, rate refresh or purchase can release an expired
`preparing` claim with the original attempt ID. A superseded attempt
cannot submit or release its replacement, even with the same client
request ID. Expired `submitting` claims and older claims without a
phase remain subject to purchase reconciliation.

During a rollout the previous Worker can change an expired `preparing`
claim to `unknown` and remove its quotes. The new Worker releases this
specific case only if the original attempt, rate, amount and staff details
are intact, the older status check happened after expiry, and there is no
accepted label or conflicting purchase evidence. Staff must refresh rates
before trying again. A stale manual confirmation cannot override the check.

If the first write after a successful purchase fails, recovery looks up
the purchased ID directly and verifies its shipment before returning the
label. If verification fails, the Worker tries to save the purchase details without
the PDF in the private `shipstation.labelPurchase.acceptedLabel` field.
Lookups, rate requests and purchase retries keep checking that ID. A
verified active result restores the purchase. When recovering a saved
purchase, only a fresh lookup can supply tracking. A number in the saved
purchase may have become obsolete during a provider error.

If ShipStation never returned an ID or every write failed after charging,
the order stays blocked even after the two-minute claim expires. The Worker
can check a previously stored label for a void or error. It skips shipment
discovery because a single active label or matching rate cannot identify
the purchase.

In fulfillment, select **Check purchase status**. When the Worker has no
saved purchase ID, it marks an expired claim `unknown` and offers staff
confirmation. Verify the charge and shipment in ShipStation, paste the
exact label ID, then select **Confirm existing label**. This action only
looks up the submitted ID. It never requests postage. Leave the purchase
blocked if the charge or label cannot be verified.

The Worker requires an active outbound label on the same shipment and
rejects conflicting rate IDs. The submitted order version must match both
before lookup and at commit. If the order changed, check its status again.
Explicit label confirmation requires `X-Mons-Order-Tracking: 2`. Without it,
the Worker returns HTTP 400 before checking the provider or updating the
order. Older clients can still look up labels. A void observed during
manual confirmation retires that ID and keeps the purchase blocked.

If the provider confirms a void for the known purchased ID, the Worker
keeps that ID and its voided status in `acceptedLabel`. If the purchase
itself returns a voided label, the void and unknown outcome are recorded
in one transaction. It skips further discovery on that request so a stale
listing cannot revive the ID.
A later check must verify a different active label to resolve the purchase.
Refreshing a quote or changing the request ID cannot authorize another
purchase while that uncertainty remains.
