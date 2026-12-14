# DMX V3 discounted mint and mainnet migration

**Design · 13 December 2026.** Keep the existing DMX NFT collection. Deploy
a closed sale controller, verify it alongside V2, then hand over only the
remaining public inventory. Schedule a pause for **new purchases**. Existing
holders should be able to claim, view, transfer and redeem cards, recover a
purchase and track delivery throughout the change.

The [implemented runbook](./V3.md) combines steps 3–7 of the proposed
switch into two on-chain transactions with pre-staged application reads.
It checks canonical inclusion with three successors before import and
verifies both finalized receipts afterwards.

## Decisions and proposed defaults

| Decision | Behavior |
| --- | --- |
| Discount scope | ETH mints only. Keep walletless Stripe checkout, USD pricing, tax, shipping and fulfillment unchanged. |
| Overlapping lists | One allowance per wallet across all tiers. Show the lowest eligible price first. A wallet on two lists gets no extra allowance. |
| Live edits | The controller owner can add, update, disable and re-enable tiers, replace eligibility lists, change prices and adjust limits while the public mint stays open. |
| Inventory | Regular ETH, discounted ETH and paid Stripe allocations all draw from the same remaining pool. A tier cap reserves no cards. |
| Proposed starting policy | One discounted card per wallet, one tier per transaction, up to eight configurable tier slots. Keep the 15-card transaction maximum. The slot count is a design choice to bound reads and validation. |

Keep the current public price at handoff unless a price change is separately
approved. Choose the actual lists, ETH prices, tier caps and overall cap before
enabling discounts. No new controller deployment is needed to change these
terms later.

**Example only.** At a public price of 0.13 ETH, a wallet on lists priced at
0.09 and 0.065 ETH sees 0.065 ETH first. With a shared allowance of one,
buying one at either price exhausts both offers. If the cheaper tier sells
out first, the wallet can review the 0.09 ETH offer. Replacing either list
doesn't give a past buyer another discount.

## 1. Contract and operator controls

