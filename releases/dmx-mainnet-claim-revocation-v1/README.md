# DMX mainnet claim revocation

On **28 November 2026**, NFC claiming was disabled for **498 unique initial card IDs** on Ethereum mainnet collection `0xe7801065a91aa8e472dffe893dfb29d2c3d4798a`. Only their bound credentials' `revoked_at_ms` values changed. The other **279 credentials** remained active and identical to their prior values; Sepolia and the original credential files were unchanged.

The update was applied at `2026-11-28T13:04:38.186Z`. Verification completed after the authorization expiry window, at `2026-11-28T13:17:34.477633Z`:

- Exactly 498 revoked credentials and 279 unchanged active credentials.
- All 498 card/receipt pairs remained unissued at confirmed block `26513968` (`0x82f0c0f18d7ae6db3f386f80649d457986f7af5c07255be4609eef11780efca3`).
- Ten owner-mint simulations passed; the relayer had no pending claims or recovery errors.
- No mint transactions were signed or broadcast. No application deployment was needed.

## Later owner mint

The authoritative later-mint list is [disabled-ids.json](disabled-ids.json), tracked in this repository. It contains exactly **498 unique numeric card IDs**, sorted ascending, with no claim codes or credentials.

The SHA-256 of the compact JSON array (no whitespace or trailing newline) is `5030159150aff517e4af18da135b20b704f8e2b87df332c7f56d513dde0f60fa`, matching the original disabled set. No recipient has been selected.

Use owner-only `mintTo(recipient, cardIds)` with up to 50 IDs per transaction. Each initial card also mints its NFC receipt. The credentials can stay revoked. Recheck live ownership, pause state, issuance, recipients, and simulations before the later mint; this release records historical verification.

Private verification records remain under `.operations/dmx-mainnet-v1/claim-revocation-2026-11-28/`, including `completion.private.json` with SHA-256 `376f909e3eb2489bb76b7a96d9a8ffea70df36490bd0a6d744f16cb777d10ec8`. The one-off disabling tooling was removed after verification. The later-mint IDs are available from a fresh checkout through the tracked list above.
