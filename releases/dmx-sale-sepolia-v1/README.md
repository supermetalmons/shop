# DMX Sepolia public card sale

The [testnet storefront](https://mons.shop/divination_machina_x_testnet) opened on 1 December 2026 with **499 cards** from the existing DMX Sepolia collection. A buyer selects 1–15 cards at 0.001 Sepolia ETH each. The purchase takes only a quantity. Each successful transaction delivers that exact number of distinct cards and leaves their paired NFC receipts in the controller for later admin distribution.

The [sale controller](https://sepolia.etherscan.io/address/0x3c84a6285b2dcbeab79e7aee11c3c1e5c6fd745f) owns the [existing collection](https://sepolia.etherscan.io/address/0xc465f98f824a9d4017d09ef219f3b546794e49ef). The original Sepolia admin owns the controller. All 499 reserved pairs were unissued after the Sepolia claim credentials were disabled and the outstanding authorization window expired. The other 278 credentials remained active. Eligible NFC claims still deliver both NFTs. The Sepolia reservation set mirrors the mainnet list as of this launch. Its frozen, compact JSON array has SHA-256 `9a04d07878275e4ec296f994876748c0e0cf3b7f82f5d83e78789ec7bc70f5e5`. [Reserved IDs](reserved-ids.json)

The [opening transaction](https://sepolia.etherscan.io/tx/0x09b82ad75948c9a548acecbc58e70d729323a27dd6cdf360607941953509aa63) confirmed in block 12,250,399. A live browser verified the original DMX cover, both quantity endpoints and displayed prices. Simulated purchases of one and fifteen cards succeeded against the opening block. Release verification consumed zero cards.

[Contract deployment and ownership](deployment.json) · [Application release and tests](application.json) · [Live acceptance](acceptance.json) · [Operations guide](../../scripts/dmx-sale/README.md)

The [storefront recovery update](storefront-recovery.json) added purchase tracking across lost wallet replies and replacements, immediate mined-revert feedback, and inventory access after sellout. Its live bundle matched the tested artifact.

The follow-up storefront release `32a59ea3-f892-4cb7-b26d-11ae6071755c` (source `cabfccdc`) prevents a tracked payment from being assigned to a second order and recognizes confirmed smart-wallet deliveries. All 6,083 storefront tests passed. On 1 December 2026 the live bundle matched SHA-256 `66b7de7a312029cfa498c6b1828a3f7deb377abc217454406f9f108246e6781f`. Live acceptance observed 499 cards available at Sepolia block 12,250,564 and broadcast zero transactions.

Storefront version `357a1b1f-4a44-436c-b7fb-aa5898fcca37` (source `97ffd6e2`) fixes recovery for overlapping orders and batched smart-wallet purchases. Live acceptance matched the tested bundle (SHA-256 `1698ad7ea668aa757afc0dfe37deb2cee29e7caff95b07f79e0ba591b9d4fc62`) and the 499-card display to the configuration received by the browser. The confirmed chain check at block 12,250,629 also found 499 cards remaining. Verification broadcast zero transactions.

Storefront version `72f42e73-3c03-4269-9c55-0b4a52a7ef29` (source `f870dcc7`) adds earlier-order recovery and distinguishes card deliveries from unrelated shared-executor replacements. The live bundle matched SHA-256 `6d545fa783f1f49143a7de1c2b62271263a11b96e626404f318eb1eb98b098ef`. Acceptance observed 499 cards at Sepolia block 12,250,732 and broadcast zero transactions.

Storefront version `eff09481-2591-489b-8a8d-a1524adf9bcb` (source `1d1e8d47`) separates shared relayer nonces from payment ownership and lets buyers revise provisional earlier-order selections. The live JavaScript matched SHA-256 `e37e5ab0754b08e0c89c20da900ba00c774876ca8fd3f40a5daf4a96c3844e55`. Acceptance observed 499 available cards at Sepolia block 12,251,025 and broadcast zero transactions.

Storefront version `6911c03f-e754-44a0-b71c-2b8aa082ac35` (source `bbdc3699`) narrows shared-relayer ambiguity and validates earlier payment assignments at commit. The live bundle matched SHA-256 `62e1793b3725c0046ff084aebc0a9d3df39ba8ca3aa6ba37c20a118a35242df9`; acceptance observed 498 cards at Sepolia block 12,251,121 and broadcast zero transactions.
