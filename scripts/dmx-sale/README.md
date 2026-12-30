# DMX card sale

See [V3 operations](./V3.md) for ETH tier edits and verification of the completed V2 handoff. The
[design document](./V3_PLAN.md) explains the inventory and recovery rules.

For the Sepolia V2 controller and walletless Stripe purchases, use the
[replacement runbook](./REPLACEMENT.md) and
[current release evidence](../../releases/dmx-sale-sepolia-v2/README.md).
The replacement preserves the existing collection and original physical-card
claim links. Paid allocations reactivate only their assigned links after finality.

## Publish the mainnet storefront

The mainnet rollout can enable native purchases, Stripe checkout and redemption while `/divination_machina_x` shows the mint page with **Mint unavailable** and disabled purchases. Read `/ethereum/dmx-sale/mainnet/state` on the API for the actual controller state and Stripe availability. The storefront reads `/ethereum/dmx-sale/mainnet/config`, which returns a null controller while hidden. See the [mainnet rollout runbook](./MAINNET.md).

Check visibility with `npm run dmx-sale:storefront -- status`. At launch, run `npm run dmx-sale:storefront -- show`. To disable storefront purchases, run `npm run dmx-sale:storefront -- hide`; the mint page stays visible. Each command targets the published Ethereum mainnet controller in OPS D1. Visitors see the new state on page load or at the next 20-second storefront poll. The switch works without a deployment or a transaction. Older frontends still show the announcement while hidden.

On the published page, buyers can connect to view their cards and recover pending purchases during a pause. Only a current open, visible sale can accept a new purchase.

The slider and both purchase buttons appear immediately using the 0.13 ETH and USD 199 starting quotes. Early clicks wait for current sale configuration before sending a purchase; a changed price requires another click. A confirmed hidden, paused, sold-out or invalid configuration prevents purchases.

After building, run `npm run dmx-sale:mainnet-browser -- --stage rehearsal --build-dir dist` with Playwright Chromium. This isolated check reads the public deployment selected by the Worker configuration and needs no private journal or credentials. It checks that the storefront disables purchases while hidden, enables them when open, and disables them again when hidden.

For V3, the rehearsal connects a read-only mock wallet and checks two synthetic ETH discount tiers while Stripe stays at USD 199 per card. All API responses are mocked. No transaction or checkout is submitted. The other browser stages use the original V2 journal and real API and must run before `show` during the staged V2 rollout.

## Local mainnet rehearsal

Run `(cd onchain/ethereum && forge build --offline src/DMXSaleController.sol)`, then:

```sh
npm run dmx-sale:fork -- --plan .operations/dmx-sale-mainnet-plan-20261202 --price-wei 1000000000000000 --keep-alive
```

Use a plan directory containing `unsigned-transactions.json`, `preparation-evidence.json`, and the matching bound-credential reconciliation in `reserve.json`. The rehearsal validates the frozen constructor data, three unsigned transactions, original mainnet owner, reserved IDs, and archive block. Supply a mainnet archive read endpoint through `ETHEREUM_TAROT_MAINNET_RPC_URL` or `ALCHEMY_API_KEY`.

The command starts its own loopback Anvil process and filters upstream RPC to reads. On the fork it funds and impersonates the admin, replays the preparation transactions, verifies the controller owns the collection while the sale is closed and unpriced, then sets an illustrative price and buys two cards in one transaction. It verifies both card owners and both NFC receipt owners, and prints the local RPC URL, buyer, transaction hash and inventory IDs. Each run writes a new observation under `.cache/dmx-sale/mainnet-fork-*/rehearsal.json`. Use Ctrl-C to stop a retained fork. Real deployment requires a fresh mainnet reserve, nonce and fee check and separate authorization.

## Original Sepolia sale (V1)

The original sale used the Sepolia v3 DMX collection and 499 IDs frozen at launch.
Its release includes the full reservation set and SHA-256 digest. All 499 scoped
NFC credentials were disabled, while the other 278 remained active. The pool
included only unissued initial cards after the signature drain. Native buyers
paid 0.001 Sepolia ETH per card and received their cards while the controller
retained the paired NFC receipts. V1 is now closed; its retained receipts and
proceeds remain in place. Use the V2 runbook for current operations.
[Original reserved IDs](../../releases/dmx-sale-sepolia-v1/reserved-ids.json) ·
[Original deployment evidence](../../releases/dmx-sale-sepolia-v1/deployment.json)

Keep the public sale reservation list when retiring the v3 collection. The API signing fence pins the original collection address and checks that list against its recorded digest.

