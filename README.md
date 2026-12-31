# mons.shop

React + TypeScript storefront for physically redeemable NFT drops. Solana minting
uses the box-minter program and MPL Core assets. The `/111k_devnet` Ethereum test
collection has its own wallet session, ERC721A crates, artwork, and receipt claims.

## Architecture

- `mons-shop` serves static assets and proxies authenticated `/api/*` requests to
  `mons-shop-api` through a Cloudflare service binding.
- `mons-shop-api` owns inventory, authentication, delivery, claims, Stripe,
  ShipStation, notifications, admin routes, Workflows, and Queue consumers.
- `mons-shop-data` stores public pack-status summaries and events.
- `mons-shop-ops` stores profiles, encrypted saved addresses, session bindings,
  rate limits, and operational controls.
- `mons-shop-commerce` owns orders, assignments, claim codes, checkout state,
  notification outboxes, and delivery recovery journals.
- [`shared/`](shared/README.md) is the runtime-neutral domain core.
  [`shared/deployments.json`](shared/deployments.json) holds the public Solana drops, retired config identities and receipt pools.
  `shared/deploymentRegistry.ts` exposes typed records for the storefront and API projections.
- [`src/shop/`](src/shop/README.md) contains storefront orchestration.
  `scripts/ops/` contains operational utilities.

Server code shares the root dependency graph. Worker bindings, routes, queues,
schedules, and required secrets are declared in `cloud/workers/api/cloudflare.config.ts`.

## Local development

Use Node.js 26.13.0 from `.nvmrc` and npm 12.0.2 from `package.json`.
With nvm, install the project toolchain from the repository root.

```sh
nvm install
npm install --global npm@12.0.2
```

Install the shop dependencies and start the development server.

```sh
npm install
npm run dev
```

Use `npm run latest:check` to check the storefront and both Worker workspaces.
`npm run latest` updates them, installs Playwright’s matching Chromium headless
shell if missing, and runs the repository checks. Set `SHOP_HEADLESS_CHROMIUM`
to use an existing executable or `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` to rely
on a preinstalled browser cache. Both options still run the browser tests.

The wallet adapters and SPL Token require `@solana/web3.js` 1.x. Its Solana
codecs 5.5.1 declare an optional TypeScript 5 peer, so the root override also
accepts the project's TypeScript 6 tooling for that dependency tree.

Development proxies `/api/*` to `https://api.mons.shop`. Set `VITE_MONS_API_ORIGIN`
in the shell or an uncommitted `.env` to use another API. Production release
commands ignore local dotenv overrides. Server secrets must never use `VITE_*`.

For the Ethereum local chain and API, follow [111K setup](scripts/docs/111k_testnet.md).
The [contract project](onchain/ethereum/README.md) contains Solidity dependencies,
contract checks, and gas benchmarks.

## Validation

```sh
npm run check:frontend
npm run check:api
npm run typecheck:tools
npm run typecheck:tests
npm run check:dead-code
npm run test:renderers
npm run check
npm run check:all
```

`npm test` discovers `*.test.ts` recursively under `tests/`, except for the
Foundry suite in `tests/ethereum/`. Put routine tests in
[`tests/features/<feature>/`](tests/features/) and reusable helpers in
[`tests/helpers/`](tests/helpers/). Run a feature or a subdirectory with
`npm run test:feature -- account` or `npm run test:feature -- ethereum/reveal`.
Node test options can follow the directory name.

Use `tests/api/` for API contracts and `tests/integration/` for tests that
exercise Worker code with the storefront or operational tools. Both release
checks include these directories. `npm run test:api` also runs
`cloud/workers/api/test/` and any feature test that imports API Worker source,
including through local helpers. `npm run test:unit` runs the remaining routine
tests. The [test runner](scripts/test-shop.ts) keeps the two suites disjoint.
Native Worker tests live in `cloud/workers/api/runtime-test/`.

Use the [Ops and Data fixtures](cloud/workers/api/test/d1TestDatabase.ts),
[Commerce Worker harness](cloud/workers/api/test/commerceD1Harness.ts) or
[Commerce maintenance fixture](tests/helpers/commerceDatabase.ts) for a fresh
database with the current migrations. [Runtime fixtures](cloud/workers/api/runtime-test/d1Runtime.ts)
apply migrations in the local Worker runtime. Use an earlier schema only to
test historical behavior or a migration, and make the cutoff explicit.

