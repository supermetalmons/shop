# DMX mainnet sale — closed rollout

The unchanged `DMXSaleControllerV2` is deployed on Ethereum mainnet at
[`0x710028a55e9c7170f2ba5b95ddcd73f7a1da9f53`](https://etherscan.io/address/0x710028a55e9c7170f2ba5b95ddcd73f7a1da9f53#code).
All four deployment, ownership, and allocator transactions are finalized.

The public sale remains **closed**. The native price is **0.12 ETH per card**.
Mainnet Stripe is configured at **USD 200 per card plus applicable tax**, with
admission disabled. The live `/divination_machina_x` page shows **Soon** and
**Notify Me** on desktop and mobile. Existing eligible NFC claims remain available.

All **499 sale cards and their receipts remain unissued**, with zero paid
allocations and zero paid credential activations. Original credential identities
and reservation controls are unchanged. Production acceptance rejected checkout
before creating a provider session and submitted no NFT claim or purchase.

The allocator is configured and **unfunded**, as requested. Fund it before a later
opening. Neither this release nor its runner contains a public-opening action;
opening requires a separate explicit instruction.

The deployment used **0.000682714085094454 ETH** in gas, within the existing owner
wallet balance. Sources and constructor arguments are verified on Etherscan and
Sourcify. The deployed API completed a scheduled reconciliation at
`2026-12-02T20:35:07Z`, with all eleven jobs succeeding and no failures. Subsequent
chain, database, application, NFC, and browser checks preserved the closed state.

- [Canonical deployment and fee evidence](deployment.json)
- [Application and closed acceptance evidence](application.json)
- [Source verification](source-verification.json)
- [Scheduled reconciliation](scheduler-observation.json)
- [Operator procedure](../../scripts/dmx-sale/MAINNET.md)

Private recovery records, signed transactions, original credentials, screenshots,
and raw logs remain under `.operations/`. Public evidence contains identities,
counts, hashes, and aggregate verification results.

## Review fixes — 3 December 2026

The API and frontend now include the four rollout-review fixes. Mainnet DMX
orders expose the shipping-label workflow and use the approved Card NFT 2 /
Mi Note customs defaults with a USD 200 unit value. Testnet shipping remains
disabled. Acceptance and browser checks verify current API metadata, and the
fork rehearsal reuses the verified deployed V2 at a fresh finalized block.

All 6,326 frontend tests, 4,061 API unit tests, 101 native runtime tests, and the
targeted shipping/operator regressions passed. The routine API release passed
bounded Commerce readiness checks without repeating the full audit. Live browser,
checkout-rejection, NFC, current-deployment, and scheduler checks passed.

The mainnet controller remains unchanged and closed, with all 499 sale cards
untouched. Stripe remains disabled, the storefront remains on Soon, and allocator
funding stays deferred. No mainnet transaction or shipping-label purchase was
made for these fixes. [Fix deployment and verification evidence](review-fixes.json).

## Manual-review follow-up — 3 December 2026

Staff manual-review lookups now use live Stripe credentials for mainnet DMX and
test credentials for Sepolia. Solana mode selection and sensitive-address masking
remain unchanged. Twelve new regressions cover both networks, restricted-key
fallback, missing or misconfigured credentials, and staff authorization.

All 4,073 API unit tests and 101 native runtime tests passed. The API-only release
preserved every production binding and passed bounded readiness, current-version,
NFC, browser, and scheduler checks. The mainnet sale and Stripe admission remain
closed, Soon stays visible, and all 499 sale cards are untouched.
[Manual-review fix evidence](manual-review-fix.json).