Choose **Check previous mint** to review a saved wallet request. Checking
an order never sends a payment. Close the dialog at any time to keep the
request saved. Choose **Mint** separately to make a new purchase.

- For a submitted payment, enter the transaction hash. If your wallet combined
  purchases, enter the purchase number in the batch when needed. Count only
  your own `CardsPurchased` events in receipt order, starting at 1. Each
  finalized delivery can settle one order.
- If a lost wallet reply overlaps an older order, choose **Earlier purchase**,
  select the older order and verify its original transaction in your wallet.
  Enter its payment hash and choose **Save earlier payment**. You can correct
  that selection or choose **Remove earlier selection** before it settles.
  Then check the current mint separately. Overlapping orders need distinct
  finalized outcomes.
- If a smart-wallet mint failed, choose **My transaction failed** and enter
  its hash. The storefront checks finality and nondelivery. Confirm only
  after matching the transaction to this purchase in your wallet.
- For a cancellation, choose **I cancelled in my wallet**. Enter the
  cancellation hash and, if available, the original purchase hash. A finalized
  self-transfer alone cannot identify which pending request it replaced.
  If the original cannot be linked, the storefront waits for outstanding
  wallet transactions to settle. Review wallet history before confirming.
  Buying again could charge you twice if a different request was canceled.
- A wallet can submit a payment and lose the reply. If you received no hash,
  check the displayed wallet and network in your wallet history. If you find
  the payment, use **I submitted a payment** and enter its hash. Choose
  **My wallet never submitted it** only after confirming nothing was sent.
  If unsure, keep the request saved. Changing networks requires a fresh review.

## Prepare inventory

Run from the repository root with the project dependencies installed. Supply the normal Sepolia RPC and Cloudflare OPS D1 credentials. All commands use the fixed journal at `.operations/dmx-sale-sepolia-v1/`. The operator wallet is the encrypted Sepolia deployer keystore used by the existing collection, with its established macOS Keychain password reference. The signing helper reads the password through an unlinked local file descriptor.

For full storefront acceptance, run `npm ci` and `npx --no-install playwright install chromium`. Set `DMX_HEADLESS_CHROMIUM` to use an existing Chromium executable. The `--nfc-only` check runs without a browser.

Before the next credential fence, publish the relayer update with `npm run deploy:api`.
It stops new signatures for the reserved Sepolia IDs while existing signed claims
can finish. The fence checks the relayer journal through an unaffected credential.
It can revoke the reserved credentials once their signed claims have finalized,
no claim needs recovery, and both RPC providers agree on the relayer nonce and the hashes of its pending transactions.
If the nonce or a pending transaction cannot be matched, check the journal before retrying. Run
`node scripts/dmx-sale/credentials.mjs readiness` to inspect those counts separately.
During a sponsorship pause the command prints the journal counts, nonce status and
`sponsorshipEnabled: false`. It exits unsuccessfully until revocation can proceed.

```sh
node scripts/dmx-sale/credentials.mjs check
node --import tsx --test scripts/dmx-sale/*.test.mjs cloud/workers/api/test/tarot.test.ts cloud/workers/api/test/tarotClaimRelayer.test.ts tests/features/dmx/dmxMainnetClaims.test.ts tests/ethereum/dmxMainnetBinding.test.ts
node scripts/dmx-sale/credentials.mjs fence
npm run dmx-sale:acceptance -- --nfc-only
node scripts/dmx-sale/credentials.mjs drain
```

The check verifies the collection runtime, owner, signer, minting state, current issuance, relayer nonce and published Sepolia credential fingerprint. The fence freezes an aggregate baseline, sets the revocation timestamp in a single scoped operation, and checks every selected timestamp and every unaffected row. Pass `--credential-root /path/to/operator-checkout` to readiness, fence, drain, or acceptance when the private Sepolia claim manifest lives in another checkout.

The drain waits for a canonical block with three confirming successors beyond the 10-minute signature window and the 30-second request timeout. The relayer checks credential revocation before both authorization and broadcast. The drain also checks the relayer's latest and pending nonces, and freezes the eligible IDs and exclusion list from confirmed issuance. Repeat interrupted commands against the same journal. Sepolia `tarot:ops verify-codes` and `rebind` verify the 499 reserved IDs against the recorded revocation timestamp and require the other 278 credentials to be active. A replacement inherits the same 499 reserved IDs, applies their revocations at its own frozen credential creation timestamp, and preserves the original 777 NFC links. Follow the [Sepolia credential rebind procedure](../docs/tarot_cards.md#private-credentials) with a distinct target pin.

