# 111k mainnet · VVV integration

| Setting | Value |
| --- | --- |
| API | `https://api.mons.shop` |
| `chainId` | `1` |
| `contractAddress` | `0x08cded8258730bda384ff198001e47a1b50f7f9d` |
| `deploymentId` | `mainnet-v1` |
| Allowed origins | `https://vvv.so`, `https://www.vvv.so` |

## Requests

Use the public mainnet endpoints for collection reads, confirmation, reveals and hatching. Hosted checkout, redemption and wallet sign-in are outside this integration.

- Send `chainId` and `contractAddress` in every GET query and POST body. Browsers supply `Origin` automatically. Backend callers must set it.
- POST with `Content-Type: application/json` and `X-Mons-CSRF: 1`. Public reads and reveals require no API key, session or signature.
- Check `enabled`, `revealEnabled` and `saleActive` independently in config. Read prices and allowances from stats. Verify the [mainnet proofs](../../src/ethereum/discounts/111k-mainnet.json) against the chain, contract and `stats.discountMerkleRoot`.

## Reveals and hatching

- Verify the intended action in the confirmed receipt's logs and items. After unpacking, POST to `/ethereum/111k/reveal/transaction`. Recover missing artwork through `/ethereum/111k/reveal/tokens`.
- Show available results immediately. For pending results, wait `retryAfterMs` milliseconds. On `429`, wait `Retry-After` seconds. Back off on network and `5xx` errors.
- A ready egg keeps its image until the current holder [signs a hatch](owner_hatching_api.md). Replace it with the returned artwork under the same token ID.
- Verify collection identity. Cache by chain, contract, deployment and token. Refresh inventory when `catalogRevision` advances. Ignore lower `metadataRevision` values for each token, treating a missing revision as `0`.

## Artwork media

Use `category` to choose the viewer. Inventory identifies artwork with `kind: "artwork"`. Metadata, reveal and hatch responses omit `kind`.

Display `image` in grids and reveal sequences. Size the viewer using `aspectRatio.width / aspectRatio.height`.

| `category` | `image` | `animation_url` | Viewer |
| --- | --- | --- | --- |
| `egg` | `eggs/{id}.png` | — | Show the egg. |
| `painting` | `paintings/{id}.png` | — | Show the painting and any available alternate. |
| `video` | `videos/{id}.webp` | `videos/{id}.mp4` | Play the MP4. |
| `3d` | `3d/{id}.png` | `3d/{id}.glb` | Open the GLB in a model viewer. |
| `animated` | `animated/{id}.png` | `animated/{id}.gif` or `animated/{id}.mp4` | Display the GIF or play the MP4. |
| `html` | `html/{id}.png` | `html/clean/{id}.html` for Drifella V, otherwise `html/{id}.html` | Use an iframe with `sandbox="allow-scripts"` and `referrerpolicy="no-referrer"`. |

Paths are relative to `https://cdn.lil.org/nft/111k/`. Use the returned URLs and check that paired files match the category and share the same media ID. Media IDs are independent of token IDs.

Use the response `Content-Type` to decode paintings. The *All Spring…* originals use `image/jpeg` at the same `paintings/{id}.png` paths as other paintings.

Use [WebP previews](111k_web_assets.md#published-assets) for smaller tiles and keep `image` as a fallback. Respect reduced motion and load interactive media only while the viewer is open.

[Public API](111k_public_api.md) · [Reveal responses](111k_reveal.md#response-fields-and-media) · [Web assets](111k_web_assets.md) · [Relic claims](111k_relic_claims.md)