All [Worker releases](scripts/docs/cloudflare_deployment.md#worker-releases)
build from a snapshot and check the packaged output before publication.
The runner verifies the live version and traffic for each selected Worker.

For a [paired Worker release](scripts/docs/cloudflare_deployment.md#paired-worker-releases),
`npm run dry-run:both` validates both packages with the release scanner and
the same nonoverlapping test suites. `npm run deploy:both` runs those checks
and publishes the API followed by the frontend. When the runner offers
`npm run deploy:both:resume -- <release-id>`, use that command to recover
the exact validated package. Use the standalone commands when
releasing only one Worker.

The API checks run up to four test files in parallel. The default Worker runtime
suite runs the 200-request reveal stress test alone so other local Workers
do not compete for its deadline. It then runs the remaining files up to three
at a time. Passing Node test options to `test:api:runtime` or setting them in
`NODE_OPTIONS` runs the suite in one invocation so sharding, global setup and
reporting apply to the whole suite. For a local override, use
`npm run test:api -- --test-concurrency=2` or
`npm run test:api:runtime -- --test-concurrency=1`. Run `npm run check:api`
for release validation including the deployment dry run.

`check` and `check:frontend` run `npm run build:shop:tested` to build the storefront
and run the Chromium history suite against `dist/`. For `dry-run:frontend` and
`deploy`, Chromium and the release scanner both read the packaged Worker assets.
The standalone `npm run test:shop:history` builds in memory and leaves `dist/` alone.
The suite checks startup, navigation and Stripe returns using local fixtures to
delay shop loading, DMX guest authentication and order lookups. Install Chromium with
`npx --no-install playwright install chromium` or set `SHOP_HEADLESS_CHROMIUM`
to an existing Chromium executable.

Keep tests that invoke Foundry in `tests/ethereum/`. Routine tests can run without
Foundry. Both `npm run test:ethereum` and `npm run check:all` run the integration
suites after the Solidity checks. To run the local deployment, Tarot
credential rebinding, and receipt redemption tests independently, put `forge`,
`anvil`, and `cast` on your `PATH`. Install Solidity 0.8.38 locally because Forge
builds offline. From the repository root, install the [contract dependencies](onchain/ethereum/README.md#check)
separately and run the tests.

```sh
npm ci --prefix onchain/ethereum --ignore-scripts
node --import tsx --test 'tests/ethereum/**/*.test.ts'
```

`npm test` and `npm run check:frontend` require a POSIX environment with
`/bin/sh`, `mkfifo`, and a temporary filesystem that supports Unix permissions
and named pipes. On Windows, run these checks with Linux Node and npm in WSL.

`check` is the routine repository gate: generated schema and Worker types,
frontend, API, and strict operational-tool typechecks, TypeScript unit/runtime tests,
portable renderer tests, Rust host tests, dead-code checks, production bundles,
and Worker startup validation. Frontend/tool tests use a separate TypeScript
configuration that inherits the same strict checking as repository tools.
`dry-run:frontend` and `dry-run:api` validate deployment bundles without publishing.

`check:all` adds DMX sale and redemption tooling tests (`npm run test:dmx-ops`),
Solidity and gas checks, nested Ethereum TypeScript tests,
extended contract invariants, the 111K lifecycle and reveal E2E, the pre111K
relic reservation E2E, both local Tarot claim and redemption suites (Sepolia
and mainnet configurations), Solana SBF, and native renderer tests.
It requires the pinned root and Ethereum npm dependencies, Cargo, Anchor/Solana
SBF tooling, Foundry (`forge`, `anvil`, and `cast`), and the
[native renderer's pinned macOS runtime](scripts/mi-note-video/README.md#prerequisites),
Blender, Swift/Metal, and FFmpeg for the other native renderer suites.
Ethereum E2E also requires CDN access or its configured local metadata directory.
Missing prerequisites fail the command. Fixture-writing and lockfile-sensitive
checks run in disposable copies of the current source. Public-RPC
[fork tests](onchain/ethereum/README.md#seaport-trading) remain opt-in.

`test:renderers` runs the portable Node and Python regression suites for canvases,
eggs, acrylic frames, and knives without Blender or GPU tools. Python 3 and a POSIX
host are required. `test:renderers:native` runs the remaining native suites, the
approved A Light canvas reproduction, acrylic preset verification, and pinned
Mi Note renderer tests; `check:all` includes this tier after the routine gate.
Set `PYTHON` or `BLENDER_BIN` to select those executables. Neither tier accepts
skipped Python tests, and unregistered renderer suites fail validation.

After catalog or schema changes, run `npm run generate:db` and
`npm run check:db-generated`. Keep applied SQL and recorded schema checksums
immutable. Knip discovers supported commands from `package.json`; dynamic
configuration entry points are declared in `knip.ts`.

Use the [resumable 111K release runner](scripts/docs/111k_reveal_ops.md#mixed-allocation)
to rehearse and activate a checked catalog package. It verifies publication,
observes the scheduler, checks cleanup, [archives the generated files](scripts/ethereum-metadata/reveal-assets/111k_devnet/README.md#release-archives)
and updates the mainnet release index. For manual index repair,
`npm run generate:release-index` updates the mainnet catalog row in
[`releases/README.md`](releases/README.md) using completed `verification.json` summaries
and preserves historical captions. `npm run check:release-index` checks for index
drift as part of `npm run check`. The release workflow owns verification.

`npm run check:dead-exports:production` checks Knip findings against TypeScript
references in tests, scripts and Vite configurations. Named exports used only
by tests need no baseline entry. Removing the last test reference brings the
finding back.

The checker and test runner resolve local URL imports, including aliases of
`import.meta.url`. They keep references inside cache query strings when
resolving the module path. When a conditional import or deferred loader can
select several modules, the runner includes possible Worker dependencies in
the API suite. A tool keeps the exports it reads from each possible target
under review. A test needs a definite target for an automatic exemption.

Keep Worker entry points, tooling exports and compatibility APIs in
[`scripts/lib/productionExportsBaseline.mjs`](scripts/lib/productionExportsBaseline.mjs)
with a reason and a current configuration, tool or guide. The cited tool
must use the recorded export. The checker matches each operator service
binding to its named Worker and follows registered exports to their
implementations. These checks also apply when tests use the export.

Run `node scripts/check-production-exports.mjs --update` to prune resolved
entries. If Knip changes the namespace or issue kind for a reviewed symbol,
review the new finding and update its entry explicitly.

## Current product state

Mi Note mainnet minting and unpacking are live. Preorder checkout is closed on
mainnet and devnet. All Mi Note cards use the same inventory and shipping
paths. Permanent card claims remain in Commerce. The `/wip` routes remain available.
See [Mi Note preorders and inventory](scripts/docs/mi_note_preorders.md).

The active 111K Sepolia configuration and maintenance controls are documented in
[111K setup](scripts/docs/111k_testnet.md); the
[v17 release](releases/111k-sepolia-v17/README.md) records its deployment.
Metadata JSONs on public R2 at `cdn.mons.shop` are authoritative for both the shop
and local development, with permissive CORS and `no-store` caching. No local artwork
generator or metadata server is used; see [111K metadata](scripts/docs/111k_metadata.md).
Release evidence describes the recorded verification time, not live service state.

## Operations and reference

| Task | Canonical guide |
| --- | --- |
| Deploy Workers, configure secrets, inspect D1 | [Cloudflare deployment](scripts/docs/cloudflare_deployment.md) |
| Pause/drain, bootstrap, inspect or recover Commerce | [Commerce operations](scripts/docs/commerce_operations.md) |
| Sessions, staff access, address encryption | [Authentication and access](scripts/docs/app_auth.md) |
| Packing, notifications, chargebacks, admin recovery | [Fulfillment operations](scripts/docs/fulfillment_operations.md) |
| Manually requested commercial invoices | [Commercial invoice template](scripts/invoice/README.md) |
| Receipt claims and retry recovery | [Receipt claim Workflow](scripts/docs/receipt_claim_workflow.md) |
| Solana deployments and metadata compatibility | [Solana deployment](scripts/docs/solana_deployment.md) |
| New drop configuration | [Typed drop templates](scripts/newDrops/README.md) |
| Mi Note inventory, deployment, pack layouts | [Inventory](scripts/docs/mi_note_public_inventory.md), [deployment](scripts/docs/mi_note_drop_deployment.md), [pack layouts](scripts/docs/mi_note_pack_setups.md) |
| Ethereum relic reservations and withdrawals | [pre111k](scripts/docs/pre111k.md) |
| Ethereum checkout | [111K checkout](scripts/docs/111k_checkout.md) |
| Ethereum metadata and CDN | [111K metadata](scripts/docs/111k_metadata.md) |
| 111K web images and companion URLs | [111K Web Assets](scripts/docs/111k_web_assets.md) |
| Ethereum unpack reveals | [111K reveals](scripts/docs/111k_reveal.md) |
| Mainnet integration and artwork media | [111K mainnet for VVV](scripts/docs/111k_mainnet_vvv.md) |
| Hatch 111K eggs from an updated `111k.json` | [Egg hatching workflow](scripts/docs/111k_reveal_ops.md#mixed-allocation) |
| Ethereum reveal registration and operations | [111K reveal operations](scripts/docs/111k_reveal_ops.md) |
| Metadata fields | [Drop metadata](scripts/docs/drop_metadata.md) |
| One-off Worker-signed transactions | [Worker transactions](scripts/docs/worker_transactions.md) |
| Card video rendering | [Native Mi Note renderer](scripts/mi-note-video/README.md) |
| Canvas artwork rendering | [Approved A Light renderer](scripts/painting-canvas/README.md) |
| Completed releases and retired operations | [Release index](releases/README.md) |

API deployment runs checks, applies migrations, verifies [database readiness](scripts/docs/cloudflare_deployment.md#api-worker),
and publishes the Worker. Use the [Commerce maintenance procedure](scripts/docs/commerce_operations.md#pause-and-resume-maintenance)
when a change requires paused consumers. Frontend publication follows the API.
Production rollout is a separate operation from local validation.

Private operation evidence and disposable source caches follow the
[local artifact policy](scripts/docs/local_artifacts.md). Use `npm run artifacts -- init`
for new evidence storage and `npm run clean:cache` to inspect the bounded cleanup plan.
