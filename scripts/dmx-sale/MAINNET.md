# Closed DMX mainnet rollout

The mainnet release deploys the reviewed `DMXSaleControllerV2` against the existing
DMX collection. It sets the native unit price to **0.12 ETH** and leaves the sale
closed. Mainnet Stripe is configured at **USD 200 per card plus applicable tax**,
with admission disabled. `/divination_machina_x` continues to show **Soon** and
**Notify Me**. Existing eligible NFC claims stay available.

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
references. Provisioning passes the secret to Wrangler through captured stdin;
no key is written to the repository, arguments, or logs.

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
Verify desktop/mobile Soon, direct checkout rejection, closed on-chain calls,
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
eleven reconciliation jobs reporting no failures. Its raw tail logs remain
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
