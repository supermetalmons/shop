# DMX Sepolia Stripe checkout

Released 2 December 2026 at
[`/divination_machina_x_testnet`](https://mons.shop/divination_machina_x_testnet).
The storefront supports walletless Stripe test payments at $1 per card alongside
the existing 0.001 ETH public mint. Checkout collects shipping details using the
existing international destination list.

The replacement controller is
`0xf7750baf04a70f849ef27da0f2237c8bf750898e`. It owns the unchanged collection
`0xc465f98f824a9d4017d09ef219f3b546794e49ef`. The initial replacement pool contained
495 unissued cards. One Stripe acceptance purchase and one native acceptance mint
left 493 available at verification.

There are no inventory holds. After verified payment, the restricted allocator
removes the purchased IDs from public supply without minting. Once that allocation
is finalized, the original physical-card credentials are reactivated and a
shipping order is published through the shared Stripe fulfillment machinery.
Allocation failures remain available for manual resolution; no automatic refund
or reassignment is performed.

Original NFC URLs, codes, hashes and collection identity are preserved. Claim
access stays on the physical cards. Standard claiming mints both the card and its
paired NFC receipt to the recipient. Native ETH minting continues to retain the
paired receipt in the sale controller.

Live acceptance verified payment, allocation without minting, original-link
reactivation, finalized claiming, encrypted shipping data, one order and marker,
buyer email delivery, walletless return/reload, and scheduler recovery without
duplicate fulfillment. An unrelated NFC link remained usable and an unallocated
sale link remained disabled. Testnet shipping-label purchases and production
shipper notifications remain disabled.

The superseded controller remains closed. Its four retained receipts and
0.004 ETH proceeds remain under the existing administrator's custody. Its
deployment evidence is retained for administrative custody and verification;
the collection was not retired. Mainnet checkout was not enabled.

The subsequent [application update](application-update.json) adds isolated DMX
guest sessions that survive Solana logout, independent order-history reads,
bounded allocation recovery, and recoverable credential-attention states. It
preserves the same controller and original NFC links and creates no new payment
or claim during rollout verification.

See [verification.json](verification.json) for aggregate release evidence and
the [replacement runbook](../../scripts/dmx-sale/REPLACEMENT.md) for deployment,
acceptance and recovery commands. Private allocation details, credentials,
payment records and signed transaction journals remain outside this release.
