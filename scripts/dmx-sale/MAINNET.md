# DMX mainnet rollout

## Stage the public mint with purchases disabled

The public rollout uses the deployed V2 controller, the original collection,
0.13 ETH per native mint and USD 199 per Stripe card plus applicable tax.
The storefront visibility setting lives in OPS and defaults to hidden for each
controller. The contract, live Stripe admission and inventory redemption can
all operate while the mint page shows **Mint unavailable** with purchases disabled.
Older frontends show Soon / Notify Me while hidden.

### Mainnet price update

The price operation journals one administrator call to the existing V2 controller.
It verifies the finalized price-change event and the current contract price. The
API reads that price for native purchases. New Stripe sessions use the API's
mainnet unit-amount binding. Existing checkouts retain their original amounts.

```sh
npm run dmx-sale:mainnet-price -- prepare --maximum-fee-wei 1000000000000000
npm run dmx-sale:mainnet-price -- apply --plan-id <frozen-plan-id>
npm run dmx-sale:mainnet-price -- verify
```

### Open with gas-payer funding deferred

Use this sequence when both gas-payer top-ups are scheduled for later.
Keep the mainnet per-job fee limits at their approved values, enable
`ETHEREUM_DMX_MAINNET_STRIPE_ENABLED`, and deploy the API with
`npm run deploy:api`. Verify `npm run dmx-sale:storefront -- status` and
`npm run dmx-sale:mainnet-browser -- --stage prepared-enabled`.

```sh
npm run dmx-sale:mainnet-public -- quote-deferred
npm run dmx-redemption:activate -- prepare --network mainnet --maximum-fee-wei <approved-activation-ceiling>
npm run dmx-redemption:activate -- activate --network mainnet
npm run dmx-redemption:activate -- verify --network mainnet
npm run dmx-sale:mainnet-public -- prepare-open --quote-id <approved-deferred-quote-id>
npm run dmx-sale:mainnet-public -- open --quote-id <approved-deferred-quote-id> --plan-id <plan-id>
npm run dmx-sale:mainnet-public -- verify --quote-id <approved-deferred-quote-id>
```

Quote and approve the two administrator gas ceilings before signing. The
administrator needs to cover the activation and opening transactions even
with deferred funding. To recheck an existing budget, pass
`--maximum-activation-fee-wei` and `--maximum-opening-fee-wei` to
`quote-deferred`.

Verify the hidden live page, finalized native mint and inventory redemption:

```sh
npm run dmx-sale:mainnet-browser -- --stage unfunded
npm run dmx-sale:mainnet-staged-acceptance -- run --defer-allocator-funding
npm run dmx-sale:mainnet-observe -- --directory .operations/dmx-sale-mainnet-opening-v1 --version-id <live-api-version> --after-ms <opening-cutoff-ms>
npm run dmx-sale:mainnet-staged-acceptance -- verify --defer-allocator-funding
```

Native buyers can mint directly once the opening is included. New Stripe
sessions require the allocator to cover the requested quantity within its fee
cap. The one-card probe verifies the exact pre-payment rejection and absence
of a Commerce checkout. Its read-only recheck reports current balance or fee
limitation after the scheduler interval. Resume with the private
`.operations/dmx-sale-mainnet-opening-v1/prices-130000000000000000-19900/acceptance-unfunded/` journal.
An eligible top-up takes effect on the next admission check.

To add a chosen amount after opening, quote each payer separately and use
the matching funding command with the approved refill ID. Refills follow
the active mainnet controller. V3 quotes use its imported stock and current
ETH price. The opening journal and prior V2 payments keep their original
controller. Obtain a fresh quote after a controller handoff.

```sh
npm run dmx-sale:mainnet-public -- quote-refill --payer allocator --amount-wei <principal>
npm run dmx-sale:mainnet-public -- fund-allocator --quote-id <approved-allocator-refill-id>
npm run dmx-sale:mainnet-public -- quote-refill --payer relayer --amount-wei <principal>
npm run dmx-sale:mainnet-public -- fund-relayer --quote-id <approved-relayer-refill-id>
```

