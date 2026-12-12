use super::*;

pub const IMPORT_PROGRAM_ID: Pubkey = pubkey!("7FGMn1z6TMi6ndyVooP9n1y3zuWhcrxfcJgcSQs6VNNU");

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetiredDrop {
    LittleSwagBoxes,
    PonchoDrifella,
}

struct Binding {
    config: Pubkey,
    program: Pubkey,
    collection: Pubkey,
    treasury: Pubkey,
    size: usize,
    sha256: [u8; 32],
    max_supply: u32,
    items_per_box: u8,
    source_uri: &'static str,
    destination_uri: &'static str,
}

impl RetiredDrop {
    pub fn seed(self) -> [u8; 32] {
        match self {
            Self::LittleSwagBoxes => [
                0x8f, 0xc4, 0x06, 0x03, 0x2e, 0xc9, 0x44, 0x59, 0xe3, 0xc0, 0x6b, 0x9a, 0x17, 0x28,
                0xc6, 0x2c, 0x75, 0xa7, 0x13, 0x68, 0x84, 0xeb, 0x82, 0xb5, 0xb6, 0x8c, 0x6e, 0x74,
                0x96, 0xe6, 0xd1, 0xb9,
            ],
            Self::PonchoDrifella => [
                0xc4, 0x11, 0xb8, 0x3a, 0x36, 0xc1, 0x83, 0x6d, 0xa3, 0x3d, 0xb3, 0x75, 0x45, 0x90,
                0x37, 0x27, 0x56, 0x82, 0xf5, 0x15, 0x72, 0x65, 0x1e, 0x77, 0x38, 0x23, 0x0d, 0x3b,
                0x73, 0xf3, 0xe7, 0x2e,
            ],
        }
    }

    fn binding(self) -> Binding {
        match self {
            Self::LittleSwagBoxes => Binding {
                config: pubkey!("iGsmSPPYJovrb7jNFCX6BimZN5Z7dpkmCuW9SYAgcMc"),
                program: pubkey!("22NeePs5wgkzP4j5sPzfzJqXsFAu9SUMiGBznPQVaAep"),
                collection: pubkey!("7c3tY7nEZ6yDuUCrsL6dX7AFcCqKbwMwS6HRvdZXeQXr"),
                treasury: pubkey!("8wtxG6HMg4sdYGixfEvJ9eAATheyYsAU3Y7pTmqeA5nM"),
                size: 289,
                sha256: [
                    0x86, 0x54, 0xeb, 0xab, 0x1f, 0x68, 0x70, 0x15, 0x6b, 0xc4, 0x12, 0xe2, 0x31,
                    0xa1, 0x6e, 0xc9, 0xff, 0x5f, 0x54, 0xbe, 0x6c, 0xf3, 0xe7, 0xdf, 0xdc, 0x23,
                    0x79, 0xc3, 0xc6, 0xfe, 0xe6, 0x13,
                ],
                max_supply: 333,
                items_per_box: 3,
                source_uri: "https://cdn.lil.org/nft/little_swag_boxes",
                destination_uri: "https://cdn.lil.org/nft/little_swag_boxes/json",
            },
            Self::PonchoDrifella => Binding {
                config: pubkey!("2bYowarQZyoBjHmu1fzHDnWUfQRctLL4YHr7yhYjnVQq"),
                program: pubkey!("C96UF1dNPzAiRoWPDyU1BRVez5Rfqf2WeFy6gipkBS5A"),
                collection: pubkey!("JCTP3kK3xGtWs5mDHxJBuRro38HftaiCDdKsfkXuK2gH"),
                treasury: pubkey!("AmzcjtuzXkSziYHRqmavPiTsbJveW13wiRhCTRnuheiq"),
                size: 307,
                sha256: [
                    0xb9, 0x40, 0x40, 0xfb, 0x4d, 0x1b, 0xf8, 0xd6, 0x8b, 0x7c, 0xb1, 0x7e, 0x93,
                    0xeb, 0xaa, 0xd9, 0xcf, 0xfb, 0x8b, 0xf3, 0x15, 0xd7, 0x29, 0xd2, 0xb7, 0x76,
                    0x0d, 0x43, 0xee, 0x60, 0xc0, 0x68,
                ],
                max_supply: 207,
                items_per_box: 1,
                source_uri: "https://cdn.lil.org/nft/poncho_drifella",
                destination_uri: "https://cdn.lil.org/nft/poncho_drifella/json",
            },
        }
    }
}

