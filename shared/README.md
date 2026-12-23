# Shared domain core

This directory is the canonical home for code and data used by the frontend,
Cloudflare Worker, and repository tools.

## Boundary rules

- Keep modules runtime-neutral: no retired-provider SDKs, Node-only, DOM, React, Solana SDK,
  secret, or environment-variable dependencies.
- Put pure calculations, serialized API contracts, codecs, normalization,
  deployment data, and shared presentation data here.
- Import individual modules directly. Do not add a barrel that could pull
  server-only dependencies into the browser bundle.
- Convert runtime-specific values at the edge. For example, shared codecs
  return bytes; frontend and server adapters may convert those bytes to
  `PublicKey` or `Buffer`.
- Model intentionally different policies with options or edge adapters instead
  of forking the shared implementation.

The directory lives at the repository root so every consumer imports the same
canonical implementation directly.

## Authenticated API contracts

Declare each path, request, response and timeout in its feature module under
[`api/`](api/). The default timeout is 20 seconds. The type-only
[`contracts.ts`](api/contracts.ts) index lets TypeScript look up request and
response types by path without loading other features in the browser.

Register the path in the Worker alongside its access policy. Bind its decoder
with [`endpoint`](../src/api/endpoint.ts) in the client feature that uses it.
The transport returns untrusted JSON. The decoder receives that value and the
original request so it can check identities and cursors. A decoder can throw
or return `null` with a caller-supplied error message. Keep workflow retries
and HTTP status transitions in the feature client.

Exercise new endpoints with a local Worker response in
[`tests/integration/`](../tests/integration/). Both release checks run these
tests. The preorder availability, preparation and submission routes remain
available to the Worker. The storefront only uses status and cancellation.