After the first opening signature, `open` and `verify` recover the original
plan and quote IDs from the private journal. For a refill, retry the same
payer and quote ID until the exact transfer finalizes. Verification checks
the canonical recipient, value, fees and nonce even if the payer spent gas
in the meantime. Choose a fresh refill amount and quote for each additional
transfer.

Deferred quotes show the balance needed to cover the two signed fee ceilings
and the minimum projected initial balance at the observed base fee and tip.
The latter uses the estimated activation expenditure followed by the padded
opening gas reservation. Each signer reduces its EIP-1559 offer to the
available wallet balance and approved ceiling, provided the current base
fee and tip fit. The fresh checks immediately before signing and broadcasting
use current chain conditions.

When live checkout is funded and its fees fit, run the funded live-session
acceptance below. Storefront publication uses the same `show` command in
either funding mode.

### Open with a full-pool gas reserve

1. Publish the API with `npm run deploy:api` and the frontend with
   `npm run deploy`. Check `npm run dmx-sale:storefront -- status` and run
   `npm run dmx-sale:mainnet-browser -- --stage prepared`. Inspect the
   real chain configuration at `/api/ethereum/dmx-sale/mainnet/state`.
   The storefront reads the separate `/api/ethereum/dmx-sale/mainnet/config`
   response, including in tabs opened before this rollout.
2. Run `npm run dmx-sale:mainnet-v2-fork` and
   `npm run dmx-redemption:fork -- --network mainnet`. Use the generated
   V2 rehearsal file to obtain a production quote.

   ```sh
   npm run dmx-sale:mainnet-public -- quote --fork <fresh-v2-rehearsal.json>
   ```

   Review the administrator top-up and four operation fee ceilings, the Stripe
   allocator transfer and the sponsored-claim relayer transfer. The quote
   prices 499 individual Stripe allocations and 499 claims at current fees,
   accounts for signed commitments and checks the 15-card allocation limit.
   A wallet reserve is available for future transactions. Gas is spent as
   those transactions are included. Obtain approval for the quoted transfers
   and per-job fee ceilings, then verify the administrator has the required ETH.
3. Use the approved quote ID to fund each gas payer. Resume the same commands
   until each transfer reaches finality. Activate redemption while the sale
   is closed and verify the finalized state against its private journal.

   ```sh
   npm run dmx-sale:mainnet-public -- fund-allocator --quote-id <approved-id>
   npm run dmx-sale:mainnet-public -- fund-relayer --quote-id <approved-id>
   npm run dmx-redemption:activate -- prepare --network mainnet --maximum-fee-wei <approved-redemption-ceiling>
   npm run dmx-redemption:activate -- activate --network mainnet
   npm run dmx-redemption:activate -- verify --network mainnet
   ```

4. Set the mainnet allocation and claim fee ceilings to the approved amounts
   and enable `ETHEREUM_DMX_MAINNET_STRIPE_ENABLED` in the API release.
   Deploy with `npm run deploy:api`. The contract's closed state still gates
   new checkout. Prepare the opening, verify its pinned identity and fees,
   and use its plan ID to open the sale. Resume the signed operation through
   finality and reconcile any cards sold during verification.

   ```sh
   npm run dmx-sale:mainnet-public -- prepare-open --quote-id <approved-id>
   npm run dmx-sale:mainnet-public -- open --quote-id <approved-id> --plan-id <plan-id>
   npm run dmx-sale:mainnet-public -- verify --quote-id <approved-id>
   npm run dmx-sale:mainnet-browser -- --stage open
   npm run dmx-sale:mainnet-staged-acceptance -- run
   npm run dmx-sale:mainnet-observe -- --directory .operations/dmx-sale-mainnet-opening-v1 --version-id <live-api-version> --after-ms <opening-cutoff-ms>
   npm run dmx-sale:mainnet-staged-acceptance -- verify
   ```

   The quote retains each deployed per-job fee ceiling when it covers the
   current estimate. Otherwise it proposes the amount needed for a 15-card
   allocation or an individual sponsored claim. Opening verifies that the
   deployed caps cover current estimates and fit the approved upper bounds.

   For an expired unsigned opening offer, rerun `prepare-open` with the
   approved quote ID and use its new plan ID. If the approved fee ceiling or
   funding target is insufficient, obtain a new full-pool quote and approval.
   Run both funding commands with the new ID. Each payer has a journal per
   quote, earlier signed transfers must be reconciled through finality, and
   each supplemental transfer is bounded by its approved deficit. A wallet
   that already covers the new target needs zero additional funds. This also
   recovers an expired unsigned funding offer.

   For a signed offer, resume the exact opening plan or funding quote that
   produced it. Both commands reuse the stored bytes and check the canonical
   receipt and administrator nonce before any rebroadcast. If the saved fee
   cannot clear the current base fee, wait and resume when it can. If a fee
   replacement is needed, preserve the journal, inspect the canonical nonce,
   transaction and receipt, then obtain separate approval for an explicit
   same-nonce replacement and its budget. This tool supports exact-byte
   recovery and does not submit fee replacements. Never start another
   spending operation against an unresolved nonce.

   The checkout check creates and expires one unpaid live session and resumes
   that session from its private journal. Verify a successful scheduler cycle
   including `dmxRedemptions`. Keep signed bytes, session identifiers,
   and raw logs under `.operations/`.

