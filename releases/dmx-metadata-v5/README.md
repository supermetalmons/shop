# DMX original card traits

Completed 30 November 2026 (Asia/Yerevan). Added the original card attributes,
excluding `Status`, to all 777 cards and 777 corresponding NFC receipts at
`https://cdn.mons.shop/dmx/`, shared by Ethereum mainnet and Sepolia.

The source files are `https://cdn.lil.org/nft/dmx/json/1.json` through
`777.json`. All 777 files passed token identity, attribute shape, value type,
and duplicate trait checks. The reviewed, filtered snapshot is saved in
[`traits.json`](../../scripts/tarot/metadata/traits.json); generation reads it
locally without fetching the source CDN. The [source manifest](source-manifest.json)
records each original file's SHA-256, filtered attributes' SHA-256, the snapshot
hash, and aggregate trait counts. Raw source evidence remains in `.operations/`.

The snapshot contains 14 trait types across the collection. Each token keeps
its lowercase `type` trait, followed by its original source attributes in order,
with exact spelling and string/numeric values. Optional traits remain absent
where absent in the source. Names, descriptions, images and `collection.json`
are unchanged. NFC receipt token IDs equal the card ID plus 999,999: card #1
maps to `1000000.json`, card #2 to `1000001.json`, and card #777 to `1000776.json`.

The update replaced exactly 1,554 token objects with ETag-conditional writes
against the [v4 manifest](../dmx-metadata-v4/metadata-manifest.json), skipping the
unchanged collection object. All 1,555 objects passed complete storage and CDN
byte/hash verification, JSON UTF-8, `no-store`, wildcard CORS, and redirect/cache
checks. All 777 source-to-card/receipt comparisons passed, copying 15,574 source
attributes across the pairs. The 20 metadata tests and tools TypeScript check
passed, and independent review found no blockers. No application deployment or
onchain transaction was required.

[Card #1](https://cdn.mons.shop/dmx/1.json) ·
[Receipt #1](https://cdn.mons.shop/dmx/1000000.json) ·
[Receipt #2](https://cdn.mons.shop/dmx/1000001.json)

[Current publication manifest](metadata-manifest.json) ·
[Update and verification record](update.json) ·
[Metadata operations](../../scripts/docs/tarot_cards.md#metadata-and-deployment)

Use this manifest as the baseline for the next metadata update. Historical
deployment, activation and publication evidence retains its original hashes.
To resume this operation, use `.cache/dmx-metadata/traits-v5` with the same v4
baseline and existing `.operations/dmx-metadata/` journal. Future cards and
redemption receipts are outside this revision.
