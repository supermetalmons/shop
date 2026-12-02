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
