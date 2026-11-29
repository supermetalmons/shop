# 111k operator receipts

This operator workflow converts selected Ethereum mainnet 111k artworks into
receipt NFTs and publishes their approved receipt images. It uses the existing
backend EIP-712 authorization format, with zero delivery fee and receipts minted
to the holder. It creates no shipping or Commerce order.

The supported collection is `mainnet-v1`, chain `1`, contract
`0x08cded8258730bda384ff198001e47a1b50f7f9d`. Select 1–50 distinct original artwork
token IDs per operation. Receipt token IDs are `1000000 + originalTokenId`;
receipt PNG filenames use the original token ID.

Mainnet signing, broadcasting, and metadata publication require the user's
instructions for the specific operation. Preserving this tooling or rendering
images does not authorize a redemption. Receipt transfers remain a separate
operation. The workflow sends no marketplace-refresh transactions.

## Render and upload the receipt PNGs

Use the [approved receipt renderer](../111k-receipts/README.md):

```sh
npm run render:receipts -- --verify
npm run render:receipts -- --token-ids <original-token-ids> \
  --output output/111k-receipts/<batch-name>
```

Preserve `render-manifest.json` with the images. It records the public original
artwork metadata, the painting asset IDs, the `/alt` source hashes, and the
rendered PNG hashes. Rendering must happen before redemption. A frozen manifest
can subsequently reproduce the same images even after the originals are burned.

Upload the PNGs separately to:

```text
https://cdn.lil.org/nft/111k/receipts/<originalTokenId>.png
```

Preparation fetches every uploaded image and requires its bytes to match the
rendering manifest. It does not upload images or substitute a placeholder.

## Signer profiles and credentials

Use the repository's pinned Node version, Foundry `cast`, and the existing
Cloudflare credentials for OPS registry reads and conditional R2 writes. The
commands use maintained repository helpers; they do not depend on a historical
release directory or scripts in Downloads.

Pass a private signer profile to `sign`. It maps lowercase public addresses to
encrypted keystores and password-source references:

```json
{
  "version": 1,
  "signers": {
    "0x<holder-address>": {
      "keystore": "~/.foundry/keystores/<holder-keystore>",
      "keychain": { "service": "<service>", "account": "<account>" }
    },
    "0x<authorization-signer-address>": {
      "keystore": "~/.foundry/keystores/<authorization-keystore>",
      "passwordFile": "/private/path/to/password"
    }
  }
}
```

Use exactly one of `keychain` or `passwordFile` per signer. The profile and
password files must be private regular files. Keep all actual keys and passwords
outside source control. Keychain passwords are placed in mode-0600 temporary
files for Cast and removed after signing. `/dev/stdin` is not a supported Cast
password-file substitute.

The holder and the current onchain `quoteSigner()` are verified independently.
Never infer a signer's address from its filename. The mainnet authorization key
used for the approved operation is named `mons-shop-pre111k-mainnet-authorization`;
the Sepolia authorization key has a different address.

On the existing operator machine, the reusable references are preserved in
`.operations/config/111k-mainnet-signers.json`. This file contains no secret
values and is ignored by Git. When working from another checkout, pass its
absolute path.

## Prepare, authorize, and broadcast

Choose a new operation directory under `.operations/`. The directory and its
evidence are private; one journal owns the selection through completion.

```sh
npm run ethereum:receipts -- prepare \
  --network mainnet --deployment-id mainnet-v1 \
  --holder <holder-address> --token-ids <original-token-ids> \
  --image-manifest output/111k-receipts/<batch-name>/render-manifest.json \
  --max-fee-wei 100000000000000 \
  --directory .operations/111k-receipts/<batch-name>

npm run ethereum:receipts -- sign \
  --directory .operations/111k-receipts/<batch-name> \
  --signers /absolute/path/to/111k-mainnet-signers.json

npm run ethereum:receipts -- broadcast \
  --directory .operations/111k-receipts/<batch-name>
```

The example gas ceiling is **0.0001 ETH**; use the budget authorized for the
operation. The delivery fee and transaction value are always zero. The holder
must be directly signable and may own unrelated NFTs.

Preparation freezes the mainnet identity, registry revision, exact token/receipt
pairs, uploaded image hashes, original receipt metadata and ETags, holder nonce,
and an unused operator order ID. Operator IDs occupy `2^32` through `2^33−1`,
outside Commerce's shipping-order range.

