# DMX mainnet claim revocation

On **28 November 2026**, NFC claiming was disabled for **498 unique initial card IDs** on Ethereum mainnet collection `0xe7801065a91aa8e472dffe893dfb29d2c3d4798a`. Only their bound credentials' `revoked_at_ms` values changed. The other **279 credentials** remained active and identical to their prior values; Sepolia and the original credential files were unchanged.

The update was applied at `2026-11-28T13:04:38.186Z`. Verification completed after the authorization expiry window, at `2026-11-28T13:17:34.477633Z`:

- Exactly 498 revoked credentials and 279 unchanged active credentials.
- All 498 card/receipt pairs remained unissued at confirmed block `26513968` (`0x82f0c0f18d7ae6db3f386f80649d457986f7af5c07255be4609eef11780efca3`).
- Ten owner-mint simulations passed; the relayer had no pending claims or recovery errors.
- No mint transactions were signed or broadcast. No application deployment was needed.

The original 498-ID set's compact JSON SHA-256 was `5030159150aff517e4af18da135b20b704f8e2b87df332c7f56d513dde0f60fa`.

## 29 November 2026 addition

At `2026-11-29T13:02:26.591Z`, NFC claiming was also disabled for card **351**, bringing the later-mint set to **499 unique IDs**, with **278 active credentials** remaining. Only this credential's `revoked_at_ms` value changed. Its status and prepare requests now return HTTP 401; unaffected mainnet and Sepolia claims remain enabled.

Verification completed at `2026-11-29T13:14:45.082Z`, after the authorization expiry window:

- Exactly 499 revoked credentials and 278 active credentials; only card 351's revocation timestamp changed.
- All 499 card/receipt pairs remained unissued, with ten owner-mint simulations passing at block `26521138` (`0xbe537029c0f534f46ecd3e381eff1383ce3d13e2a630214ab5d9ccb489cdb187`). Its timestamp was `2026-11-29T13:13:47Z`, beyond the expiry cutoff, with three confirming successors.
- Fourteen relayer checks found no pending claims or recovery errors, and the final nonce was healthy. The database and API checks also passed after a scheduler interval.
- Mainnet and Sepolia remained enabled; credential files, application configuration and the deployed API version were unchanged. All 97 targeted API and relayer tests passed.
- No mint transactions were signed or broadcast. This live database update required no application deployment or global pause.

## Later owner mint

The authoritative later-mint list is [disabled-ids.json](disabled-ids.json), tracked in this repository. It contains exactly **499 unique numeric card IDs**, sorted ascending, with no claim codes or credentials.

The SHA-256 of the compact JSON array (no whitespace or trailing newline) is `9a04d07878275e4ec296f994876748c0e0cf3b7f82f5d83e78789ec7bc70f5e5`, covering the original disabled set plus card 351. No recipient has been selected.

Use owner-only `mintTo(recipient, cardIds)` with up to 50 IDs per transaction. Each initial card also mints its NFC receipt. The credentials can stay revoked. Recheck live ownership, pause state, issuance, recipients, and simulations before the later mint; this release records historical verification.

Private verification records remain under `.operations/dmx-mainnet-v1/claim-revocation-2026-11-28/`, including `completion.private.json` with SHA-256 `376f909e3eb2489bb76b7a96d9a8ffea70df36490bd0a6d744f16cb777d10ec8`. The `admin-mint-manifest.private.json` in that directory is historical and covers only the original 498 IDs.

The current later-mint manifest is `.operations/dmx-mainnet-v1/claim-revocation-2026-11-29/admin-mint-manifest.private.json`. That directory's `completion.private.json` has SHA-256 `fdb227553b65247d24ba1ba819ed75d2a0145734efd50ae68a34504d1bfd437a`. One-off disabling tooling and raw snapshots were removed after verification. The current later-mint IDs are available from a fresh checkout through the tracked list above.
