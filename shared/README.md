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

Declare each path, request, response and timeout in its feature module under
[`api/`](api/). The default timeout is 20 seconds. The type-only
[`contracts.ts`](api/contracts.ts) index lets TypeScript look up request and
response types by path without loading other features in the browser.

Register the path in the Worker alongside its access policy. Bind its decoder
with [`endpoint`](../src/api/endpoint.ts) in the client feature that uses it.
The transport returns untrusted JSON. The decoder receives that value and the
original request so it can check identities and cursors. A decoder can throw
or return `null` with a caller-supplied error message. Keep workflow retries
and HTTP status transitions in the feature client.

Exercise new endpoints with a local Worker response in
[`tests/integration/`](../tests/integration/). Both release checks run these
tests. The preorder availability, preparation and submission routes remain
available to the Worker. The storefront only uses status and cancellation.

### Fulfillment tracking

Staff clients send `X-Mons-Order-Tracking: 2` when listing orders, saving
status or working with ShipStation. The Worker returns the Commerce document
version as `fulfillmentTrackingVersion` alongside the tracking code from that
same read or committed write. A write response uses `null` for an empty code.
The order list omits an empty code. The client compares versions within one
order and applies the newest tracking value independently of the returned
status or label.

Older tabs retain their existing response shapes. During a rollout a response
without a version may represent a later write. The UI waits for a status save
to settle before enabling label operations on that order, even if the editor
closes. [Client tracking updates](../src/fulfillment/orderTracking.ts) handle
unversioned replies and keep the highest observed version. If an older
Worker returns the same link after a staff member selects **Use carrier
link**, the editor keeps any saved status and asks them to retry. Only a
versioned save confirms that change of ownership when the URL stays the same.

The [Worker tracking rules](../cloud/workers/api/src/shipstation/tracking.ts)
write private `fulfillmentTrackingOwnership` in the same transaction as the
status or label update. The record stores the mode, tracking code, status and
the ID of the label that received a number. If an older Worker changes the
tracking code, the next update infers ownership from the current order.
An unchanged manual code stays manual across label and status changes.
Undoing an edit or changing only whitespace preserves that choice.

| Mode | When the provider changes tracking |
| --- | --- |
| `automatic` | Follow the active label. Removing stale tracking during shipment correction leaves automatic updates enabled. |
| `manual` | Preserve the staff value even if a later number happens to match it. **Use carrier link** and **Save** restore automatic updates even when the URL stays the same. |
| `cleared` | Keep tracking empty for the same numbered label while Shipped, including temporary gaps in provider data. |

A first number or replacement label can populate empty tracking. Leaving
Shipped resets a clear. A known conflict between the shipment and label
prevents publishing that label's tracking to a buyer.

### ShipStation reconciliation

[Reconciliation](../cloud/workers/api/src/shipstation/labelReconciliation.ts)
collects provider observations for lookups, rate refreshes, purchases and
recovery. It checks each active candidate by ID before adoption. The
[decision functions](../cloud/workers/api/src/shipstation/labelDiscovery.ts)
evaluate these observations without making network calls or writing data.
The [label store](../cloud/workers/api/src/shipstation/labelStore.ts) checks
the shipment, label and claims again in the transaction that applies the
decision and updates tracking.

A listing can block a purchase on an error. Only a direct response for the
correct shipment can supply a replacement label, tracking number and PDF.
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
On a void the Worker also checks the tracking in the saved email, even if
staff have already replaced the link on the order. An ordinary tracking
edit keeps the original email payload for retries. Reconfirming an unchanged
void preserves fresh rate quotes.

Only the request holding a live purchase claim can resolve it. For up to
two minutes, concurrent lookups and rate refreshes return the saved state
with `purchaseUnknown` and skip provider calls. Other purchase and void
requests receive HTTP 409.

The purchase path checks for a label again after claiming the quote and
immediately before requesting postage. Before submission, a failed check
can release the claim. After submission, an ambiguous response requires
reconciliation.

If the first write after a successful purchase fails, recovery looks up
the purchased ID directly and verifies its shipment before returning the
label. If verification fails, the Worker tries to save the purchase details without
the PDF in the private `shipstation.labelPurchase.acceptedLabel` field.
Lookups, rate requests and purchase retries keep checking that ID. A
verified active result restores the purchase.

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
The confirmation option is sent only to clients using versioned order
tracking. A void observed during manual confirmation retires that ID and
keeps the purchase blocked.

If the provider confirms a void for the known purchased ID, the Worker
keeps that ID and its voided status in `acceptedLabel`. If the purchase
itself returns a voided label, the void and unknown outcome are recorded
in one transaction. It skips further discovery on that request so a stale
listing cannot revive the ID.
A later check must verify a different active label to resolve the purchase.
Refreshing a quote or changing the request ID cannot authorize another
purchase while that uncertainty remains.