## Deploy and open

```sh
(cd onchain/ethereum && forge build --offline)
node scripts/dmx-sale/deployment.mjs
node scripts/dmx-sale/release.mjs prepare
node scripts/dmx-sale/release.mjs deploy
node scripts/dmx-sale/release.mjs handoff
node scripts/dmx-sale/release.mjs verify
```

Preparation verifies the build sources and freezes the ABI, compiler input, eligible list, predicted CREATE address, nonce, calldata hash and gas estimate. The bounded gas offer is requoted before signing. The controller deploys closed. Handoff checks its runtime and parameters, nominates it as the collection's pending owner, then accepts ownership through the controller. The original administrator retains two-step ownership of the controller. Each transaction is signed with chain ID 11155111, decoded and recovered, and stored privately before broadcast. Each step checks the canonical receipt, ownership and inventory. The maximum fee is 0.005 Sepolia ETH per transaction and 0.01 Sepolia ETH across the four release transactions.

Repeating the drain checks that the original block remains canonical and
confirmed. Before signing or broadcasting deployment, the runner rechecks
that block hash and issuance across all reserved IDs. If the canonical pool
differs, reconcile the release journal before continuing.

Set the Worker variable `ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS` to the verified controller address and deploy the API and storefront. Verify the configured collection, price, quantity limit, closed state and inventory in the deployed application. Open after those checks pass.

```sh
node scripts/dmx-sale/release.mjs open
node scripts/dmx-sale/release.mjs verify
```

After publishing the tested frontend, run
`npm run dmx-sale:acceptance -- --controller <confirmed-controller-address>`
with its `dist/` directory present. Acceptance compares the live entry
URL and JavaScript bytes against that build, checks the bundle loaded by
Chromium, and records the expected and observed SHA-256 digests.

The NFT indexer discovers candidate cards. The updated API checks their ownership
at the first page’s block and returns its hash for subsequent pages. If that block
is reorganized, the storefront restarts the refresh. With the previous API, it
checks that every page reports the same height and retries once if the height changes.

Save the public output of `verify` as release evidence. Keep the private transaction journals and credential verification inputs under the operation directory. Once open, verification permits sales that were mined during rollout and reconciles the remaining count with issuance in one confirmed block. The admin may close the sale with `setSaleOpen(false)` and nominate a replacement collection owner with `transferCollectionOwnership(address)`. The designated owner must call `acceptOwnership()` on the collection to finish returning custody.

## Pending transactions and reorganizations

Each release step waits up to three minutes for a canonical receipt with three confirming successors. A timeout leaves the signed attempt in the private journal. Rerun the same step to check both the original and any replacements. The runner can rebroadcast the newest journaled bytes when an attempt is missing. It stops on an unknown occupant of the nonce.

To increase a pending transaction’s gas price, explicitly identify the step (`deploy`, `nominate`, `accept` or `open`), its most recent signed hash, and the exact new legacy gas price in wei.

```sh
npm run dmx-sale:release -- replace STEP PREVIOUS_TRANSACTION_HASH EXACT_GAS_PRICE_WEI
```

The new price must exceed the previous price by at least 10%, cover the current gas quote, and fit both release fee ceilings. The transaction retains the sender, chain, nonce, destination, payload, value and gas limit. Each nonce contributes its largest signed maximum fee to the combined budget. Repeating a replacement with the same hash and price resumes it while it is the most recent attempt. A subsequent increase names the replacement hash. A superseded request stops for reconciliation.

Before checking the chain, the release runner verifies every signed attempt and binds each saved proof to an attempt for the same step. This includes the original unnumbered record and each numbered revision. A restore must contain the signed bytes for historical winners, including transactions later displaced by a reorganization. A newly signed step can resume before its first proof exists. Repeated proofs for the same inclusion must agree across the entire journal. Transactions mined together share the final state of that block. The verifier checks later phases against the signed steps and their ordered, successful receipts. Once a winning receipt is canonical, archived proofs at other heights within the verification snapshot must belong to orphaned blocks.

Either signed transaction can win. The receipt observer checks all known hashes against the canonical chain before accepting the winning receipt. If a previously confirmed transaction is re-included or a different journaled hash wins after a reorganization, rerunning the release step records a new numbered proof alongside earlier evidence. `verify` reads the current canonical proof without signing or broadcasting. Run the corresponding release step to save a revised local proof before publishing updated evidence.
