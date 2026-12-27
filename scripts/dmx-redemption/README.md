# DMX inventory redemption

Inventory redemption uses the existing DMX collection. The holder calls
`redeem(inputCardIds, [], quote, signature)` with themselves as both wallet and
recipient, zero fee, config ID zero and transaction value zero. The collection
burns the selected cards and mints their redemption receipts. It leaves the
original NFC receipts unchanged. No replacement collection or fee configuration
is needed.

The API uses the existing network authorization signer references,
`ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET` and
`ETHEREUM_TAROT_MAINNET_SIGNER_SECRET`. Redemption admission follows
`redemptionsPaused`, independently of sale and mint pauses. Delivery publication,
buyer email and fulfillment require canonical finalized redemption proof on
both networks.

## Validate and rehearse

```sh
node --import tsx --test scripts/dmx-redemption/*.test.mjs tests/features/dmx/dmxMetadata.test.ts
node --import tsx scripts/dmx-redemption/fork.mjs --network sepolia
node --import tsx scripts/dmx-redemption/fork.mjs --network mainnet
```

The fork commands use the verified collections and configured controllers at a
fresh finalized block. If redemption is already active, the rehearsal first pauses
it inside the local fork. Their upstream proxy only permits reads. Activation,
purchases, disposable signer installation and redemptions execute on loopback
Anvil. Rehearsals verify owner-only activation, paused and wrong-holder
rejection, two-card zero-fee redemption, receipt ownership, original NFC receipt
custody, replay rejection and unchanged sale controls. Evidence is written under
`.cache/dmx-redemption/`; no real signing key or public transaction is used.

## Publish the receipt metadata

The v2 metadata manifest adds 777 redemption receipt JSONs at IDs
`1000777` through `1001553`. Existing card, NFC receipt and collection metadata
remain byte-identical. The receipt JSONs reuse the approved receipt PNGs and
include the original card traits. Historical v1 manifests remain readable.

```sh
npm run tarot:ops -- metadata-generate --directory .cache/dmx-metadata/redemption-v1
npm run tarot:ops -- metadata-publish --directory .cache/dmx-metadata/redemption-v1
npm run tarot:ops -- metadata-verify --directory .cache/dmx-metadata/redemption-v1
```

Use `metadata-publish` for this additive release: it verifies and skips exact
existing objects, adds missing objects conditionally, and resumes its private
journal. `metadata-update` is for changing a complete existing catalog and does
not admit missing new objects. Complete storage and public-byte verification
before enabling redemption. These URLs are shared by Sepolia and mainnet;
publishing them does not activate mainnet redemption or issue NFTs.

The verified v2 per-object baseline is retained at
`releases/dmx-redemption-v1/metadata-manifest.json`. Use that file as
`--previous-manifest` for the next metadata update; the earlier v8 manifest
does not include redemption receipts.

## Activate Sepolia

Deploy and verify application support before activation. Discover and freeze the
active storefront identity, current collection/controller runtime, ownership,
signer, sale controls, administrator nonce and fee offer:

```sh
node --import tsx scripts/dmx-redemption/activation.mjs prepare --network sepolia --maximum-fee-wei <budget>
node --import tsx scripts/dmx-redemption/activation.mjs activate --network sepolia
node --import tsx scripts/dmx-redemption/activation.mjs verify --network sepolia
```

The budget is an integer in wei and cannot exceed the existing 0.005 Sepolia ETH
per-transaction ceiling. The sole administrative call is
`setRedemptionsPaused(false)` on the current controller. The established external
administrator keystore and Keychain reference are reused through
`scripts/dmx-sale/signing.mjs`. No private key is written to repository files,
arguments or output.

The default journal is `.operations/dmx-redemption-sepolia-v1/`. Signed bytes are
stored before broadcast. A 55-second observation timeout leaves them recoverable;
rerun `activate` with the same journal. Do not make a second operation merely
because confirmation is delayed. `complete: false` means finality is still
pending. Rerun `activate` after finality to save the completion record, then run
read-only `verify`. Unknown nonce occupants, changed controls or exceeded frozen
fees stop activation.

An unsigned stale plan can be replaced by preparing a new explicit
`--directory .operations/<new-operation>` after inspecting the original. Never
discard or replace a signed unfinished journal.

Sepolia activation and smoke submission use the same administrator nonce lock as
allocator funding, Safe sponsor funding, sale replacement and native acceptance.
Run these commands from the checkout that holds their `.operations/` journals.
Finish any running older administrator command before switching to the updated scripts.
An interrupted signature in a custom operation directory also reserves its nonce.
Resume the indicated journal when its nonce is still open. Once the finalized
administrator nonce passes it, the next operation can proceed.

The existing Sepolia native acceptance holder can exercise the live inventory
flow without buying another card. Its card is recorded privately in
`.operations/dmx-sale-sepolia-v2/native-acceptance/purchase-complete.json`, with
the administrator as holder. Recheck ownership before use. Resume a single
application redemption request through finality, verify one delivery order,
receipt ownership and buyer notification, and observe the scheduled recovery
cycle without duplicate publication. Preserve testnet shipping-label and
production-shipper notification guards.

The resumable live smoke helper uses that exact existing card and the holder's
latest existing encrypted shipping address with email. Its `freeze` command
performs a bounded profile read and writes only the private operation; it creates
no contact details, login, quote or transaction. After application deployment
and included activation, run:

```sh
npm run dmx-redemption:smoke -- freeze --maximum-fee-wei <budget>
npm run dmx-redemption:smoke -- prepare
npm run dmx-redemption:smoke -- submit
npm run dmx-redemption:smoke -- verify
```

`prepare` signs the standard wallet login through the external keystore and
freezes the exact API request, quote and calldata. `submit` validates the quote
signer, holder, selection and zero value, freezes the next free administrator
nonce and bounded gas offer, saves signed bytes, then broadcasts one redemption.
It can follow activation after the activation transaction has canonical inclusion
and three successors; latest and pending nonces must agree before signing.
Neither command opens mainnet or changes shipping status.

Resume the same command after a timeout. `verify` reconciles the existing API
request, verifies finality and receipt ownership, checks the holder shipment,
fulfillment read model, unchanged address snapshot and one buyer-only outbox.
It sends no new wallet transaction. After five minutes, run:

```sh
npm run dmx-redemption:smoke -- observe
```

This rechecks the same order and outbox for duplicates. Separately retain the
deployed Worker's successful scheduled reconciliation and
`notification_email_sent` log for the private buyer job ID. An outbox marked
queued proves queue publication; provider delivery is established by the email
consumer log. All smoke recovery data stays in
`.operations/dmx-redemption-sepolia-v1/smoke/`.


If a quote expires before anything is signed, preserve that directory and create
a replacement only after the API confirms the old request has finalized as
failed. If the original signed transaction is unmined after its quote expires
at finality, explicitly cancel its nonce with a zero-value Sepolia administrator
self-transfer. This command signs and broadcasts using the selected smoke journal.

```sh
npm run dmx-redemption:smoke -- cancel --replace-hash <original-signed-hash> --gas-price-wei <exact-wei>
npm run dmx-redemption:smoke -- cancel
```

Use the same `--directory` for custom journals. The first command fixes a
21,000-gas cancellation at the original nonce within the remaining smoke budget.
The second resumes its saved transaction and checks which hash finalized.
To raise the fee, repeat the first command with the latest cancellation hash
and a gas price at least 10% higher. Once finality is reported, run `verify`.

A signed attempt can be retried after its exact redemption reverted at finality
or its journaled cancellation finalized, the old order is unused and expired,
and the holder still owns the card. The holder, card and address stay frozen,
and the retry budget accounts for the actual fee of the transaction that consumed the nonce.

```sh
npm run dmx-redemption:smoke -- retry --from .operations/dmx-redemption-sepolia-v1/smoke --directory .operations/dmx-redemption-sepolia-v1/smoke-retry-1
npm run dmx-redemption:smoke -- prepare --directory .operations/dmx-redemption-sepolia-v1/smoke-retry-1
npm run dmx-redemption:smoke -- submit --directory .operations/dmx-redemption-sepolia-v1/smoke-retry-1
```

Use the same `--directory` for subsequent `verify` and `observe` commands. Each parent records one successor before the child source is written. Resume an interrupted retry with the same `--directory`; if that successor later fails, retry from its directory. Retrying an older parent into another directory is rejected so previously spent gas cannot be forgotten. Retry
never replaces an unresolved or successful signed attempt and never changes the
original journal. Verification returns `terminal: true` with an explicit reason
for a failed attempt, and `retryEligible` states whether the safe retry checks
have passed. An exhausted budget requires an explicitly authorized new budget.

## Mainnet controller handoff and activation

Redemption stays on the original collection when ownership moves from V2 to
V3. An active collection needs no new activation. Run these read-only checks
to inspect the live controls and verify the original activation separately.

```sh
npm run dmx-redemption:activate -- status --network mainnet
npm run dmx-redemption:activate -- verify --network mainnet --historical-v2
```

The status and fork commands follow the version and controller address in
`cloud/workers/api/vars.json`. For V3, they require the matching release at
`releases/dmx-sale-mainnet-v3/deployment.json`. The status check verifies the
active storefront identity and finalized contract state, including the V2
predecessor, initial stock and pricing revision. The fork also checks that
V2 stays closed and its stock and token balance stay unchanged alongside the
V3 discount counter.

Historical verification reads the completed V2 journal under
`.operations/dmx-redemption-mainnet-v1/` and rechecks the finalized receipt
and contract controls at the activation block. This requires archive reads.

Only if redemption is paused and reactivation is explicitly authorized,
prepare and run a bounded operation on the active controller.

```sh
node --import tsx scripts/dmx-redemption/activation.mjs prepare --network mainnet --maximum-fee-wei <budget>
node --import tsx scripts/dmx-redemption/activation.mjs activate --network mainnet
node --import tsx scripts/dmx-redemption/activation.mjs verify --network mainnet
```

V3 uses a separate `.operations/dmx-redemption-mainnet-v3/` journal, EIP-1559
fees, the existing administrator and the same finalized-proof requirements. The activation command
does not open the sale, change price, fund the allocator or enable Stripe. Verify
activation before the separate public-opening operation changes the frozen sale
controls. Mainnet activation and live holder redemption require their explicit
operation instructions.

Retain aggregate release evidence and the private recovery journals. Historical
closed-release verification intentionally expects the original redemption pause;
use this operation's proof for the later activation without rewriting the
accepted deployment evidence.