#[derive(AnchorDeserialize)]
struct LegacyLsbConfig {
    admin: Pubkey,
    treasury: Pubkey,
    core_collection: Pubkey,
    price_lamports: u64,
    discount_price_lamports: u64,
    discount_merkle_root: [u8; 32],
    max_supply: u32,
    max_per_tx: u8,
    minted: u32,
    name_prefix: String,
    symbol: String,
    uri_base: String,
    started: bool,
    bump: u8,
}

#[derive(AnchorDeserialize)]
struct LegacyPonchoConfig {
    admin: Pubkey,
    treasury: Pubkey,
    core_collection: Pubkey,
    price_lamports: u64,
    discount_price_lamports: u64,
    discount_merkle_root: [u8; 32],
    max_supply: u32,
    max_per_tx: u8,
    items_per_box: u8,
    minted: u32,
    name_prefix: String,
    symbol: String,
    uri_base: String,
    started: bool,
    bump: u8,
    discount_mints_per_wallet: u8,
    figure_name_prefix: String,
}

pub struct ImportedRetiredDrop {
    pub treasury: Pubkey,
    pub minted: u32,
    pub args: InitializeArgs,
}

pub fn read_import(
    drop: RetiredDrop,
    legacy_key: Pubkey,
    legacy_owner: Pubkey,
    legacy_data: &[u8],
    collection_key: Pubkey,
    collection_owner: Pubkey,
    collection_data: &[u8],
) -> Result<ImportedRetiredDrop> {
    let binding = drop.binding();
    require_keys_eq!(
        legacy_key,
        binding.config,
        BoxMinterError::InvalidRetiredDropSource
    );
    require_keys_eq!(
        legacy_owner,
        binding.program,
        BoxMinterError::InvalidRetiredDropSource
    );
    require!(
        legacy_data.len() == binding.size
            && &legacy_data[..8] == <BoxMinterConfig as anchor_lang::Discriminator>::DISCRIMINATOR
            && hashv(&[legacy_data]).to_bytes() == binding.sha256,
        BoxMinterError::InvalidRetiredDropSource
    );
    require_keys_eq!(
        collection_key,
        binding.collection,
        BoxMinterError::InvalidCoreCollection
    );
    require_keys_eq!(
        collection_owner,
        MPL_CORE_PROGRAM_ID,
        BoxMinterError::InvalidCoreCollection
    );
    require!(
        collection_data.len() >= 33 && collection_data[0] == 5,
        BoxMinterError::InvalidCoreCollection
    );
    require_keys_eq!(
        Pubkey::new_from_array(collection_data[1..33].try_into().unwrap()),
        EXPECTED_INITIALIZER,
        BoxMinterError::InvalidRetiredCollectionAuthority
    );

    let mut remaining = &legacy_data[8..];
    let (admin, treasury, collection, minted, source_uri, started, source_bump, args) = match drop {
        RetiredDrop::LittleSwagBoxes => {
            let source = LegacyLsbConfig::deserialize(&mut remaining)
                .map_err(|_| error!(BoxMinterError::InvalidRetiredDropSource))?;
            (
                source.admin,
                source.treasury,
                source.core_collection,
                source.minted,
                source.uri_base,
                source.started,
                source.bump,
                InitializeArgs {
                    price_lamports: source.price_lamports,
                    discount_price_lamports: source.discount_price_lamports,
                    discount_merkle_root: source.discount_merkle_root,
                    max_supply: source.max_supply,
                    max_per_tx: source.max_per_tx,
                    items_per_box: 3,
                    name_prefix: source.name_prefix,
                    symbol: source.symbol,
                    uri_base: binding.destination_uri.to_string(),
                    discount_mints_per_wallet: 1,
                    figure_name_prefix: "figure".to_string(),
                    mint_variant_kind: MINT_VARIANT_KIND_NONE,
                    mint_variant_start_ids: [0; MINT_VARIANT_OPTION_COUNT],
                    mint_variant_end_ids: [0; MINT_VARIANT_OPTION_COUNT],
                    mint_variant_next_ids: [0; MINT_VARIANT_OPTION_COUNT],
                    drop_seed: drop.seed(),
                },
            )
        }
        RetiredDrop::PonchoDrifella => {
            let source = LegacyPonchoConfig::deserialize(&mut remaining)
                .map_err(|_| error!(BoxMinterError::InvalidRetiredDropSource))?;
            (
                source.admin,
                source.treasury,
                source.core_collection,
                source.minted,
                source.uri_base,
                source.started,
                source.bump,
                InitializeArgs {
                    price_lamports: source.price_lamports,
                    discount_price_lamports: source.discount_price_lamports,
                    discount_merkle_root: source.discount_merkle_root,
                    max_supply: source.max_supply,
                    max_per_tx: source.max_per_tx,
                    items_per_box: source.items_per_box,
                    name_prefix: source.name_prefix,
                    symbol: source.symbol,
                    uri_base: binding.destination_uri.to_string(),
                    discount_mints_per_wallet: source.discount_mints_per_wallet,
                    figure_name_prefix: source.figure_name_prefix,
                    mint_variant_kind: MINT_VARIANT_KIND_NONE,
                    mint_variant_start_ids: [0; MINT_VARIANT_OPTION_COUNT],
                    mint_variant_end_ids: [0; MINT_VARIANT_OPTION_COUNT],
                    mint_variant_next_ids: [0; MINT_VARIANT_OPTION_COUNT],
                    drop_seed: drop.seed(),
                },
            )
        }
    };
    require!(
        remaining.iter().all(|byte| *byte == 0),
        BoxMinterError::InvalidRetiredDropSource
    );
    require_keys_eq!(
        admin,
        EXPECTED_INITIALIZER,
        BoxMinterError::InvalidRetiredDropSource
    );
    require_keys_eq!(
        treasury,
        binding.treasury,
        BoxMinterError::InvalidRetiredDropSource
    );
    require_keys_eq!(
        collection,
        binding.collection,
        BoxMinterError::InvalidRetiredDropSource
    );
    let (_, expected_bump) =
        Pubkey::find_program_address(&[BoxMinterConfig::SEED], &binding.program);
    require!(
        source_bump == expected_bump
            && started
            && source_uri == binding.source_uri
            && args.max_supply == binding.max_supply
            && minted == binding.max_supply
            && args.items_per_box == binding.items_per_box,
        BoxMinterError::InvalidRetiredDropSource
    );
    Ok(ImportedRetiredDrop {
        treasury,
        minted,
        args,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(drop: RetiredDrop) -> &'static [u8] {
        match drop {
            RetiredDrop::LittleSwagBoxes => {
                include_bytes!("../tests/fixtures/retired_lsb_config.bin")
            }
            RetiredDrop::PonchoDrifella => {
                include_bytes!("../tests/fixtures/retired_poncho_config.bin")
            }
        }
    }

    fn collection() -> Vec<u8> {
        let mut data = vec![5];
        data.extend_from_slice(EXPECTED_INITIALIZER.as_ref());
        data
    }

    #[test]
    fn selector_encoding_is_closed_and_stable() {
        assert_eq!(RetiredDrop::LittleSwagBoxes.try_to_vec().unwrap(), [0]);
        assert_eq!(RetiredDrop::PonchoDrifella.try_to_vec().unwrap(), [1]);
        assert!(RetiredDrop::try_from_slice(&[2]).is_err());
        assert!(RetiredDrop::try_from_slice(&[]).is_err());
    }

    fn decode(drop: RetiredDrop, data: &[u8]) -> Result<ImportedRetiredDrop> {
        let binding = drop.binding();
        read_import(
            drop,
            binding.config,
            binding.program,
            data,
            binding.collection,
            MPL_CORE_PROGRAM_ID,
            &collection(),
        )
    }

    #[test]
    fn imports_only_the_frozen_sold_out_sources() {
        for drop in [RetiredDrop::LittleSwagBoxes, RetiredDrop::PonchoDrifella] {
            let imported = decode(drop, fixture(drop)).unwrap();
            let binding = drop.binding();
            assert_eq!(imported.minted, binding.max_supply);
            assert_eq!(imported.args.max_supply, binding.max_supply);
            assert_eq!(imported.args.items_per_box, binding.items_per_box);
            assert_eq!(imported.treasury, binding.treasury);
            assert_eq!(imported.args.uri_base, binding.destination_uri);
            assert_eq!(
                imported.args.drop_seed,
                hashv(&[match drop {
                    RetiredDrop::LittleSwagBoxes => b"little_swag_boxes".as_slice(),
                    RetiredDrop::PonchoDrifella => b"poncho_drifella".as_slice(),
                }])
                .to_bytes()
            );
            assert_eq!(imported.args.mint_variant_kind, MINT_VARIANT_KIND_NONE);
            assert_eq!(
                imported.args.mint_variant_next_ids,
                [0; MINT_VARIANT_OPTION_COUNT]
            );
        }
        let lsb = decode(
            RetiredDrop::LittleSwagBoxes,
            fixture(RetiredDrop::LittleSwagBoxes),
        )
        .unwrap();
        assert_eq!(lsb.args.name_prefix, "box");
        assert_eq!(lsb.args.figure_name_prefix, "figure");
        assert_eq!(lsb.args.discount_mints_per_wallet, 1);
        let poncho = decode(
            RetiredDrop::PonchoDrifella,
            fixture(RetiredDrop::PonchoDrifella),
        )
        .unwrap();
        assert_eq!(poncho.args.name_prefix, "pack");
        assert_eq!(poncho.args.figure_name_prefix, "card");
        assert_eq!(poncho.args.discount_mints_per_wallet, 3);
    }

    #[test]
    fn rejects_source_edits_truncation_and_cross_drop_substitution() {
        for drop in [RetiredDrop::LittleSwagBoxes, RetiredDrop::PonchoDrifella] {
            let source = fixture(drop);
            for index in 0..source.len() {
                let mut modified = source.to_vec();
                modified[index] ^= 1;
                assert!(
                    decode(drop, &modified).is_err(),
                    "accepted modified byte {index}"
                );
            }
            for length in [0, 7, 8, source.len() - 1] {
                assert!(decode(drop, &source[..length]).is_err());
            }
            let mut extended = source.to_vec();
            extended.push(0);
            assert!(decode(drop, &extended).is_err());
        }
        assert!(decode(
            RetiredDrop::LittleSwagBoxes,
            fixture(RetiredDrop::PonchoDrifella)
        )
        .is_err());
        assert!(decode(
            RetiredDrop::PonchoDrifella,
            fixture(RetiredDrop::LittleSwagBoxes)
        )
        .is_err());
    }

    #[test]
    fn rejects_wrong_source_owner_address_collection_or_authority() {
        let drop = RetiredDrop::LittleSwagBoxes;
        let binding = drop.binding();
        let correct = collection();
        for (source_key, source_owner, collection_key, collection_owner) in [
            (
                Pubkey::new_unique(),
                binding.program,
                binding.collection,
                MPL_CORE_PROGRAM_ID,
            ),
            (
                binding.config,
                Pubkey::new_unique(),
                binding.collection,
                MPL_CORE_PROGRAM_ID,
            ),
            (
                binding.config,
                binding.program,
                Pubkey::new_unique(),
                MPL_CORE_PROGRAM_ID,
            ),
            (
                binding.config,
                binding.program,
                binding.collection,
                Pubkey::new_unique(),
            ),
        ] {
            assert!(read_import(
                drop,
                source_key,
                source_owner,
                fixture(drop),
                collection_key,
                collection_owner,
                &correct
            )
            .is_err());
        }
        for invalid in [
            vec![],
            vec![5],
            {
                let mut data = correct.clone();
                data[0] = 1;
                data
            },
            {
                let mut data = correct.clone();
                data[1] ^= 1;
                data
            },
        ] {
            assert!(read_import(
                drop,
                binding.config,
                binding.program,
                fixture(drop),
                binding.collection,
                MPL_CORE_PROGRAM_ID,
                &invalid
            )
            .is_err());
        }
    }
}