Build `DMXSaleControllerV3` from the reviewed
[V2 behavior](../../onchain/ethereum/src/DMXSaleControllerV2.sol). Use the
[111k discounted mint](../../onchain/ethereum/src/NFT111K.sol#L296) as the
model for proof checks, exact payment and cumulative usage.

| Proposed interface | Contract behavior |
| --- | --- |
| `buy(quantity)`, `PRICE()`, `setPrice(wei)` | Preserve the regular purchase ABI and exact payment. Enforce a positive, multiplication-safe public price. |
| `setTier(id, root, unitPriceWei, cap, enabled)` | Create or edit a stable slot. Enabled tiers require a nonzero root, a positive price below the public price and a valid lifetime card cap. Use explicit wei prices so a public price edit cannot silently reprice tiers. |
| `setDiscountLimits(walletAllowance, totalCap)`, `setDiscountsPaused(paused)` | Adjust the shared lifetime allowance and the aggregate discounted-card ceiling. Pause discounts independently of regular purchases, claims and redemptions. |
| `configure(expectedRevision, changes)` | Apply multiple owner edits in one transaction. The operator tool uses this entry point even for a single change to reject a stale plan. |
| `buyDiscounted(quantity, tierId, expectedRevision, proof)` | Check sale, quantity, stock, revision, tier, sender proof, wallet allowance, tier cap, overall cap and exact payment. Draw and deliver like a regular purchase. |
| Tier, wallet and sale reads | Return current terms, revision, each tier's usage, total usage and `discountUsed(wallet)`. Expose the initial V3 inventory count and digest for reconciliation. |

- Keep owner controls separate from the Stripe allocator. Preserve V2's
  two-step ownership, collection administration, renderer, metadata, signer,
  pause, redemption configuration, proceeds and receipt-release functions.
  Keep `ownedCards` usable across all 777 original cards.
- Keep counters separate from mutable settings. Count **cards**, including in
  batches. A discount increments the shared wallet, tier and global counters
  together. Regular purchases, allocations, claims, transfers and burns leave
  those counters unchanged. Disable a tier to retire it. Reusing its slot
  preserves usage. Reject tier and global caps below usage. Lowering the wallet
  allowance floors remaining entitlement at zero. Raising it grants only
  the difference after historic usage.
- Validate the final set of enabled prices against the public price. Support
  an atomic batch update for coordinated changes. Increment a monotonic
  pricing revision on every terms edit, including disable and re-enable.
  Purchases consume limits without changing that revision. Check live limits
  again during execution. A stale discount transaction reverts without
  switching tiers or charging the regular price.
- Bind each Merkle leaf to `(uint256 chainId, address controller, uint256 tierId, address buyer)`
  with the [OpenZeppelin standard double hash](https://github.com/OpenZeppelin/merkle-tree#standard-merkle-trees).
  Verify the caller's address, including smart wallets. Keep prices and limits
  outside the leaf so an ordinary edit needs no new proofs. Use separate DMX
  proofs from [111k's address-only lists](../../shared/ethereum/discounts.ts).
- Use one internal purchase path for both ETH methods. Keep the existing
  controller-to-buyer transfers, paired NFC receipt custody and exactly one
  `CardsPurchased` per purchase. Emit a discount event adjacent to it with
  buyer, tier, revision, quantity, price and the hash of the same ordered
  card IDs. Emit events for configuration changes.
  Preserve V2's idempotent allocation methods and `PaidOrderAllocated`.

### Routine changes after launch

Provide a versioned operator tool with read, preview, apply and verify steps.
Show the active controller, current and proposed terms, overlap counts, usage,
remaining budgets, estimated fees and any newly eligible wallets in a private
preview. Freeze the target chain, controller, revision, change set and fee
ceiling. Simulate, use the existing administrator signing flow and verify the
finalized event and state before marking the update complete.

| Change | Work required |
| --- | --- |
| Edit price, allowance, cap or enabled status | One owner update, then refresh reads. No proof rebuild or application release. |
| Add a tier or change membership | Normalize and deduplicate addresses, build the tree and verify all proofs. Stage an immutable proof dataset keyed by network, controller, tier and root. Check availability before changing the root on-chain. |
| Correct a mistake | Disable that tier or pause discounts, then publish corrected settings or restore a previous root at a new revision. Preserve all counters and completed purchases. |

Keep older datasets available for historical verification. Serve the matching
wallet proofs from a versioned store so membership changes don't require
rebuilding the shop. Hold source lists and private reports under
`.operations/`. Publish only intended configuration, counts and digests.

## 2. Keep the storefront and existing orders working

**Quotes.** Keep [sale config](../../cloud/workers/api/src/dmxSaleState.ts)
global. Add a separate wallet quote that reads terms, usage and remaining
supply at one canonical block. Verify each proof against its active root.
For an eligible wallet the maximum quantity for a tier is the smallest of
the shared allowance left, tier capacity left, global capacity left, stock
and 15. Account for locally pending discount requests without double counting
confirmed purchases.

Keep the Mint label and regular ETH total visible while checking the wallet
in the background. When a discount applies, show the cheapest valid total
for the selected quantity beside the crossed-out regular total on the same
button. Break ties by tier ID. Use the quantity slider to change the order
and apply one price to the whole batch. Retry failed checks on Mint without
assuming the wallet is ineligible.

The shop compares all applicable offers. The contract enforces the chosen
offer and shared limits. A proof for one tier cannot establish that the buyer
is absent from a cheaper list. The contract still accepts public-price
purchases through `buy`.

Recheck the chain, controller, wallet, quantity, price, revision, proof and
limits before requesting a signature. Require buyer review if the quote
changes, including after connecting from a cached page. Invalidate stale
quotes on edits, wallet switches and purchases. Preserve the independent
Stripe button and amount. Update [the sale page](../../src/ethereum/DmxSalePage.tsx),
[intent handling](../../src/ethereum/DmxSaleRuntime.tsx) and the shared quote types.

**Wallet recovery.** Keep V2 and V3 journals keyed by their original chain,
collection, controller and wallet. Search both, including after a switch or
while sales are paused. Use the issuing controller's logs for recovery and
the collection's current ownership for a single inventory view. Preserve old
`buy(uint256)` records, original prices, receipt ordinals and cancellation
handling. Extend [purchase matching](../../src/ethereum/dmxSale.ts) and
[journal binding](../../src/ethereum/dmxPurchaseJournal.ts) to retain exact
calldata, value, tier and revision through submission, hash binding,
replacement and manual recovery. Match a discounted delivery to its discount
event even in a smart-wallet batch. Recovery never submits a new purchase.

**Stripe continuity.** Keep the same drop, guest identities and
`dmx-stripe:1` allocator journal and nonce stream. Register both controllers
with their original deployment blocks, hashes and verified runtime identities.
Only the active controller accepts new orders. Resolve old checkouts,
payments, logs and proof retries from the stored controller and amount.
[Order IDs include the controller](../../cloud/workers/api/src/dmxStripeAllocation.ts).
Never regenerate a V2 order as a V3 order or copy its allocations into V3.

- Fix [checkout replay](../../cloud/workers/api/src/dmxCheckoutAdmission.ts)
  to recover completed V2 sessions after the switch. Prevent a retry from
  creating a second checkout. Use the original controller's start block in
  [allocation recovery](../../cloud/workers/api/src/dmxStripeAllocationChain.ts).
  After handoff allow V2 proof reads and idempotent completion only.
- Preserve [existing paid activations](../../cloud/workers/api/src/dmxPaidClaimActivation.ts),
  original credential hashes, NFC links and the 499-card signing fence.
  Continue requiring finalized, matching payment allocation before activating
  any reserved link. All other eligible claims keep working. Keep original
  order history, shipment records, outbox entries and fulfillment keys.
- Keep [claims](../../cloud/workers/api/src/tarotClaimSupport.ts) and
  [redemptions](../dmx-redemption/README.md) on the same collection with
  the same signer, signature domain, deadlines, relayer, fee settings and
  receipt IDs. Preserve pending signatures until normal expiry and let
  existing reconciliation and delivery jobs continue.

## 3. Define exactly what migrates

At [finalized block 26,622,505](https://etherscan.io/block/26622505) on
13 December 2026 at 16:22:47 UTC, the
[V2 controller](https://etherscan.io/address/0x710028a55e9c7170f2ba5b95ddcd73f7a1da9f53#code)
owned the [DMX collection](https://etherscan.io/address/0xe7801065a91aa8e472dffe893dfb29d2c3d4798a#code).
Its sale was open at 0.13 ETH. Both collection pause flags were off.
Read-only checks of the original 499 cards, V2 events, allocation records
and receipt ownership gave this example. **Recompute it after V2 closes.**

| State within the original public pool | Cards | Treatment |
| --- | ---: | --- |
| Issued outside paid allocations | 32 | Exclude permanently, even if redeemed. All 32 paired NFC receipts were held by V2 at this block. |
| Allocated by V2 and still unclaimed | 6 | Exclude and preserve the original paid claim. |
| Allocated by V2 and already claimed | 0 | Exclude once, even when both allocated and issued. |
| Unissued with no V2 allocation | 461 | Eligible for V3 after reconciliation. |

The original [499-card list](../../shared/ethereum/dmxMainnetClaimFence.ts)
is the only candidate set. The other 278 initial cards remain outside the
public sale. For each candidate, check allocation first, then permanent
[collection issuance](../../onchain/ethereum/src/TarotCards.sol#L137).
Current ownership cannot identify burned cards reliably.

```text
allocated = IDs with V2.allocationOrderOf(id) != 0
native    = IDs with collection.issued(id) and no V2 allocation
free      = IDs with no issuance and no V2 allocation
499       = count(allocated) + count(native) + count(free)
```

At one finalized block, require exact matches between those sets and V2
purchase events, allocation events, forward and reverse order mappings,
`allocatedCount()`, Commerce orders, OPS activations and `remaining()`.
Check every free card remains fenced. Stop on any unexplained ID, overlap,
missing payment, empty free pool or inconsistent block hash. An existing
paid claim may move from unclaimed to issued while this runs. It stays in
`allocated` throughout and cannot change `free`.

**Proposed one-time import.** Deploy V3 empty and closed with the collection,
predecessor and original list digest fixed. Expose an owner-only
`initializeFromV2(originalIds, expectedFreeHash)` once. Require V2 closed,
still owning the collection with no pending owner. Validate the sorted unique
original IDs against their pinned digest. Derive the free cards on-chain
using both predicates above. Match the independently frozen sorted free-list
digest and V2 remaining count. Store the initial count and digest, start
V3 allocation and discount counters at zero and provide no refill path.
Block opening before initialization. Before accepting ownership and again
at first opening, require V2 closed with its remaining count unchanged.
Recheck every imported ID against issuance and allocation. V2 can only
remove inventory, so even one intervening draw invalidates the import.
After first opening, use V3's current inventory for reopening checks.

Use `keccak256(abi.encode(uint256[]))` over each sorted list. The original
499-entry digest is
`0x6c03631e04e5eed3ac0cd54840edec9a4aa07c0381f286ca8d3bf6776b509cf9`.
Retain the existing JSON SHA-256 check separately. Rehearse worst-case
import gas before adopting this approach. If it exceeds the live limit,
redesign and repeat the rehearsal before pausing V2.

## 4. Implementation and release sequence

| Phase | Work and exit condition |
| --- | --- |
| A · Contracts and data | Build the controller, proof generator, tier editor and independent inventory reconciler. Match Solidity and TypeScript test vectors. Review every owner function against V2. |
| B · Application compatibility | Build dual-controller history, wallet quotes, Stripe recovery and an independent purchase pause. Validate that claims, inventory, recovery and redemption remain available while purchases are disabled. |
| C · Rehearsal | Run the complete sequence on a fresh mainnet fork with local-only transactions plus Stripe test fixtures. Rehearse interrupted steps, an abort before handoff and recovery after a V3 sale. Pass the acceptance matrix below. |
| D · Prepare V3 | After authorization, deploy V3 closed and verify source, bytecode, administrator, predecessor and collection. Publish the compatible API and frontend with V2 active. Stage proofs against V3's address, set allocator and approved terms, prepare its storefront entry and confirm fee budgets. |
| E · Switch | Follow the gates below with one resumable operation journal. Keep V2 and V3 purchase admission mutually exclusive. |

Adapt the [replacement rehearsal](./REPLACEMENT.md) and
[mainnet release tooling](./MAINNET.md). Add V3-aware versions of controller
build, source verification, pricing, storefront, allocator funding estimates,
redemption checks and release verification. Keep historical V2 scripts and
evidence reproducible. Current closed-sale checks assume all 499 are untouched
and the existing price operation targets a specific previous update.
For V3, use the imported count and initialization block for inventory
comparisons. At deployment V3 has zero stock. Use the actual deployment
block for historical log searches. Expose holder services independently
of whether V3 has recorded its first purchase.

Use `npm run deploy:api` for routine API changes. Use
`npm run deploy:api:full` when persisted Commerce schemas or row semantics
change, or when the repository's migration or inventory rules require it.
Reuse a successful full check within the same unchanged maintenance flow.
The [existing OPS schema](../../cloud/workers/api/ops-migrations/0020_dmx_mainnet_paid_claim_activations.sql)
already records controller identity. Verify this in integration tests before
assuming any database rewrite is needed.

### Mainnet switch gates

1. **Stop new Stripe sessions first.** Block new session creation and
   redirects back to open V2 sessions. Keep completed checkout recovery,
   webhooks, allocation, fulfillment and buyer history working. Wait for
   in-flight requests, including provider sessions created before their
   database write. Let already issued checkout links complete or expire.
   Check both [Stripe session and payment status](https://docs.stripe.com/api/checkout/sessions/object).
   A completed session can still have a payment in progress.
2. **Settle V2 obligations.** Keep V2 open and owning the collection for
   outstanding paid allocations. Reconcile provider sessions, uncertain
   creates, delayed webhooks, queues, allocator jobs, signed transactions
   and nonces. Require zero chargeable or unresolved sessions and every
   paid order finalized, activated and recorded for fulfillment exactly
   once. Physical shipment and the customer's eventual claim can happen
   later. Stop for any unresolved payment or manual review. Repeat after
   a reconciliation cycle. While V2 is open, direct ETH purchases can
   still consume supply. Monitor stock against unresolved orders throughout
   the drain. A visibility toggle or zero gas commitments alone cannot
   establish readiness.
3. **Close only V2 purchases.** Show a purchase maintenance message. Allow
   pending wallet submissions time to settle. Call `V2.setSaleOpen(false)`
   and wait for finality. Purchases executed before closure count. Late
   transactions can revert and still incur gas, so keep failed-transaction
   recovery available. Never pause collection minting or redemptions.
4. **Freeze and import.** Pin the finalized block number and hash. Recheck
   the payment drain, free set, owners, signer, renderer, allocator, flags,
   receipt custody and proceeds. Simulate and finalize the one-time import.
   Confirm equality of both inventory digests and counts. Do not move
   V2 receipts or funds. Retain its administrator and historical release tools.
5. **Transfer ownership directly.** V2 nominates V3 via
   `transferCollectionOwnership(V3)`. Verify the pending owner. V3 calls
   `acceptCollectionOwnership()`. Require finalized V3 ownership, no pending
   owner, both sales closed and unchanged collection settings. Verify a
   holder can still use inventory, claim status and redemption services.
6. **Switch reads while closed.** Update the active controller, deployment
   block and block hash together. Retain V2 historical routing. Confirm
   controller-specific cache and storefront visibility, both wallet journal
   scopes, live pricing, verified proofs, correct stock and allocator
   readiness. Keep the purchase pause independent of visibility. The
   existing hidden storefront returns a null controller.
7. **Open and observe.** Reconcile again and open V3 only after approval.
   Opening allows direct ETH purchases immediately. Verify finalized
   controls, restore storefront purchases and then enable Stripe admission
   after checking its price, signer, funding and fee limits. Reconcile any
   draws during verification. Observe at least one successful five-minute
   [scheduler cycle](./mainnet-observe.mjs). Separately check allocator and
   claim relayer jobs, V2 inactivity, new stock and legacy orders. Publish aggregate
   evidence without customer records, individual assignments or raw logs.

At every step, revalidate the selected chain and runtime, canonical receipts,
current controls, administrator nonce and approved fees. Save signed attempts
before broadcast in one private `.operations/` journal. Resume the same
operation after interruption. Resolve unknown or pending transactions before
changing course. Keep verification read-only.

## 5. Acceptance and recovery

| Test area | Required evidence before opening |
| --- | --- |
| Tier behavior | Overlapping lists, exhausted cheaper tier, shared allowance, partial use, price edits, root rotation, disabled tiers, invalid proofs, concurrent last-slot attempts, failed payments and reverted delivery. No counter resets or silent repricing. |
| Stock | Reconcile the actual mixed V2 pool plus fixtures with paid claims during import, previously redeemed cards, sold-out stock and simultaneous Stripe and ETH requests. One card can leave inventory only once. |
| Existing buyers | Recover V2 purchases after restart, account change, replacement, cancellation and lost wallet response. Exercise regular and discounted V3 purchases batched by a smart wallet. Check inventory and paired receipt ownership on both sides. |
| Claims and delivery | Complete old direct and sponsored claims, a signature issued before handoff, a new paid claim and an unrelated NFC claim. Redeem pre- and post-handoff cards. Verify receipt, order, shipment and notification counts exactly once. |
| Stripe | Exercise session creation during the pause, delayed payment, duplicate webhook, missing V2 receipt, old guest order lookup and new V3 checkout. Preserve original amounts and controller identity through replay. |
| Operations | Check gas for the full 499-card import, opening, maximum purchase and allocation batches. Test stale plans, interrupted signatures, reorgs, desktop/mobile stale tabs and a failed proof service. Rehearse using local transactions and test payments only. |

Extend the Foundry controller suite, Worker payment and claim tests, browser
recovery tests, `npm run test:dmx-ops` and both local sale and redemption
fork rehearsals. After opening, reconcile all 499 cards across both
controllers. Count cards in each group, including those in batch purchases.

```text
499 = V2 native + V2 allocated + V3 native + V3 allocated + V3 remaining
```

Discounted purchases are a subset of native purchases.
Record custody and proceeds separately per controller.

| Failure point | Recovery |
| --- | --- |
| Before acceptance | Keep V2 in control. If nominated, resolve outstanding signatures and cancel the [pending transfer](https://docs.openzeppelin.com/contracts/5.x/api/access#Ownable2Step) through V2 by nominating the zero address. Verify ownership, stock and admission before resuming V2. Discard stale import plans. |
| V3 owns the collection, no V3 obligations | Prefer correcting the closed deployment. A rehearsed reverse nomination and V2 acceptance is possible only after proving no V3 purchases, allocations, live checkouts or pending transactions and an exact inventory match. |
| V3 has accepted purchases or payment obligations | Keep V2 closed. Disable new admissions, reconcile outstanding payments and correct V3 or migrate forward from a fresh snapshot. V2's private pool can include cards already allocated by V3. |
| Discount-only issue | Disable the affected tiers or pause discounts. Keep regular minting, Stripe, claims and redemptions available when their checks pass. |
