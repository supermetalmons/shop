# Mi Note preorders and inventory

Mainnet `/mi_note_cards` minting and unpacking are live. The mainnet drop has
627 two-card packs at 0.5 SOL; devnet has 704 two-card packs at 0.25 SOL. Stripe
is disabled for both. The separate `/wip` routes remain available. The canonical
configuration is [`shared/deployments.json`](../../shared/deployments.json).

Preorder checkout is closed on both networks. Completed preorder conversions
retain their original card IDs, asset addresses, ownership, and permanent public
inventory exclusions. See [the mainnet release](../../releases/mi-note-cards/README.md)
and [conversion evidence](../../releases/mi-note-cards/preorder-upgrade/README.md).
Public metadata uses `/nft/mi_note_cards/json/` on mainnet and `/json/pre/` on
devnet; the [metadata record](../../releases/mi-note-cards-mainnet/README.md)
defines filenames and source mappings.

## Existing orders

Both Mi Note configurations in [shared/preorders.ts](../../shared/preorders.ts)
keep the historical API enabled with `checkoutEnabled: false`.
The API rejects new preparations and initial submissions with HTTP 409
(`failed-precondition`) before preparing or cosigning a transaction. A successful
purchase permanently claims its card ID, even after a transfer or burn.

The storefront reads existing cards through `POST /inventory`. It makes no
preorder API calls. Startup discards the old pending markers (v1) and recovery
records (v1–4) from local and session storage. Browser records cannot add or
hide cards.

The Worker no longer runs a scheduled preorder check. Release monitoring
expects the same [job list](../../shared/scheduledJobs.ts) as the Worker.
Deploy the API before using the updated monitor with a live release.
Previously verified checkpoints retain their recorded schedules.

The [preorder API](../../shared/api/preorders.ts) remains available to
existing clients. Status and cancellation use Solana
authentication and work after Ethereum verification expires. Order history,
signed transactions and permanent claims remain in Commerce. Revisit background
reconciliation before reopening checkout.

For devnet testing only, the authenticated Solana buyer
`A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz` gets the following inventory
instead of real holdings after verifying the corresponding Ethereum wallet:

| Ethereum wallet | Eligible card IDs |
| --- | --- |
| `0xE26067c76fdbe877F48b0a8400cf5Db8B47aF0fE` | 1–10 |
| `0x5BFce4149F520FE0823Dc8C0aFaF979121e824EC` | 11–20 |

These fixtures remain available through the server ownership endpoints. Other
wallet combinations and all mainnet requests use real holdings. They do not
reopen preorder checkout.

## Card inventory

The [mainnet conversion](../../releases/mi-note-cards/preorder-upgrade/README.md)
and [devnet conversion](../../releases/mi-note-cards-devnet/README.md) gave
all 176 mainnet and 22 devnet assets ordinary Mi Note card metadata. The
original asset addresses and card IDs remain unchanged. Permanent claims
exclude those IDs from pack allocation even after a transfer or burn.

`POST /inventory` returns one JSON response for the requested wallet.
Mainnet views query mainnet only. Explicit devnet views also include devnet.
The collection and canonical metadata URI identify cards, packs and receipts.
All cards use the same viewer, delivery rules and redemption flow.

Inventory reads use the Solana asset index and the ordinary recent-mint
hints. They do not consult order history. The API ignores retired inventory
options from already-open storefront tabs. Deploy the API before the storefront.

## Manual order recovery

If an old submitted preorder stays unresolved after the RPC prunes its history,
use the recovery command with a trusted archive for that order's devnet or
mainnet cluster. Set
`PREORDER_ARCHIVE_RPC_URL` in your shell (keep any RPC credentials out of command
arguments), then preview and apply the verified result:

```bash
npm run recover-preorder -- <order-id>
npm run recover-preorder -- <order-id> --write
```

Recovery validates the stored collection and cluster against the enabled
configuration and checks the archive RPC's genesis hash. It verifies the exact
finalized transaction, or proves expiry by checking
absent assets and complete, linked finalized blocks across its possible landing
window. Missing history, RPC errors, or an uncertain outcome preserve the
reservation. Successful purchases keep their permanent card claims. The command
does not sign or broadcast transactions, and has no force-unlock option. If a
database write is interrupted, rerun the same command to finish claim cleanup.
On-demand status checks leave recovery valid unless the submission or its
confirmation evidence changes. The command rejects outdated recovery writes.

