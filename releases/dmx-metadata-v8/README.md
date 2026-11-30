# DMX holo cards and NFC receipts

On 30 November 2026, the 121 designated cards and their 121 NFC receipts gained
a lowercase `holo` attribute with the JSON boolean value `true`. Ethereum
mainnet and Sepolia share these metadata URLs. The generator looks up each
token's original card ID in the [holo card list](../../scripts/tarot/metadata/holo-card-ids.json)
and appends the attribute after its existing traits.

The update used ETag-conditional writes for 242 objects. Removing the appended
attribute from each updated token reproduced its exact v7 metadata. Checks
against the [v7 manifest](../dmx-metadata-v7/metadata-manifest.json) matched
the other 1,313 objects byte for byte. Storage and public CDN verification
covered all 1,555 objects. [Verification record](update.json)

Card #768 and its paired receipt both show the holo trait.
[Card JSON](https://cdn.mons.shop/dmx/768.json) ·
[Receipt JSON](https://cdn.mons.shop/dmx/1000767.json)

Use the [v8 manifest](metadata-manifest.json) as the baseline for the next
update. [Metadata operations](../../scripts/docs/tarot_cards.md#metadata-and-deployment)
