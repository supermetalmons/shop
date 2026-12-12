# Restore Little Swag Boxes and Poncho Drifella through the shared minter

The two dedicated programs were retired on 11 December 2026. Their existing collection roots now belong to the retained admin. The retirement transaction and preserved identities are recorded in `releases/solana-legacy-retirement-2026-12-11/retirement.json`.

This flow restores operations using the existing shared mainnet program. It preserves drop IDs, collection addresses, NFT addresses and ownership, receipt trees, allocation ledgers, orders, and claims. Only live Core NFT URI strings move to the compact CDN paths. Existing compressed receipts retain their metadata and remain recognized through the old base aliases.

| Drop | Retained source config | New shared config | Imported supply |
| --- | --- | --- | --- |
| Little Swag Boxes | `iGsmSPPYJovrb7jNFCX6BimZN5Z7dpkmCuW9SYAgcMc` | `3ae33cCzaTKDCzRsUS9uRNTuML7qFbR6zMpkCvXcNmL1` | 333 minted / 333 maximum, 3 figures per box |
| Poncho Drifella | `2bYowarQZyoBjHmu1fzHDnWUfQRctLL4YHr7yhYjnVQq` | `CAZ5w4UmJE4qJgaYZ6Rus1zLQQRqQ8ncb5Y1eC9iu1ew` | 207 minted / 207 maximum, 1 figure per pack |

Both new configs start with `started=false`. Their full counters also prevent further public minting if `start_mint` is later called. The import instruction accepts only the two pinned source account identities and complete source hashes, the retained admin, and the original collections. It does not accept caller-selected counters, treasuries, or metadata bases.

## Prepare and rehearse

Use Anchor CLI 0.32.2, cargo-build-sbf 4.3.0 or compatible newer tooling, platform-tools v1.57, and a host Rust version supporting the pinned test dependencies. The build passes `--arch v3 --tools-version v1.57` to cargo-build-sbf and rejects non-v3 output. This is required by the current mainnet deployment rules. `Cargo.lock` remains locked throughout the build; dependency changes must happen separately.

```sh
npm run restore:solana-legacy:build -- --out .operations/solana-legacy-restoration/build
npm run restore:solana-legacy -- prepare \
  --out .operations/solana-legacy-restoration/mainnet \
  --elf .operations/solana-legacy-restoration/build/shared-minter.so \
  --cdn-manifest <VERIFIED_COMPACT_CDN_MANIFEST>
```

The build command reads public mainnet protocol binaries and runs local tests. It does not deploy. Its frozen ELF is tested by the existing shared-minter SBF suite and by the retired-drop lifecycle suite using the real Core, Bubblegum, compression, and noop programs. The latter exercises both drops' imported counters, existing assets, metadata changes, unpacking, redemption, new receipts in the original nonempty tree, and retry/rejection cases.

The preparation verifies the completed retirement, original source configs, collection and tree authorities, lookup tables, current NFT identities, and byte-identical source/compact CDN metadata. It freezes the reviewed ELF, source hashes, accounts, asset mappings, bounded transaction batches, fee estimates, and account-rent requirements. The default order is Poncho followed by LSB. `--drop poncho_drifella` or `--drop little_swag_boxes` can prepare a single-drop plan.

## Shared-program upgrade prerequisite

The reviewed binary must be deployed to `7FGMn1z6TMi6ndyVooP9n1y3zuWhcrxfcJgcSQs6VNNU` before the import transactions can run. Use the existing registered-drop upgrade workflow, retaining the approved ELF hash:

```sh
npm run upgrade-onchain -- card_nft_2 --dry-run \
  --allow-retired-drop-imports \
  --expected-elf-sha256 <BUILD_REPORT_SHA256> \
  --rpc-url <CONFIGURED_MAINNET_RPC_URL>
```