## Ethereum ownership and catalog

The root `mi_note_cards.json` is the shared catalog. Its `ethereumCollections`
contains the three existing Ethereum collections used by server ownership
checks and eligibility. Partial provider failures cannot authorize cards whose
ownership could not be checked. The devnet test inventory is restricted to its
configured admin buyer.

Its `specialCards` list contains IDs 1401–1408, which are excluded from preorder
eligibility. The generated preorder
IDs are 1–1400 and 1409–1430, totaling 1422 cards; the next
unallocated card ID is 1431. Shared validation and the database exclude the
reserved special IDs from preorder eligibility.

For catalog additions, edit `mi_note_cards.json`, then run:

```bash
npm run generate:db
npm run check:db-generated
```

Generation extracts ordinary `clean_card_id` values into
`shared/preorderCardIds.generated.ts` and appends an insert-only Commerce migration.
It rejects duplicate IDs, special-card overlap, and removals. Existing migrations
are immutable; repeated generation without catalog changes produces no changes.
The catalog table and its foreign key preserve permanent claims and reservation
guards.
Review the generated files, run the API and frontend checks, then release the
database and API before the frontend.

Holdings and preorder availability endpoints require Ethereum verification,
derive the address from its session, and scope results to that wallet. The
holdings endpoint is `GET /mi-note-cards?preorderId=...`; verification uses
`POST /mi-note-cards/auth/challenge`, `/verify`, and `/logout`. Availability uses
`GET /preorders/availability?preorderId=...` for Ethereum-only browsing and
`POST /preorders/availability` with `{ preorderId }` for signed-in Solana
sessions, preserving the usual Origin and CSRF checks. Challenges are single-use,
expire after five minutes, and bind the wallet, origin, collection, nonce, and
expiration. A valid `personal_sign` signature establishes a one-hour session sent
through `X-Mi-Note-Session`; Ops D1 stores only its secret's hash. These endpoints
remain available to API clients. The storefront does not use them.
The Worker reuses these concurrent ownership lookups:

- Alchemy NFT API v3 on Ethereum Mainnet queries Mi Note 2 contract
  `0x8ffc6bfbce284b508f0e53b8599f8f03ffeb452f` and Mi Note 3 contract
  `0xc22bd85e6d6c058226f46a693f0df4054496db5b` in one paginated lookup.
- OpenSea queries the `minote` collection for original Mi Note on the shared
  ERC-1155 contract `0x495f947276749ce646f68ac8c248420045cb7b5e`, retaining only
  the 166 original catalog IDs.

The JSON envelope contains `ok`, `tokenIdsByContract`, and `resultsByContract`,
with all three contract keys. Token IDs are distinct within each contract; the
same ID can belong to several collections. Successful results identify their
provider and include `visibilityLimited`: false for Mi Note 2 and 3 from
Alchemy, true for original Mi Note from OpenSea. OpenSea's account index can
omit hidden NFTs even when auto-hidden items are requested. Collection
failures have an empty token list and an error result. If every collection
fails, the endpoint returns 502 or 504.

Successful collection results, including empty lists and provider metadata,
are cached separately for 60 seconds per normalized address and contract using
cache version 4. Cached results must match the collection's assigned provider.
Browser responses use `no-store`. Failures are never cached. All collection
lookups share a 30-second deadline; provider pages are limited to 256 KiB,
100 pages, and 10,000 returned token IDs overall. Client cancellation propagates
to unfinished lookups.

Use the Alchemy app `mons.shop` (app ID `ypzq1to6uyb32l8q`) with Ethereum Mainnet
enabled and configure its key as the `ALCHEMY_MI_NOTE_API_KEY` Worker secret
using [the Worker secret procedure](cloudflare_deployment.md#worker-secrets). Configure the OpenSea key as `OPENSEA_API_KEY`
on the same Worker. Both keys belong only in the API Worker.
For local live verification, provide them through the process environment or
an ignored `.dev.vars` file in `cloud/workers/api/`, start the API Worker
locally, and set `VITE_MONS_API_ORIGIN=http://localhost:8787` for the frontend.
Apply the database migrations and deploy the API Worker before the frontend so
the authentication endpoints and ownership enforcement match the current schema.
