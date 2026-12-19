# Sepolia controller replacement for paid claims

`DMXSaleControllerV2` adds a paid allocation operator to the existing public sale.
There are no checkout holds. After Stripe confirms payment, the operator calls
`allocatePaidOrder(bytes32,uint256)`. The call draws unissued cards from the same
pool used by `buy(uint256)`, records the order, and removes the cards from public
inventory without minting them. Insufficient supply leaves the paid order for
manual resolution. There is no automatic refund, reassignment, or return to pool.

The same order and quantity returns the original allocation, including after the
sale closes or its pool sells out. A different quantity for that order reverts.
`allocatedCards(bytes32)`, `allocationOrderOf(uint256)`, `allocatedCount()`, and
`PaidOrderAllocated(bytes32,uint256[])` support recovery and reconciliation.
`setAllocationOperator(address)` belongs to the owner; zero disables new operator
calls. The operator has no other administrative authority.

The allocator stores the original fulfillment job with the paid allocation
and schedules a Durable Object alarm. Once the processing lease is released,
the queue can acknowledge the handoff. Activation, terminal failure or a need
for staff attention wakes fulfillment. See [fulfillment recovery](../docs/fulfillment_operations.md#queues-schedules-and-notifications).
Missing original receipts are reconciled against the immutable onchain order,
including fee-replaced transactions. Existing allocations can finish after a
signer rotation, while new signing remains fenced until old transactions settle.

Keep the original `TarotCards` collection, authorization signer, credential
hashes, NFC URLs, and unrelated active credentials. The payment workflow waits
for finalized allocation before reactivating the original credentials for those
cards. A later normal `claim` or `claimTo` mints the card and its paired NFC
receipt to the recipient. Native ETH purchases continue to deliver only cards,
with their receipts held by the controller that processed the purchase.

## Preparation

Implement and test the complete payment, allocation, and credential activation
paths before pausing the sale. Keep Stripe checkout and
the allocation executor disabled until the replacement is verified. This
runbook is Sepolia-only; it does not authorize mainnet changes.

Provision and fund the dedicated Sepolia allocation operator **before** creating
the replacement journal. The allocator must differ from the administrator,
collection, and both controllers. Give the runner only its public address.
The existing NFC claim relayer owns its nonce stream and must not be used by a
separate allocation sender. Preparation rejects that pinned relayer address
before writing the frozen source journal.

```sh
node scripts/dmx-sale/allocator.mjs init
node scripts/dmx-sale/allocator.mjs address
node scripts/dmx-sale/allocator.mjs provision
node scripts/dmx-sale/allocator.mjs fund
```

`init` creates or resumes the encrypted external keystore
`~/.foundry/keystores/mons-shop-dmx-sepolia-allocator`, using the established
administrator Keychain password reference through an unlinked file descriptor.
The private profile in `.operations/dmx-stripe-allocator/profile.json` contains
only the keystore path, password reference, and public address. The Web3 V3
keystore uses scrypt and AES-128-CTR and is checked by `cast wallet address`.

`provision` decrypts the key in memory, pipes it to the Cloudflare CLI's standard
input to set `ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET`, and discards CLI output. `fund` targets
0.02 Sepolia ETH by default, or accepts `--target-balance-wei`. It freezes the
exact transfer, signs through the existing administrator keystore, persists the
signed transaction privately, and waits for confirmation. If finality is still
pending, repeat `fund`; it rechecks the same transaction without sending a
second transfer. An already finalized funded account needs no transfer. Finish
funding before `replacement.mjs prepare` freezes the administrator nonces.

The runner uses the established encrypted
`mons-shop-111k-sepolia-deployer` keystore and its macOS Keychain password
reference. No private key or password is supplied in arguments, logs, or journal
metadata. The password reaches the signing process through an unlinked file
descriptor. Signed transaction bytes remain in the private journal.

Build and test from the repository root:

```sh
(cd onchain/ethereum && forge build --offline src/DMXSaleControllerV2.sol)
(cd onchain/ethereum && forge test --offline --match-contract 'DMXSaleController(V2)?Test')
node --test scripts/dmx-sale/replacement.test.mjs scripts/dmx-sale/release.test.mjs scripts/dmx-sale/releaseRecovery.test.mjs
node scripts/dmx-sale/replacement.mjs prepare --allocator <funded-public-address>
```

`prepare` performs no signing or broadcast. It discovers the current controller
through the live Sepolia sale configuration, verifies the pinned predecessor
runtime and collection, freezes the compiled V2 artifact, public allocator,
administrator nonce, current ETH price, and collection controls. It stores the
operation under `.operations/dmx-sale-sepolia-v2/` with private permissions.
Resume that directory after interruption. Never rerun the V1 release against its
old frozen inventory to perform this replacement.

The six administrator transactions are `close`, `deploy`, `nominate`, `accept`,
`allocator`, and `open`. They use consecutive nonces frozen by `prepare`. Do not
send unrelated administrator transactions during the operation. The existing
fee ceilings remain 0.005 Sepolia ETH per transaction and 0.01 Sepolia ETH total,
including the highest offer for each replaced nonce. Every transaction is
simulated and checked against the current network quote before signing.

Sepolia's [Glamsterdam gas accounting](https://eips.ethereum.org/EIPS/eip-8037)
meters state creation separately. The 16,777,216 execution-gas limit is not the
total transaction-gas limit. V2 deployment uses a bounded 32,000,000 total-gas
ceiling; other release steps and V1 tooling retain their previous limits. The
0.005 ETH per-transaction and 0.01 ETH combined ceilings are unchanged. The
allocator separately caps each transaction at 8,000,000 total gas and 0.005 ETH.
The local Osaka fork verifies behavior, not current Sepolia gas pricing. Every
live step must still pass the live node's estimate and exact-payload simulation.

## Close, freeze, and replace

```sh
node scripts/dmx-sale/replacement.mjs close
node scripts/dmx-sale/replacement.mjs snapshot
node scripts/dmx-sale/replacement.mjs deploy
node scripts/dmx-sale/replacement.mjs handoff
node scripts/dmx-sale/replacement.mjs configure
node scripts/dmx-sale/replacement.mjs verify
```

`close` calls `setSaleOpen(false)` on the old controller. Purchases mined before
that transaction remain valid. Later purchases sent to the old controller
revert. Do not cancel holders' pending transactions or pause collection-wide
minting.

`snapshot` requires the close transaction to be finalized. If it is still only
confirmed, retry `snapshot` later; it writes no partial inventory. At one
finalized block it computes unsold cards from the original reserved IDs and
permanent collection issuance, reconciles their count with the old controller,
and freezes the exact constructor pool and current price. It also records old
receipt custody and proceeds. Snapshot values are rechecked against that block
and current state before subsequent signing or rebroadcasting.

`deploy` creates V2 closed with the frozen pool and price. `handoff` first calls
`transferCollectionOwnership(newController)` on the old controller and then
`acceptCollectionOwnership()` on the new one. The collection does not pass
through an externally owned account. `configure` sets the restricted allocation
operator. `verify` reads chain state and journals without signing or broadcasting.

Leave the old controller's receipts and proceeds in place through the canonical
opening block. Its administrator retains `releaseReceipts` and `withdrawProceeds`
for later authorized operations. Verification rechecks custody at that opening
block and preserves the original inventory snapshot; later withdrawals or receipt
releases do not invalidate the cutover proof. The output identifies the cutover
block and hash, retains the original custody totals, and reports current retained
receipts and proceeds separately.
Its runtime, address, administrator, and deployment journals remain necessary.
The old controller cannot reopen after it loses collection ownership. Do not
apply a collection retirement marker or delete its collection data.

## Application cutover and acceptance

Set `ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS` and
`ETHEREUM_DMX_SEPOLIA_SALE_DEPLOYMENT_BLOCK` from the verified V2 deployment.
Use `ETHEREUM_DMX_SEPOLIA_STRIPE_UNIT_AMOUNT_CENTS=100` for the test price.
Keep the collection address and credential identity unchanged. Publish the API
and frontend with V2 allocation support.

Use the repository's required full Commerce validation for changed persisted
payment/allocation row semantics. API/frontend deployment is separate from this
runner. Confirm the deployed application sees the right closed controller,
price, quantity limit, allocator, inventory, and original collection before:

```sh
node scripts/dmx-sale/replacement.mjs open
node scripts/dmx-sale/replacement.mjs verify
```

`ETHEREUM_DMX_SEPOLIA_STRIPE_ENABLED=true` enables admission only when the
controller is open and its configured allocator matches the Worker signer.
The flag may be deployed while the controller is still closed; opening remains
the final admission gate. Checkout collects shipping details using the existing
international country list and creates a physical fulfillment order only after
allocation finality and original-link activation. Claim secrets never enter
the customer order response or emails.

The customer sees payment confirmation as soon as Stripe payment is verified.
Mined assignments appear as provisional card previews and are refreshed from
canonical chain state, so a reorganization can remove or replace the preview.
These reads never allocate cards or publish shipping orders. Original NFC
activation and shipping readiness continue to require allocation finality.

Complete a test Stripe
payment, observe finalized allocation, verify no NFT was minted during payment,
verify only its original NFC credentials became active, and claim through the
normal DMX page. Check both resulting owners, a native ETH purchase, replay of
the payment webhook/allocation job, and sold-out/manual-resolution handling.
Observe the scheduled reconciliation once more.

The verifier reconciles native issuance, paid allocations still unclaimed, and
remaining inventory. Issuance and allocation overlap after a paid card is
claimed, so `remaining + all issued == initial supply` is no longer a valid
invariant. The verified output includes counts, hashes, public identities, and
transaction proofs, but excludes individual allocations, credentials, private
signed bytes, and raw pool inputs. Save that output as the replacement's public
evidence only after acceptance; retain the private recovery journal.

The local browser smoke exercises the Stripe and wallet vending reveals on desktop
and mobile with mocked payments. Use `npm run dmx-sale:stripe-smoke -- --local-media`
to replace CDN images with fixtures and run entirely locally.
The live acceptance helper retains one DMX guest session and
checkout under the replacement's private `acceptance/` directory. Its `create`
command returns a hosted test checkout URL; use Stripe test payment details.
Preserve the journaled browser cookie when automating the return-page check.
An existing journal upgrades its still-valid original anonymous cookie through
the DMX guest endpoint. Every checkout or order inspection checks the returned
subject against the frozen owner; a changed owner stops the operation without
replacing the saved cookie jar.

```sh
npm run dmx-sale:stripe-smoke
npm run dmx-sale:stripe-acceptance -- create
npm run dmx-sale:stripe-acceptance -- status
npm run dmx-sale:stripe-acceptance -- claim
npm run dmx-sale:stripe-acceptance -- verify
npm run dmx-sale:native-acceptance -- run
npm run dmx-sale:native-acceptance -- verify
```

`claim` uses only the original allocated physical-card credential and the
existing sponsored claim flow. `verify` waits for finalized issuance and checks
an unaffected link plus an unallocated, still-disabled sale link. The native
acceptance helper journals one `buy(1)` and checks the card and retained receipt
owners; rerunning it never creates a second purchase. Testnet fulfillment has
no shipping-label purchase or production-shipper email delivery.

Native `run` can return `success: false` while the saved purchase awaits finality.
Native `verify` is read-only and exits nonzero until it returns `success: true`.
If an unsigned plan has gone stale, `npm run dmx-sale:native-acceptance -- abandon`
releases its administrator nonce. A later `run` uses a new quote within the original price ceiling.

## Interrupted transactions

Repeat the original command against the same journal. The runner validates all
saved signed attempts, observes canonical receipts, and rebroadcasts only the
latest identical signed bytes when appropriate. An unknown nonce occupant or
changed frozen inventory stops execution. Timeouts do not authorize a second
deployment or a new allocation order.

If `handoff` stops after saving the acceptance transaction but before sending it,
repeat `handoff`. The runner determines the completed phase from canonical
receipts and resumes the saved acceptance transaction without signing another.

If an explicitly chosen higher gas price is required, identify the step and the
latest signed transaction hash:

```sh
node scripts/dmx-sale/replacement.mjs replace <step> <latest-hash> <gas-price-wei>
```

The replacement must raise the prior gas price by at least 10%, satisfy the
current quote, and fit both fee ceilings. The nonce, destination, value, payload,
and gas limit remain unchanged. Historical signed attempts and canonical proofs
are retained; `verify` never repairs or broadcasts transactions.