Signing uses the existing `111K` EIP-712 version-2 domain and a fresh ten-minute
authorization. The complete redemption is simulated, its gas is estimated, and
both signatures and the raw transaction are durably journaled before broadcast.
The transaction is sent only after its decoded fields and current prerequisites
match the frozen operation.

## Verify and publish

```sh
npm run ethereum:receipts -- verify --directory .operations/111k-receipts/<batch-name>
npm run ethereum:receipts -- apply --directory .operations/111k-receipts/<batch-name>
npm run ethereum:receipts -- verify --directory .operations/111k-receipts/<batch-name>
npm run ethereum:receipts -- observe --directory .operations/111k-receipts/<batch-name>
```

`verify` requires three canonical confirmations. It proves every original burn,
corresponding receipt mint, and the matching `DeliveryRedeemed` event. The
confirmed chain proof is immutable; newer observations are stored separately.
If confirmation is still pending, rerun `verify` after additional blocks. After
publication, `verify` also checks the receipt metadata immediately.

`apply` requires that proof and changes only each receipt JSON's `image` and
`aspectRatio` to the uploaded PNG and `1:1`. Names, descriptions, attributes,
other JSON fields, HTTP headers, and unrelated custom metadata are preserved.
Writes use the frozen ETag and update the stored SHA-256. The same command resumes
partial publication: exact targets are complete, exact original objects can be
updated, and any third state stops the operation.

`observe` requires at least **305 seconds** after completed publication. It
checks all selected storage objects, CDN JSONs, receipt images, public metadata,
and unchanged sentinels. Receipt transfers after redemption are allowed:
historical mint ownership remains part of the proof, while current existence,
receipt identity, URI, and owners are observed independently.

Registry comparisons ignore only the scheduler's `updated_at_ms` heartbeat.
Identity, revision, catalog, state, retirement, and other meaningful changes
remain errors. Transient reads have bounded retries; reverts and mismatches fail.

## Recovery and retention

Always resume the same operation directory. An uncertain broadcast is resolved
using its saved hash, nonce, and onchain order state. Do not create another
operation or advance the nonce to resolve an unknown transaction. An expired
transaction can still mine and revert; reconcile it before authorizing a retry.

If signing stopped after saving an authorization but before signing any
transaction, wait until that authorization expires onchain and locally, then
explicitly renew it in the same operation:

```sh
npm run ethereum:receipts -- sign --renew-authorization \
  --directory .operations/111k-receipts/<batch-name> \
  --signers /absolute/path/to/111k-mainnet-signers.json
```

Renewal repeats the live metadata and chain checks, preserves the frozen plan,
order ID and nonce, and atomically replaces the expired authorization with its
previous digest and deadline recorded. Any signed transaction, submission or
proof prevents renewal; reconcile that state separately. An interrupted renewal
can resume with ordinary `sign` while its replacement authorization is live.

Every command checks for interrupted signer password directories under the
operation lock. Recognizable private directories from inactive local processes,
including older password-only directories, are removed before continuing.
Active owners, foreign hosts, unknown contents and symlinks stop cleanup without
deleting those entries.
Owner records are published atomically. Interrupted writes leave identifiable
staging files, which recovery removes only for an inactive local process.

Commands also recover abandoned metadata locks and recognized durable-journal
temporary files under the operation locks. Canonical journals remain unchanged;
unknown or unsafe artifacts stop recovery.

After the observation passes and the redemption is finalized:

```sh
npm run ethereum:receipts -- finalize --directory .operations/111k-receipts/<batch-name>
```

Finalization retains the compact plan, immutable chain proof, and completion
record. It removes only verified, allowlisted recovery artifacts belonging to
that completed operation. Unknown files, changed files, symlinks, or incomplete
operations prevent pruning. The compact records contain transaction hashes,
token mappings, metadata and image hashes, and final verification evidence;
raw signatures, raw transactions, and duplicate metadata bodies are discarded.
If pruning is interrupted, `verify` reports `cleanup-pending` and lists the
remaining files. Resume `finalize` to finish; `complete` requires those files to
be removed.

Keep external keystores, Keychain entries, credentials, canonical rendering
assets, and frozen deployment/publication evidence. Renderer caches and local
output images can be removed separately after their intended use.
