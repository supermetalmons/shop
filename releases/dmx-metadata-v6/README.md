# DMX card names with Major Arcana

Completed 30 November 2026 (Asia/Yerevan). Updated all 777 card names at
`https://cdn.mons.shop/dmx/`, shared by Ethereum mainnet and Sepolia, to
`Card #<cardId> — <Major Arcana>`.

Names use the exact `Major Arcana` string from the existing pinned
[`traits.json`](../../scripts/tarot/metadata/traits.json) snapshot, whose source
provenance remains in the [v5 release](../dmx-metadata-v5/source-manifest.json).
The generator requires exactly one nonempty title per card and resolves it
after JSON parsing, preserving literal characters and spacing. All 777 cards
passed validation, covering the 22 Major Arcana values.

The update replaced exactly 777 card objects with ETag-conditional writes
against the [v5 manifest](../dmx-metadata-v5/metadata-manifest.json). Only card
`name` fields changed. All attributes, descriptions and image URLs are
preserved; all 777 NFC receipts and `collection.json` remain byte-identical.
All 1,555 objects passed complete storage and CDN byte/hash verification,
JSON UTF-8, `no-store`, wildcard CORS, and redirect/cache checks. The 21 metadata
tests and tools TypeScript check passed, and independent review found no
blockers. No application deployment or onchain transaction was required.

[Card #1 — The Fool](https://cdn.mons.shop/dmx/1.json) ·
[Card #2 — The Magician](https://cdn.mons.shop/dmx/2.json) ·
[Card #777 — The Lovers](https://cdn.mons.shop/dmx/777.json)

[Current publication manifest](metadata-manifest.json) ·
[Update and verification record](update.json) ·
[Metadata operations](../../scripts/docs/tarot_cards.md#metadata-and-deployment)

Use this manifest as the baseline for the next metadata update. Historical
deployment, activation and publication evidence retains its original hashes.
To resume this operation, use `.cache/dmx-metadata/names-v6` with the same v5
baseline and existing `.operations/dmx-metadata/` journal.
