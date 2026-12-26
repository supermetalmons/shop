# 111K hosted checkout

## Current availability

The [storefront](../../src/checkout/config.ts) shows a “coming soon” page at `/checkout`. The return button can still look up an existing checkout and follow its saved destination. The API can create drafts while ordinary 111K writes are enabled, but [redemption signing](../../cloud/workers/api/vars.json) is paused for deliveries and crate-receipt claims. Keep persisted attempts and background reconciliation available during the pause.

The full drop page does not offer delivery or crate-receipt claim entry. A saved checkout reservation or a `checkout_id` return parameter does not lock minting or unpacking on that page. See the [storefront lifecycle](../../src/shop/README.md) for the separate pending-operation rules.

## Shipping flow when enabled

The hosted checkout accepts crates, artworks and unopened relics from `111k_devnet`. Mixed orders support up to 50 items. Relic redemption mints a terminal relic receipt, with no contents claim. Orders are for testing and do not result in physical shipments. Other drops retain their existing redemption flow.

### Open checkout

Navigate the browser to:

```text
https://mons.shop/checkout?drop=111k_devnet&ids=332,553,214&callback_url=https%3A%2F%2Fvvv.so%2F111k-sepolia-test%2Ffloor&state=YOUR_CORRELATION_VALUE
```

Parameters:

| Parameter | Meaning |
| --- | --- |
| `drop` | Exactly `111k_devnet`. |
| `ids` | Between 1 and 50 distinct, positive decimal **onchain token IDs**. Artwork numbers and crate display numbers are not interchangeable with token IDs. |
| `callback_url` | Optional; any path on `https://vvv.so` or `https://www.vvv.so`, or the Mons `/111k_devnet` return route. No query, fragment, credentials, or nonstandard port. Defaults to Mons. |
| `state` | Optional opaque correlation value, up to 512 characters without control characters. Use a fresh random value associated with the initiating request. Never put personal data or authentication credentials here. |

New checkouts accept a callback URL of up to 2,048 characters after URL
encoding. Overlong callbacks fail before a draft is saved. Existing drafts
keep their saved return destination, including Unicode paths accepted under
the earlier limit on the unencoded URL. The saved path stays intact even if
it contains a literal percent sign or an incomplete escape.

A checkout opened on either `mons.shop` or `www.mons.shop` can resume on the
other hostname. The Worker validates the saved callback against the origin
that created the checkout. The caller's origin determines whether the
response includes that callback. VVV status reads omit it.

Mons validates the request, resolves the NFTs from the configured deployment, and replaces the URL with `/checkout/<checkout-id>`. This URL can be reopened without reconnecting a wallet. Selection and return destination are immutable for that checkout.

The visitor connects the wallet that owns every selected NFT, enters a shipping address, and confirms the Ethereum transaction. Connecting on VVV does not automatically connect or authenticate the same wallet on Mons. Checkout provides provider/account switching and revalidates ownership before preparing the transaction.

Preparing a delivery binds the checkout to its wallet and an immutable address snapshot. Changing the address after preparation requires a new checkout. The original signed quote remains valid until its deadline and is still reconciled if it executes.

### Browser return

The Return button navigates to the registered callback with:

| Parameter | Meaning |
| --- | --- |
| `checkout_id` | Opaque Mons checkout identifier. |
| `state` | Original correlation value, if supplied. |
| `result` | `canceled`, `pending`, `success`, or `failed`. |
| `chain_id` | Ethereum chain ID for this checkout. |
| `tx_hash` | Transaction hash when known. |

These parameters are advisory. `pending` can become `success` after the user returns. `canceled` means the visitor left before a known submission; it is not an onchain cancellation and does not revoke an issued quote. Wallet/network timeouts and missing transaction hashes are unresolved rather than definitive failures.

`success` means the transaction has the required confirmations and Mons has durably recorded the fulfillment order. It does not mean a parcel has shipped.

The caller must match `state` to its initiating request, then fetch the authoritative result and compare the drop, chain, contract, token IDs, and bound wallet against its expected selection. Never accept `result=success` from a URL as proof. Treat `state` as a correlation nonce, not as authorization.

## Read the result

VVV can read the sanitized result from its browser or backend:

```text
GET https://api.mons.shop/ethereum/111k/checkout/status?checkoutId=<checkout-id>
```

The response includes `checkoutId`, `dropId`, `chainId`, `contractAddress`, `tokenIds`, item previews, `wallet`, `status`, `orderId`, `transactionHash`, confirmation counts, and the current attempt. New checkout previews omit the attributes array. The token URI serves the full artwork traits. The state is one of:

- `ready`: no signed delivery has been prepared.
- `prepared`: the delivery quote and address snapshot have been saved.
- `submitting`: a wallet submission was started; its outcome is unresolved.
- `pending`: a reported or observed transaction is awaiting confirmation/publication.
- `success`: canonical confirmation and fulfillment publication completed.
- `failed`: the attempt failed, the draft expired, or finalized chain state proved the authorization expired unused.

The endpoint exposes no shipping addresses, email, profile data, claim codes, authentication tokens, or quote signatures. The VVV response omits the Mons browser's return URL. Checkout IDs do not authorize mutations. Responses are not cached; clients must handle rate limits and transient service errors without treating them as transaction failures.

Browsers on VVV send `Origin: https://vvv.so` or `Origin: https://www.vvv.so` automatically, matching the host they are visiting. Server-side requests must include either of these Origin headers; it selects the public response policy and is not an authentication credential.

Only this read endpoint permits VVV browser access. Authentication, address storage, preparation, submission reports, and refresh remain Mons-origin operations. There is no partner webhook in this version. A caller using only an entry link learns the checkout ID on return; if the visitor never returns, Mons still completes the order, but the caller cannot rely on receiving a browser notification.

## Recovery and deployment

The backend persists the checkout/quote link before returning a signature and persists a submission marker before asking the wallet to send. Reported transaction hashes are stored separately from verified chain receipts. The existing event scanner can recover an order even when the browser closes before reporting the hash.

An open checkout refreshes promptly. After departure, the existing five-minute reconciliation schedule completes outstanding work; chain congestion, provider outages, and processing backlogs can take longer. No completion logic relies on unload handlers or the callback page.

Deploy the API before the frontend through the [Cloudflare deployment runbook](cloudflare_deployment.md), applying all pending migrations and required maintenance controls. Disabling new checkout entry must not remove persisted attempts or stop normal reconciliation.

Unprepared checkout drafts expire after 24 hours. Expired drafts without a quote or submission attempt are deleted in bounded scheduled batches; their URLs then return not found. Prepared orders and submission attempts remain available for recovery. Anonymous creation has a separate rate limit from status polling. If another checkout already has an active submission for any of the same NFTs, Mons blocks preparation or another send and provides a link to resume the pending checkout.

Abandoned submissions and unverified contract-wallet failures release their reservations only after a finalized block is past the authorization deadline and proves the order was never redeemed. A timeout alone leaves them pending. An expired attempt reports `failed`, and the visitor can start a new checkout when shipping is enabled. The shipping flow retains pending item reservations across local navigation and tabs to prevent duplicate checkout submissions.

For local development, the internal callback is the same allowed localhost/127.0.0.1 origin at `/111k_devnet`. Production external returns allow every path on the exact HTTPS origins `https://vvv.so` and `https://www.vvv.so`, including `/111k`, `/111k/floor`, `/111k-sepolia-test`, `/111k-sepolia-test/floor`, and `/callback`. Other subdomains are not allowed. Callback registration is centralized in `shared/ethereum/checkout.ts`.
