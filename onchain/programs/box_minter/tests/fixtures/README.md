# Retired-drop fixtures

The `retired_lsb_config.bin` and `retired_poncho_config.bin` files contain the exact public config-account data retained after the mainnet program retirement on 11 December 2026. Their SHA-256 values are pinned by the import instruction:

| Config | Bytes | SHA-256 |
| --- | ---: | --- |
| Little Swag Boxes | 289 | `8654ebab1f6870156bc412e231a16ec9ff5f54be6cf3e7dfdc2379c3c6fee613` |
| Poncho Drifella | 307 | `b94040fb4d1bf8d68b7cb17e93ebaad9cffb8bf315d729d2b7760d43ee60c068` |

The collection, box, and figure files are public mainnet account snapshots from slot 480236101. Their addresses and metadata identities are recorded in `retired-fixture-sources.json`. The collections already have the retained admin as their root authority. NFT names, owners, addresses, and legacy metadata URIs are taken from those snapshots.

The local lifecycle tests install these account bytes in LiteSVM with local rent-exempt balances. They use actual Metaplex Core, Bubblegum, compression, and Noop program binaries, together with the exact candidate shared-minter ELF. No legacy minting program is installed. A legacy-URI receipt is minted into a local receipt tree before import; the import and Core URI/delegate changes preserve that tree, and subsequent redemption appends a new compact receipt to the same tree.

`tests/support/litesvm_compat.rs` converts the Anchor 0.32/SDK 2 account and transaction types at the test VM boundary. This keeps the production instruction ABI unchanged while running SBPFv3 in LiteSVM 0.18/Agave 4.3.

Run the full retired-drop lifecycle rehearsal with:

```sh
TWO_CONFIG_FIXTURES_DIR=/absolute/path/to/dependencies \
BOX_MINTER_SBF_PATH=/absolute/path/to/candidate.so \
cargo test --manifest-path onchain/Cargo.toml --locked \
  --features retired-drop-tests --test two_config_existing_programs \
  retired_drop_existing_programs -- --nocapture
```

The dependencies directory contains `mainnet-beta/{mpl_core,bubblegum,compression,mpl_noop,spl_noop}.so`. The candidate is required to be an SBPFv3 ELF. The fixture tests disable cryptographic signature verification only inside the local VM to exercise transactions for the public snapshot owners; no keys or mainnet transactions are involved.