At launch, run `npm run dmx-sale:storefront -- show`. Confirm the live page
shows the vending machine, ETH mint, card checkout and holder inventory.
`npm run dmx-sale:storefront -- hide` disables storefront purchases while keeping
the mint page visible. Both commands affect only storefront visibility, not
on-chain admission. Browser staging checks require the storefront to be hidden;
use `--stage rehearsal --build-dir dist` to test the transition locally after launch.

## Original closed deployment

The mainnet release deploys the reviewed `DMXSaleControllerV2` against the existing
DMX collection. It sets the native unit price to **0.12 ETH** and leaves the sale
closed. Mainnet Stripe is configured at **USD 200 per card plus applicable tax**,
with admission disabled. `/divination_machina_x` shows the mint page with purchases
disabled. Existing eligible NFC claims stay available.

This runner has no opening command. Opening the contract and enabling mainnet
Stripe require a later explicit instruction.

## Build and rehearse

```sh
(cd onchain/ethereum && forge build --offline src/DMXSaleControllerV2.sol)
node --import tsx --test scripts/dmx-sale/mainnet-state.test.mjs scripts/dmx-sale/mainnet-transactions.test.mjs scripts/dmx-sale/mainnet-allocator.test.mjs scripts/dmx-sale/mainnet-release.test.mjs scripts/dmx-sale/mainnet-v2-fork.test.mjs
npm run dmx-sale:mainnet-v2-fork
```

The fork runner permits upstream reads only. Every simulated deployment,
purchase, allocation, and claim runs on loopback Anvil. Do not temporarily open
mainnet or consume its sale inventory for acceptance.

After the ownership handoff, the same command reuses the deployed V2 controller
at the current finalized block. It verifies the published runtime, canonical
handoff evidence, owner, allocator, price, and untouched closed inventory before
exercising the local purchase and claim flows.

## Operator and preparation

```sh
npm run dmx-sale:mainnet-allocator -- init
npm run dmx-sale:mainnet-allocator -- address
npm run dmx-sale:mainnet-allocator -- provision
npm run dmx-sale:mainnet -- prepare --allocator <verified-address> --maximum-fee-wei <existing-wallet-budget> --defer-allocator-funding
```

The allocator uses the external encrypted keystore
`~/.foundry/keystores/mons-shop-dmx-mainnet-allocator`. The private profile in
`.operations/dmx-mainnet-allocator/` contains its public address and credential
references. Provisioning decrypts the key in memory, pipes it to the Cloudflare
CLI's standard input, and discards CLI output.

The owner uses the established external administrator keystore after deriving
and verifying its address. `prepare` performs no signing or broadcast. It checks
the original mainnet credential identities, each reserved card's stored
revocation timestamp, claim authorization expiry, permanent issuance, owner,
nonces, balances, and current fees. It freezes the unchanged V2 artifact and exact
four-step release under `.operations/dmx-sale-mainnet-v2/`.

