# DMX collection title, description and cover

Completed 30 November 2026 (Asia/Yerevan). Updated [collection.json](https://cdn.mons.shop/dmx/collection.json), shared by Ethereum mainnet and Sepolia.

The display name is now `Divination Machina X`, the description is `mutating nfc cards based on the major tarot arcana by Evil Biscuit x Parker Ito`, and the image is `https://cdn.lil.org/nft/dmx/cover.webp`. The symbol remains `DMX` and `external_link` remains empty. The onchain collection name and EIP-712 domain remain `divination machina x`.

The update replaced exactly one object with an ETag-conditional write against the [preceding publication manifest](../dmx-metadata-v3/metadata-manifest.json). All 777 card and 777 receipt JSONs are unchanged. All 1,555 objects passed complete storage and public CDN byte/hash verification, JSON UTF-8, `no-store`, wildcard CORS and redirect checks. The cover returned HTTP 200 with WebP content type and valid WebP file identification; its byte count and SHA-256 are recorded in the update evidence.

Offchain deployment and activation validation now accepts the approved title case alongside the historical lowercase name. Inline metadata and onchain identity checks remain unchanged, and offchain validation still requires exact publication hashes. The 18 metadata tests, 120 deployment/activation/source-verification tests, and tools TypeScript check passed. No application deployment or onchain transaction was required.

[Current publication manifest](metadata-manifest.json) · [Update and verification record](update.json) · [Metadata operations](../../scripts/docs/tarot_cards.md#metadata-and-deployment)

Use this manifest as the baseline for the next metadata update. Historical deployment, activation and publication evidence retains its original hashes.
