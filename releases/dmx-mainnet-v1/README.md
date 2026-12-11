# DMX mainnet v1

The DMX drop launched on **26 November 2026 (Asia/Yerevan)** with all **777 existing mainnet NFC links** bound and enabled for an initial card plus its NFC receipt. At launch, holders submitted their own claim transactions and paid Ethereum gas. The links remain unchanged.

On **28 November 2026**, [498 mainnet claim credentials were revoked](../dmx-mainnet-claim-revocation-v1/README.md). The other 279 credentials were unchanged. On **29 November 2026**, card 351 was also disabled, bringing the tracked set for a later owner mint to **499 IDs**, with **278 active credentials** remaining. The addition was applied directly to the live database without an application deployment or global pause. Verification after the authorization expiry window confirmed all 499 card/receipt pairs remained unissued.

| Deployment | Address | Creation transaction | Block |
| --- | --- | --- | --- |
| Collection | [`0xe7801065a91aa8e472dffe893dfb29d2c3d4798a`](https://etherscan.io/address/0xe7801065a91aa8e472dffe893dfb29d2c3d4798a#code) | [Transaction](https://etherscan.io/tx/0x94229501a52864aabae97ee9bc9898476b4c26f83a8e2ba450d81733969a9429) | 26494793 |
| Renderer | [`0x7ec5ec98b380558612c4d0b4c7a61063f2430233`](https://etherscan.io/address/0x7ec5ec98b380558612c4d0b4c7a61063f2430233#code) | [Transaction](https://etherscan.io/tx/0xe478ee2267e1cf4265e48b1ffb502a83205cee40a00d499bf51ef4dd8fdfa44d) | 26494784 |

The owner and deployer are `0xd58d143ca63d9baccc33fdf69ea203f59c58ae93`. The dedicated mainnet authorization signer is `0xef2dce4856be44b2061251c0286791d0e66331e9`. Minting is enabled; redemption remains paused. Sepolia stays active with its existing contract, signer, credentials, and saved scans.

Both contracts have exact Etherscan source matches. Sourcify independently confirms that the frozen sources and creation/runtime bytecode match. [Deployment and fee evidence](deployments.json) · [Source verification](source-verification.json)

Renderer deployment cost **0.000143049017071395 ETH**, below its **0.0003 ETH** cap. Collection deployment cost **0.000638946542937825 ETH**, below its **0.0012 ETH** cap. Total deployment cost was **0.00078199556000922 ETH**.

The launch API version was `cf7c7986-b2f3-4fd7-b35b-c36544309770`. Acceptance verified all 777 credentials and all 777 unclaimed initial pairs, simulated four valid claim calls, checked mainnet wallet selection and cancellation recovery, and confirmed that public artwork remains accessible without claim credentials. Acceptance did not broadcast claim transactions. [Credential binding](credential-binding.json) · [API release](application-release.json) · [Live acceptance](live-acceptance.json) · [Browser acceptance](browser-acceptance.json)

Validation passed 93 contract tests, 88 deployment/source-verification tests, 32 mainnet credential tests, 231 Tarot/NFC frontend tests, nine gas benchmarks, both local E2E flows, all 2,341 media checks, the production build, and the strict browser credential-leak scan. [Validation](validation.json) · [Completion](completion-verification.json)

## Mainnet passkey wallets

On **6 December 2026 (Asia/Yerevan)**, passkey claiming and wallets were enabled
for this same collection and its existing NFC links. Mainnet wallets open at
`/wallet?network=mainnet`. Each wallet retains one synced passkey owner, without
a recovery owner or owner-rotation flow.

Safe sponsorship uses the existing shared Tarot payer, capped at **0.002 ETH
per transaction** and **0.02 ETH per rolling 24 hours**. No new sponsor key or
funding top-up was required. Mainnet contract checks, gas simulations and the
old-authorization drain passed. Live Sepolia claiming, fresh-session sign-in
and transfer were verified through finality. Mainnet acceptance used read-only
checks and consumed no NFTs. [Aggregate rollout verification](passkey-rollout.json)

## Disable and resume

These global controls do not clear the per-ID revocations recorded above.

To stop issuing new claim authorizations, set `ETHEREUM_TAROT_MAINNET_ENABLED` to `"false"` in `cloud/workers/api/vars.json`, release with `npm run deploy:api`, and verify the active API configuration and unavailable prepare response. Already issued signatures can remain valid for up to ten minutes. An immediate onchain stop requires the owner to call `setMintingPaused(true)` after simulation and transaction journaling, then verify the receipt and pause flag with three canonical confirmations.

To resume, retain this collection, bound credentials, and dedicated signer. Restore minting if paused, set the same flag in `cloud/workers/api/vars.json` to `"true"`, release with `npm run deploy:api`, and repeat live and browser acceptance. Preserve frozen deployment evidence and signed transaction journals privately. If interrupted deployment or binding work is encountered, reconcile and resume the original journals and bound batch; do not generate replacement links or deploy another collection. See the [DMX operations guide](../../scripts/docs/tarot_cards.md#mainnet-release-preparation).

## Subsequent media update

The [26 November 2026 CDN migration](../dmx-cdn-v1/README.md) activated a new PNG
metadata renderer on this same collection and deployed the WebP storefront
assets. The original deployment evidence remains unchanged; the migration
record contains that migration's renderer, activation transaction and verification.

## Subsequent offchain metadata update

The [offchain metadata migration](../dmx-offchain-v1/README.md) activated
`DMXOffchainRenderer` on this same collection. Mainnet and Sepolia now share
`https://cdn.mons.shop/dmx/<tokenId>.json` and `collection.json`. That release
contains the current renderer identity, activation and complete publication
verification. Original deployment evidence and NFC credentials remain unchanged.
