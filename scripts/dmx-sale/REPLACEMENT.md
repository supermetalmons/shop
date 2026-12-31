# DMX Sepolia sale and paid claims

The [V2 handoff](../../releases/dmx-sale-sepolia-v2/README.md) is complete.
V2 owns the existing collection. V1 stays closed and retains its receipts
and proceeds under the same administrator.

`DMXSaleControllerV2` adds a paid allocation operator to the existing public sale.
There are no checkout holds. After Stripe confirms payment, the operator calls
`allocatePaidOrder(bytes32,uint256)`. The call draws unissued cards from the same
pool used by `buy(uint256)`, records the order, and removes the cards from public
inventory without minting them. Insufficient supply leaves the paid order for
manual resolution. There is no automatic refund, reassignment, or return to pool.

Repeating an order with the same quantity returns its allocation after the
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

## Verify the completed handoff

Run `npm run dmx-sale:sepolia-verify` from the original operator checkout
with access to Sepolia historical state and OPS D1. Keep both private
journals under `.operations/dmx-sale-sepolia-v1/` and
`.operations/dmx-sale-sepolia-v2/`. Verification reads the original inventory,
credential baseline, controller build and all six signed transactions. It
checks the canonical receipts, transaction fees and frozen inventory
without signing, broadcasting or modifying the journals.

The verifier checks V1 receipt custody and proceeds at the V2 opening block
and reports current holdings separately. Later authorized withdrawals or
receipt releases preserve the cutover proof. Keep the original collection
and its data active.

Current checks cover V2 ownership, runtime, allocator, sale controls,
credentials and inventory. The verifier reconciles native issuance, paid
allocations and remaining inventory. A claimed paid card is both issued
and allocated, so counting those statuses independently would double-count
that card. Public evidence should contain only aggregate results, public
identities, hashes and transaction proofs. Keep raw pool inputs, credentials
and signed transactions private.

Run the local checks from the repository root.

```sh
(cd onchain/ethereum && forge test --offline --match-contract 'DMXSaleController(V2)?Test')
node --test scripts/dmx-sale/replacement.test.mjs scripts/dmx-sale/deployment.test.mjs scripts/dmx-sale/releaseRecovery.test.mjs
```

## Sepolia allocation operator

Use the original Sepolia allocation operator. Its address must match the
controller and differ from the administrator, collection, both controllers
and the NFC claim relayer. Preserve the encrypted keystore and its profile.
`init` creates or resumes the keystore, so use `address` to check an existing
installation.

```sh
node scripts/dmx-sale/allocator.mjs init
node scripts/dmx-sale/allocator.mjs address
node scripts/dmx-sale/allocator.mjs provision
node scripts/dmx-sale/allocator.mjs fund
```

The encrypted external keystore is
`~/.foundry/keystores/mons-shop-dmx-sepolia-allocator`. The runner passes
the administrator Keychain password through an unlinked file descriptor.
The private profile in `.operations/dmx-stripe-allocator/profile.json` contains
only the keystore path, password reference, and public address. The Web3 V3
keystore uses scrypt and AES-128-CTR and is checked by `cast wallet address`.

`provision` decrypts the key in memory, pipes it to the Cloudflare CLI's standard
input to set `ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET`, and discards CLI output. `fund` targets
0.02 Sepolia ETH by default, or accepts `--target-balance-wei`. It freezes the
exact transfer, signs through the existing administrator keystore, persists the
signed transaction privately, and waits for confirmation. If finality is still
pending, repeat `fund`; it rechecks the same transaction without sending a
second transfer. An already finalized funded account needs no transfer.

## Application and acceptance

Keep `ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS` and
`ETHEREUM_DMX_SEPOLIA_SALE_DEPLOYMENT_BLOCK` aligned with the
[verified deployment](../../releases/dmx-sale-sepolia-v2/verification.json).
Use `ETHEREUM_DMX_SEPOLIA_STRIPE_UNIT_AMOUNT_CENTS=100` for the test price.
`ETHEREUM_DMX_SEPOLIA_STRIPE_ENABLED=true` enables admission only when the
controller is open and its configured allocator matches the Worker signer.
Checkout collects shipping details using the existing
international country list and creates a physical fulfillment order only after
allocation finality and original-link activation. Claim secrets never enter
the customer order response or emails.

The customer sees payment confirmation as soon as Stripe payment is verified.
Mined assignments appear as provisional card previews and are refreshed from
canonical chain state, so a reorganization can remove or replace the preview.
These reads never allocate cards or publish shipping orders. Original NFC
activation and shipping readiness continue to require allocation finality.

For an authorized test payment, wait for finalized allocation. Verify that
payment minted no NFT and activated only the corresponding original NFC
credentials. Claim through the normal DMX page. Check both resulting owners, a native ETH purchase, replay of
the payment webhook/allocation job, and sold-out/manual-resolution handling.
Observe the scheduled reconciliation once more.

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
