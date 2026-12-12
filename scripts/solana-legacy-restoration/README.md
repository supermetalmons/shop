# Restore the retired Solana drops on the shared minter

This runner prepares and applies the remaining Little Swag Boxes and Poncho Drifella migration. The legacy ProgramData accounts were already closed in transaction `5CmEQJ9s8djMyhnUi548jUsfrKjoLkZAuvsweGeHxgDtnjZxJkY9a39ur3CoWgo4xeoMB1g1S2J1PRtP9TLAKWvy`. Their retained config accounts are immutable read-only import sources. Both collection roots belong to the existing admin.

The runner does not upgrade programs or deploy the application. Preparation, preflight, and verification are read-only on mainnet. Applying a frozen plan requires an explicitly authorized `apply --write` command.

The permanent shared-minter change adds `import_retired_drop`, restricted to the two reviewed source configs. It imports the exhausted counters (333/333 and 207/207), keeps minting disabled, and preserves treasury, supply bounds, labels, and discount settings. The new configs use the already published compact metadata bases.

Each drop is processed in this order:

1. Import its sold-out shared config.
2. Add that config to the existing collection's UpdateDelegate list while retaining the admin.
3. Change live Core box/figure NFT URIs to the compact copies, in deterministic bounded batches.
4. Append the shared program and new config addresses to the existing delivery lookup table.

Existing NFT addresses, names, owners, collection membership, collection metadata, receipt trees, receipt identities, orders, allocation ledgers, and claim history are preserved. Existing compressed receipt metadata is not rewritten. Historical receipt URLs remain valid through application aliases. The runner does not write Commerce, OPS, or DATA databases and does not send notifications.

## Prepare the frozen plan

Use the exact tested **SBPF v3** shared-minter ELF, its `build-report.json`, and the previously verified compact-CDN manifest. Preparation requires the report's artifact hash, source fingerprints, protocol-dependency hashes, and both exact-ELF test suites to match. It then reads current mainnet accounts, verifies retirement and authority bindings, inventories live Core NFTs, rechecks source/compact metadata hashes, and freezes all instruction batches and source fingerprints.

```sh
NO_DNA=1 node --import tsx scripts/solana-legacy-restoration/cli.ts prepare \
  --elf <reviewed-shared-minter.so> \
  --cdn-manifest <verified-cdn-manifest.json> \
  --out .operations/solana-legacy-restoration/mainnet
```

The build report defaults to `build-report.json` beside the supplied ELF; use `--build-report <path>` to select it explicitly. Add `--drop poncho_drifella` or `--drop little_swag_boxes` to prepare only one drop. Without it, Poncho is prepared first, followed by Little Swag Boxes. All bundles must be under the current checkout's `.operations/` directory. An existing plan is never overwritten.

The bundle contains:

- `plan.json` and `plan.sha256`: immutable sources, NFT mappings, account identities, exact instructions, fee limits, rent estimates, and the expected shared-program image.
- `shared-minter.so`: the exact frozen ELF. Source and artifact changes stop later use of the plan.
- `build-report.json`: copied test evidence bound to the plan by its hash. Apply and verification recheck the tested sources and live protocol dependency images.
- `summary.json`: transaction counts and required shared-program upgrade/extension information.
- `preflight.json`: live simulation results, including actual simulated payer/rent effects when supplied by the RPC.
- `journal.json`, `completion.json`, and `verification.json`: resumable execution and verification records.

The plan computes a possible required ProgramData extension, with the current 10,240-byte minimum, but does not send that instruction. Upgrade and any necessary extension are separate reviewed operations through the canonical shared-program upgrade tooling. The deployed image must match the frozen ELF, allowing only zero padding, before `apply` can begin. The repository's `--allow-retired-drop-imports` upgrade-audit option permits only the two reviewed configs to be absent before their imports.

## Read-only preflight

```sh
NO_DNA=1 node --import tsx scripts/solana-legacy-restoration/cli.ts preflight \
  --plan .operations/solana-legacy-restoration/mainnet
```

Before the shared upgrade, preflight explicitly reports `awaiting-shared-upgrade`. It can still simulate the independent Core metadata, delegation, and lookup-table instructions, but does not claim that the new import instruction is available on the old deployed program. After the exact reviewed upgrade, rerun preflight to simulate imports as well.

Core URI updates can return storage rent to their payer when metadata becomes shorter. The per-step simulation report records the admin's balance effect, transaction fee, and net rent refund separately. These effects are distinct from the retired program rent already recovered.

## Apply only after authorization

```sh
NO_DNA=1 node --import tsx scripts/solana-legacy-restoration/cli.ts apply \
  --plan .operations/solana-legacy-restoration/mainnet --write
```

The retained admin is the only signer and fee payer. The existing Worker transaction helper keeps its private key in the external Worker store, simulates each message, journals it before broadcasting, verifies finality, and verifies temporary-signer cleanup. URI batches contain at most eight NFTs and fit the Solana packet and RPC simulation-account limits.

The current signing helper serializes operations and waits for each temporary preview to expire. A plan covering roughly 654 NFTs therefore takes approximately three hours to apply with this transport. This is an operational-duration estimate, not a chain confirmation requirement. The runner prints completed step IDs as it progresses.

Resume an interrupted apply with the **same bundle and command**. A per-bundle PID lock excludes concurrent apply processes. Confirm that a lock's process has stopped before removing only the lock; preserve the plan and all journals.

Worker journals live under `.operations/worker-transactions/` (or an existing matching `.cache/worker-transactions/` location). A signed or unresolved child operation is resumed even if its target accounts already look complete, so uncertain submissions and signer cleanup are not skipped. A partially changed URI batch stops for inspection rather than silently changing the approved instruction set. No journal is automatically discarded, and no replacement transaction is created for an unknown outcome.

Already imported matching configs, matching delegation, already compact batches, and already extended lookup tables can be recognized without duplicating their effect. Unexpected config state, URI changes, authority changes, or inventory differences stop the run.

An empty, non-executable System-owned destination is still uninitialized even if it already holds SOL. The import accepts that state and budgets only the remaining rent requirement. The same harmless deposits at closed ProgramData addresses do not undo retirement. Other unexpected accounts are rejected.

Each new signature and submission rechecks the tested protocol images. If readiness or execution checks fail, including changed source files or missing build artifacts, the runner attempts cleanup of recorded child signers without signing or rebroadcasting; recorded outcomes remain in their journals. Cleanup still requires the original validated plan. Healthy retries use the normal recorded-transaction recovery path.

## Verify before application cutover

```sh
NO_DNA=1 node --import tsx scripts/solana-legacy-restoration/cli.ts verify \
  --plan .operations/solana-legacy-restoration/mainnet
```

Verification checks the exact shared ELF, imported fields and exhausted counters, retained old configs, collection permissions, receipt-tree authorities, lookup-table contents, full NFT inventory, and compact URIs. Normal holder transfers are recorded as ownership changes; the migration never restores an earlier holder or changes ownership. Each URI transaction's simulation requires ownership to remain unchanged by that transaction.

Preflight and verification refuse completion while a recorded child operation lacks verified finality or signer cleanup. Completed child transactions are checked read-only, and the bundle lock prevents verification from racing an active apply.

After successful chain verification, publish the prepared API/frontend registry changes through the usual release workflow. Until that deployment, the two retired drop routes remain unavailable; unrelated drops do not require a global pause.