The maximum gas price is bounded by the current quote and the supplied total
wallet budget. A budget that cannot cover current base fee plus priority fee is
rejected. Every step is re-estimated and simulated before signing or rebroadcast.
Do not send unrelated administrator transactions while its nonces are frozen.

Allocator funding is explicitly deferred for this rollout. The release records
that choice and permits an unfunded allocator while all purchasing stays closed.

## Deploy closed and resume safely

```sh
npm run dmx-sale:mainnet -- run
npm run dmx-sale:mainnet -- verify
npm run dmx-sale:mainnet -- finalize
```

`run` deploys V2, nominates it as collection owner, accepts ownership, and sets the
allocator. It does not open sales. The individual `deploy`, `nominate`, `accept`,
and `allocator` commands resume the corresponding step against the same journal.
Signed bytes are saved before broadcast and reused on interruption. Unknown nonce
occupants, changed reservations, altered signed fields, insufficient balances,
or exceeded fee caps stop execution.

`verify` is read-only. It checks canonical transaction fields and receipts,
runtime, ownership, price, reserved inventory, zero allocations, and closed state.
It reports `complete: true` only after all four transactions are finalized.
After finality, use `finalize` to retain the immutable `closed-complete.json`
record. This reads chain state and writes the local proof without signing or
broadcasting.

## Publish and accept the closed application

Apply the additive mainnet OPS activation migration. Preserve the existing
credential rows and Sepolia tables. Set mainnet controller address, deployment
block, and block hash from verified deployment evidence; keep
`ETHEREUM_DMX_MAINNET_STRIPE_ENABLED=false` and unit amount `20000`.

Use `npm run deploy:api:full` for the changed persisted payment/activation
semantics and complete the separate OPS checks. Publish the validated frontend.
Verify desktop/mobile disabled mint controls, direct checkout rejection, closed on-chain calls,
existing eligible NFC status, and reserved credential fences. Observe the
five-minute reconciliation schedule and retain aggregate evidence and private
recovery journals.

For later fixes that leave persisted schemas and row semantics unchanged, use
`npm run deploy:api` with its bounded readiness checks. Do not repeat the full
Commerce audit solely for an application deployment.

```sh
npm run dmx-sale:mainnet-source -- sourcify submit
npm run dmx-sale:mainnet-source -- sourcify verify
npm run dmx-sale:mainnet-source -- etherscan submit
npm run dmx-sale:mainnet-source -- etherscan verify
npm run dmx-sale:mainnet-acceptance -- run
npm run dmx-sale:mainnet-browser
npm run dmx-sale:mainnet-observe -- --version-id <deployed-api-version> --after-ms <frontend-publication-time-ms>
npm run dmx-sale:mainnet-acceptance -- verify
```

Source verification submits only the frozen compiler sources, settings,
constructor arguments, and public deployment identity. Pending verification jobs
return exit code 2; use `status` and resume the same job. Etherscan uses the existing
`ETHERSCAN_API_KEY` credential reference.

Closed acceptance requires `closed-complete.json`. It retains one private guest
session, verifies a checkout rejection without a provider session, and checks
original NFC status samples. `verify` after the scheduler interval does not create
another checkout probe or submit any claim transaction.

Acceptance and browser checks read the currently deployed API version and
bindings before and after their checks. They verify disabled admission, the
USD 200 price, the controller deployment identity, and existing claim settings,
and reject deployment or binding changes during verification. Historical
`api-deployed.json` evidence remains unchanged; fresh observations are retained
as separate private records.

The browser check uses fresh desktop and mobile contexts and verifies the served
bundle against the tested build. The scheduler observer filters the deployed API
version and requires a successful cron after the publication cutoff, with all
reconciliation jobs reporting no failures. Its raw tail logs remain
private.

## Fund before a later opening

After the closed release is complete, an explicitly authorized funding operation
can use:

```sh
npm run dmx-sale:mainnet-allocator -- fund --target-balance-wei <target> --maximum-fee-wei <fee-cap>
```

Funding is blocked while deployment nonces are frozen and unfinished. It resumes
its original journal, verifies finality, and never sends a second transfer merely
because confirmation is delayed. Verify allocator readiness and fresh release
state before any separately authorized opening.
