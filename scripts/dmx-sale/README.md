# DMX card sale

See [V3 operations](./V3.md) for ETH tier edits and verification of the completed V2 handoff. The
[design document](./V3_PLAN.md) explains the inventory and recovery rules.

For the Sepolia V2 controller and walletless Stripe purchases, use the
[Sepolia operations guide](./REPLACEMENT.md) and
[current release evidence](../../releases/dmx-sale-sepolia-v2/README.md).
The replacement preserves the existing collection and original physical-card
claim links. Paid allocations reactivate only their assigned links after finality.

## Publish the mainnet storefront

The mainnet controller can enable native purchases, Stripe checkout and redemption while `/divination_machina_x` shows the mint page with **Mint unavailable** and disabled purchases. Read `/ethereum/dmx-sale/mainnet/state` on the API for the actual controller state and Stripe availability. The storefront reads `/ethereum/dmx-sale/mainnet/config`, which returns a null controller while hidden. See [mainnet operations](./MAINNET.md).

Check visibility with `npm run dmx-sale:storefront -- status`. To enable storefront purchases, run `npm run dmx-sale:storefront -- show`. To disable storefront purchases, run `npm run dmx-sale:storefront -- hide`; the mint page stays visible. Each command targets the published Ethereum mainnet controller in OPS D1. Visitors see the new state on page load or at the next 20-second storefront poll. The switch works without a deployment or a transaction. Older frontends still show the announcement while hidden.

On the published page, buyers can connect to view their cards and recover pending purchases during a pause. Only a current open, visible sale can accept a new purchase.

The slider and both purchase buttons appear immediately using the 0.13 ETH and USD 199 starting quotes. Early clicks wait for current sale configuration before sending a purchase; a changed price requires another click. A confirmed hidden, paused, sold-out or invalid configuration prevents purchases.

After building, run `npm run dmx-sale:mainnet-browser -- --stage rehearsal --build-dir dist` with Playwright Chromium. This isolated check reads the public deployment selected by the Worker configuration and needs no private journal or credentials. It checks that the storefront disables purchases while hidden, enables them when open, and disables them again when hidden.

For V3, the rehearsal connects a read-only mock wallet and checks two synthetic ETH discount tiers while Stripe stays at USD 199 per card. All API responses are mocked. No transaction or checkout is submitted.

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

Keep the original private journal at `.operations/dmx-sale-sepolia-v1/`.
The [V2 verifier](./REPLACEMENT.md#verify-the-completed-handoff) checks its credential baseline,
including paid activations. Inspect collection issuance with
`npm run dmx-sale:preflight`. Use `npm run dmx-sale:credentials -- check`
to verify the credential set and `npm run dmx-sale:credentials -- readiness`
to check the relayer journal and nonce. Supply `--credential-root PATH`
to readiness if the private Sepolia manifest is in another checkout. Both
commands are read-only. See [credential rebind](../docs/tarot_cards.md#private-credentials)
for replacement deployments.

## Check a wallet purchase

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