`--allow-retired-drop-imports` permits only the two absent, canonical destination configs, after validating their frozen retired sources, closed ProgramData accounts, transferred collection roots, and exact registry identities. All other shared configs remain subject to the existing audit. Without this explicit option, missing configs still fail the audit. `--expected-elf-sha256` refuses a different rebuilt binary before requesting authority or creating deployment buffers.

When the upgrade authority is stored in the existing Worker, add `--worker-signer` to the dry run and use `--worker-signer --yes` for the authorized upgrade. This mode keeps the key in Cloudflare, creates a deterministic loader buffer, uploads bounded batches of fixed messages, and verifies the exact ELF before upgrading. Buffer rent returns to the authority when the upgrade consumes the buffer. Resume with the same source and ELF hash; preserve `.operations/worker-upgrades/` and Worker transaction journals until verification and signer cleanup finish.

The read-only dry run does not authorize the upgrade. A later authorized upgrade uses the same reviewed source, flags, and ELF hash through the normal upgrade flow. Its buffer funding, upload transactions, upgrade transaction, and any loader refund are separate from the restoration transaction totals. Record its actual finalized signature, slot, and ELF hash; update the shared program's current attestation from that evidence without rewriting historical release records.

The frozen plan reports whether the new ELF needs more allocation. The currently prepared 485,488-byte candidate fits the existing 518,720-byte payload allocation, so it requires no extension. Under SIMD-0433, the loader can shrink ProgramData to the exact reviewed ELF length. Worker upgrades pin the allocation observed in unsigned simulation before signing and require that same size afterward; only the existing allocation or the exact ELF length is accepted. The loader returns surplus to the retained authority, separately from the earlier legacy-program refund.

## Preflight and authorized application

```sh
npm run restore:solana-legacy -- preflight --plan .operations/solana-legacy-restoration/mainnet
```

Before the shared upgrade, preflight reports the two imports as awaiting the reviewed binary and simulates the independent Core/lookup-table operations. After the upgrade, it verifies the exact deployed image and can simulate the imports as well. Metadata bytes are rechecked against the frozen hashes.

Only after explicit authorization:

```sh
npm run restore:solana-legacy -- apply --plan .operations/solana-legacy-restoration/mainnet --write
npm run restore:solana-legacy -- verify --plan .operations/solana-legacy-restoration/mainnet
```

The runner imports the configs, adds their collection delegates while retaining the admin, updates the frozen live NFT URI mappings, and appends the shared program/config addresses to the existing lookup tables. The source configs and business databases are not modified. Holder transfers are not reversed: each URI transaction preserves the current owner, and final verification reports ownership changes since preparation.

Each transaction uses the existing external Worker signer with a fixed message, fee limit, durable journal, and verified temporary-signer cleanup. Resume the same plan after interruption. Signed or uncertain operations are reconciled before progressing, including when their effects are already visible. Do not delete operation journals, choose new batch identities, or regenerate a different plan to bypass an unresolved transaction.

The current signer helper waits for each preview to expire before the next transaction. With 88 restoration transactions, this can take approximately three hours. Plan totals distinguish the transaction fee budget, setup rent, and Core-mediated rent changes from shortening NFT metadata URIs. The existing collection/receipt identities and all other drops remain outside the mutation scope.

## Publish routing last

After the runner verifies all imported configs and live NFT URI mappings, publish the prepared API/frontend registry changes using the normal release commands. The final registry keeps the same drop IDs, collections, trees, and lookup tables, with compact item bases and old roots retained as aliases. Historical delivery proofs resolve only the two reviewed retired program/config lineages; completed old delivery records are never closed through the shared program.

Do not initialize or replenish the Commerce inventory. Existing box and figure assignments, inventory generations, orders, receipt histories, and claims remain authoritative. No Commerce schema or row migration is part of this operation.

The historical URI verifier checks historical/retired evidence and explicitly does not claim restoration readiness. The restoration runner's verification is the authority for this cutover. Final evidence should include the shared upgrade receipt, both imported configs, every URI-update transaction, unchanged collection/tree identities, receipt compatibility results, signer cleanup, and the application deployment records.
