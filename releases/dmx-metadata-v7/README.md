# DMX receipt names with Major Arcana

Completed 30 November 2026 (Asia/Yerevan). Updated all 777 NFC receipt names at
`https://cdn.mons.shop/dmx/`, shared by Ethereum mainnet and Sepolia, to
`Receipt #<cardId> — <Major Arcana>`, matching their paired card titles.

Names use the exact `Major Arcana` string from the existing pinned
[`traits.json`](../../scripts/tarot/metadata/traits.json) snapshot. Both cards
and receipts now use the same title validation and substitution: exactly one
nonempty string, inserted after JSON parsing with literal characters and
spacing preserved. Receipt token IDs remain `cardId + 999999`, so token
`1000000` is `Receipt #1 — The Fool`.

The update replaced exactly 777 receipt objects with ETag-conditional writes
against the [v6 manifest](../dmx-metadata-v6/metadata-manifest.json). Only receipt
`name` fields changed. All receipt attributes, descriptions and image URLs are
preserved; all 777 card JSONs and `collection.json` remain byte-identical.
Every receipt title matches its paired card. All 1,555 objects passed complete
storage and CDN byte/hash verification, JSON UTF-8, `no-store`, wildcard CORS,
and redirect/cache checks. The 21 metadata tests and tools TypeScript check
passed, and independent review found no blockers. No application deployment or
onchain transaction was required.

[Receipt #1 — The Fool](https://cdn.mons.shop/dmx/1000000.json) ·
[Receipt #2 — The Magician](https://cdn.mons.shop/dmx/1000001.json) ·
[Receipt #777 — The Lovers](https://cdn.mons.shop/dmx/1000776.json)

[Current publication manifest](metadata-manifest.json) ·
[Update and verification record](update.json) ·
[Metadata operations](../../scripts/docs/tarot_cards.md#metadata-and-deployment)

Use this manifest as the baseline for the next metadata update. Historical
deployment, activation and publication evidence retains its original hashes.
To resume this operation, use `.cache/dmx-metadata/receipt-names-v7` with the
same v6 baseline and existing `.operations/dmx-metadata/` journal.
