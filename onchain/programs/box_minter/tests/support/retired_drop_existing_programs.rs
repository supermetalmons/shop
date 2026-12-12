use super::*;
use box_minter::RetiredDrop;

struct Fixture {
    drop: RetiredDrop,
    old_program: Pubkey,
    source: Pubkey,
    collection: Pubkey,
    treasury: Pubkey,
    box_asset: Pubkey,
    figure_asset: Pubkey,
    figure_id: u16,
    supply: u32,
    items: usize,
    base: &'static str,
    source_data: &'static [u8],
    collection_data: &'static [u8],
    box_data: &'static [u8],
    figure_data: &'static [u8],
}

fn fixture(drop: RetiredDrop) -> Fixture {
    match drop {
        RetiredDrop::LittleSwagBoxes => Fixture {
            drop,
            old_program: key("22NeePs5wgkzP4j5sPzfzJqXsFAu9SUMiGBznPQVaAep"),
            source: key("iGsmSPPYJovrb7jNFCX6BimZN5Z7dpkmCuW9SYAgcMc"),
            collection: key("7c3tY7nEZ6yDuUCrsL6dX7AFcCqKbwMwS6HRvdZXeQXr"),
            treasury: key("8wtxG6HMg4sdYGixfEvJ9eAATheyYsAU3Y7pTmqeA5nM"),
            box_asset: key("13fqRTCV4FbTUF1yc899fWfcgSB5HkjEdaFS9DjAbx9C"),
            figure_asset: key("14aykiqDb5SRNFU2LjDLtPKYxzN8AWC7jkoz4uAiiV5L"),
            figure_id: 428,
            supply: 333,
            items: 3,
            base: "https://cdn.lil.org/nft/little_swag_boxes/json",
            source_data: include_bytes!("../fixtures/retired_lsb_config.bin"),
            collection_data: include_bytes!("../fixtures/retired_lsb_collection.bin"),
            box_data: include_bytes!("../fixtures/retired_lsb_box.bin"),
            figure_data: include_bytes!("../fixtures/retired_lsb_figure.bin"),
        },
        RetiredDrop::PonchoDrifella => Fixture {
            drop,
            old_program: key("C96UF1dNPzAiRoWPDyU1BRVez5Rfqf2WeFy6gipkBS5A"),
            source: key("2bYowarQZyoBjHmu1fzHDnWUfQRctLL4YHr7yhYjnVQq"),
            collection: key("JCTP3kK3xGtWs5mDHxJBuRro38HftaiCDdKsfkXuK2gH"),
            treasury: key("AmzcjtuzXkSziYHRqmavPiTsbJveW13wiRhCTRnuheiq"),
            box_asset: key("EUutuy4RZNVC4ZAfPtJx19tvqC6JZ13Vx6YfkB34VUH"),
            figure_asset: key("DDUtw3Rx3ESt91kr6rTM2yHcBYgszW2ChwbqX6yoxvD"),
            figure_id: 68,
            supply: 207,
            items: 1,
            base: "https://cdn.lil.org/nft/poncho_drifella/json",
            source_data: include_bytes!("../fixtures/retired_poncho_config.bin"),
            collection_data: include_bytes!("../fixtures/retired_poncho_collection.bin"),
            box_data: include_bytes!("../fixtures/retired_poncho_box.bin"),
            figure_data: include_bytes!("../fixtures/retired_poncho_figure.bin"),
        },
    }
}

fn new_retired_harness(fixture: &Fixture) -> Harness {
    let root = PathBuf::from(
        env::var_os("TWO_CONFIG_FIXTURES_DIR").expect("TWO_CONFIG_FIXTURES_DIR is required"),
    );
    let candidate =
        PathBuf::from(env::var_os("BOX_MINTER_SBF_PATH").expect("BOX_MINTER_SBF_PATH is required"));
    assert!(root.is_absolute() && candidate.is_absolute());
    let mut svm = LiteSVM::new()
        .with_sigverify(false)
        .with_transaction_history(0);
    for (name, address) in [
        ("mpl_core", MPL_CORE),
        ("bubblegum", BUBBLEGUM),
        ("compression", COMPRESSION),
        ("mpl_noop", MPL_NOOP),
        ("spl_noop", SPL_NOOP),
    ] {
        svm.add_program(
            key(address),
            &fs::read(root.join("mainnet-beta").join(format!("{name}.so"))).unwrap(),
        )
        .unwrap();
    }
    let bytes = fs::read(candidate).unwrap();
    assert_eq!(
        u32::from_le_bytes(bytes[48..52].try_into().unwrap()),
        3,
        "Candidate must be SBPFv3"
    );
    let program = key("7FGMn1z6TMi6ndyVooP9n1y3zuWhcrxfcJgcSQs6VNNU");
    svm.add_program(program, &bytes).unwrap();
    assert!(svm.get_account(&fixture.old_program).is_none());
    let admin = key(ADMIN);
    let payer = Pubkey::new_from_array(fixture.box_data[1..33].try_into().unwrap());
    let figure_owner = Pubkey::new_from_array(fixture.figure_data[1..33].try_into().unwrap());
    let recipients = [Pubkey::new_unique(), Pubkey::new_unique()];
    for address in [
        admin,
        payer,
        figure_owner,
        fixture.treasury,
        recipients[0],
        recipients[1],
    ]
    .into_iter()
    .collect::<BTreeSet<_>>()
    {
        svm.set_account(
            address,
            Account {
                lamports: 1_000_000_000_000,
                data: vec![],
                owner: system_program::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    }
    for (address, owner, data) in [
        (fixture.source, fixture.old_program, fixture.source_data),
        (fixture.collection, key(MPL_CORE), fixture.collection_data),
        (fixture.box_asset, key(MPL_CORE), fixture.box_data),
        (fixture.figure_asset, key(MPL_CORE), fixture.figure_data),
    ] {
        svm.set_account(
            address,
            Account {
                lamports: svm.minimum_balance_for_rent_exemption(data.len()),
                data: data.to_vec(),
                owner,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    }
    let config = Pubkey::find_program_address(&[b"config", &fixture.drop.seed()], &program).0;
    Harness {
        svm,
        program,
        cluster: "mainnet-beta",
        admin,
        payer,
        collection: fixture.collection,
        treasury: fixture.treasury,
        recipients,
        sales: config,
        operations: config,
        public_supply: fixture.supply,
        price_lamports: 1,
        metadata_base: fixture.base,
    }
}

fn set_delegates(h: &mut Harness) {
    let mut before = collection_identity(&h.account(h.collection));
    let mut data = vec![7, 4];
    data.extend_from_slice(&2u32.to_le_bytes());
    for address in [h.admin, h.operations] {
        data.extend_from_slice(address.as_ref());
    }
    h.send(
        "authorize imported config",
        h.admin,
        vec![Instruction {
            program_id: key(MPL_CORE),
            accounts: vec![
                AccountMeta::new(h.collection, false),
                AccountMeta::new(h.admin, true),
                AccountMeta::new_readonly(h.admin, true),
                AccountMeta::new_readonly(system_program::ID, false),
                AccountMeta::new_readonly(key(SPL_NOOP), false),
            ],
            data,
        }],
    );
    before.delegates = vec![h.admin, h.operations];
    assert_eq!(collection_identity(&h.account(h.collection)), before);
}

fn update_uri(h: &mut Harness, asset: Pubkey, target: &str) {
    let mut before = core_asset(&h.account(asset));
    let mut data = vec![15, 0, 1];
    push_string(&mut data, target);
    data.push(0);
    h.send(
        "compact existing NFT URI",
        h.admin,
        vec![Instruction {
            program_id: key(MPL_CORE),
            accounts: vec![
                AccountMeta::new(asset, false),
                AccountMeta::new_readonly(h.collection, false),
                AccountMeta::new(h.admin, true),
                AccountMeta::new_readonly(h.admin, true),
                AccountMeta::new_readonly(system_program::ID, false),
                AccountMeta::new_readonly(key(SPL_NOOP), false),
            ],
            data,
        }],
    );
    before.uri = target.to_string();
    assert_eq!(core_asset(&h.account(asset)), before);
}

fn open(h: &Harness, fixture: &Fixture) -> (Instruction, Pubkey, Vec<Pubkey>) {
    let pending =
        Pubkey::find_program_address(&[b"open", fixture.box_asset.as_ref()], &h.program).0;
    let figures: Vec<_> = (0..fixture.items)
        .map(|index| {
            Pubkey::find_program_address(&[b"pdude", pending.as_ref(), &[index as u8]], &h.program)
                .0
        })
        .collect();
    let mut ix = h.ix(
        box_minter::accounts::StartOpenBox {
            config: h.operations,
            payer: h.payer,
            box_asset: fixture.box_asset,
            vault: h.admin,
            core_collection: h.collection,
            mpl_core_program: key(MPL_CORE),
            system_program: system_program::ID,
            log_wrapper: key(SPL_NOOP),
            pending,
        },
        box_minter::instruction::StartOpenBox {},
    );
    ix.accounts.extend(
        figures
            .iter()
            .map(|figure| AccountMeta::new(*figure, false)),
    );
    (ix, pending, figures)
}

fn mint_legacy_receipt(h: &mut Harness, tree: Pubkey, tree_config: Pubkey, fixture: &Fixture) {
    let mut data = vec![120, 121, 23, 146, 173, 110, 199, 205];
    push_string(&mut data, "existing legacy receipt");
    push_string(&mut data, "");
    push_string(
        &mut data,
        &format!("{}/receipts/figures/1.json", fixture.base),
    );
    data.extend_from_slice(&[0, 0, 0, 1, 1, 0]);
    data.extend_from_slice(&0u32.to_le_bytes());
    data.push(1);
    data.extend_from_slice(h.collection.as_ref());
    data.extend_from_slice(&[0, 0]);
    let ix = Instruction {
        program_id: key(BUBBLEGUM),
        accounts: vec![
            AccountMeta::new(tree_config, false),
            AccountMeta::new(h.admin, true),
            AccountMeta::new_readonly(h.admin, true),
            AccountMeta::new_readonly(h.admin, true),
            AccountMeta::new_readonly(h.payer, false),
            AccountMeta::new_readonly(h.payer, false),
            AccountMeta::new(tree, false),
            AccountMeta::new(h.collection, false),
            AccountMeta::new_readonly(key(CORE_CPI_SIGNER), false),
            AccountMeta::new_readonly(key(MPL_NOOP), false),
            AccountMeta::new_readonly(key(COMPRESSION), false),
            AccountMeta::new_readonly(key(MPL_CORE), false),
            AccountMeta::new_readonly(system_program::ID, false),
        ],
        data,
    };
    h.send("seed preexisting legacy receipt", h.admin, vec![ix]);
    assert_eq!(Reader::new(&h.account(tree_config).data, 80).u64(), 1);
}

fn run_retired_gate(drop: RetiredDrop) {
    let fixture = fixture(drop);
    let mut h = new_retired_harness(&fixture);
    let (tree, tree_config) = h.create_tree();
    mint_legacy_receipt(&mut h, tree, tree_config, &fixture);
    let original_tree = h.account(tree);
    let original_tree_config = h.account(tree_config);
    let original_source = h.account(fixture.source);
    let original_collection = h.account(h.collection);
    let original_box = h.account(fixture.box_asset);
    let original_figure = h.account(fixture.figure_asset);
    let import = h.ix(
        box_minter::accounts::ImportRetiredDrop {
            config: h.operations,
            admin: h.admin,
            legacy_config: fixture.source,
            core_collection: h.collection,
            system_program: system_program::ID,
        },
        box_minter::instruction::ImportRetiredDrop { drop },
    );
    h.send(
        "import retained closed-program config",
        h.admin,
        vec![import.clone()],
    );
    assert_eq!(h.account(fixture.source), original_source);
    assert_eq!(h.account(h.collection), original_collection);
    assert_eq!(h.account(tree), original_tree);
    assert_eq!(h.account(tree_config), original_tree_config);
    assert_eq!(h.account(fixture.box_asset), original_box);
    assert_eq!(h.account(fixture.figure_asset), original_figure);
    assert_eq!(h.config(h.operations).minted, fixture.supply);
    assert!(!h.config(h.operations).started);
    h.reject("import replay", h.admin, import, "already in use");
    let (legacy_open, pending, _) = open(&h, &fixture);
    h.reject(
        "legacy URI cannot bypass compact checks",
        h.payer,
        legacy_open,
        "InvalidAssetMetadata",
    );
    assert_missing_or_closed(&h, pending);
    let box_id = match drop {
        RetiredDrop::LittleSwagBoxes => 160,
        RetiredDrop::PonchoDrifella => 77,
    };
    update_uri(
        &mut h,
        fixture.box_asset,
        &format!("{}/b{box_id}.json", fixture.base),
    );
    update_uri(
        &mut h,
        fixture.figure_asset,
        &format!("{}/f{}.json", fixture.base, fixture.figure_id),
    );
    set_delegates(&mut h);
    assert_eq!(h.account(tree), original_tree);
    assert_eq!(h.account(tree_config), original_tree_config);
    let (mut unauthorized, _, _) = open(&h, &fixture);
    unauthorized.accounts[1].pubkey = h.recipients[0];
    h.reject(
        "holder authorization is preserved",
        h.recipients[0],
        unauthorized,
        "InvalidAssetOwner",
    );
    let (start, pending, figures) = open(&h, &fixture);
    h.send(
        "open legacy NFT using imported shared config",
        h.payer,
        vec![start],
    );
    let pending_state =
        PendingOpenBox::try_deserialize(&mut h.account(pending).data.as_slice()).unwrap();
    assert_eq!(pending_state.config, h.operations);
    assert_eq!(pending_state.owner, h.payer);
    assert_eq!(pending_state.dudes, figures);
    let (repeat, _, _) = open(&h, &fixture);
    h.reject("duplicate open", h.payer, repeat, "PendingAlreadyExists");
    let ids: Vec<u16> = (1..=fixture.items as u16).collect();
    let mut finalize = h.ix(
        box_minter::accounts::FinalizeOpenBox {
            config: h.operations,
            cosigner: h.admin,
            box_asset: fixture.box_asset,
            core_collection: h.collection,
            mpl_core_program: key(MPL_CORE),
            system_program: system_program::ID,
            log_wrapper: key(SPL_NOOP),
            pending,
            user: h.payer,
        },
        box_minter::instruction::FinalizeOpenBox {
            args: FinalizeOpenBoxArgs {
                dude_ids: ids.clone(),
            },
        },
    );
    finalize.accounts.extend(
        figures
            .iter()
            .map(|figure| AccountMeta::new(*figure, false)),
    );
    let mut wrong_user = finalize.clone();
    wrong_user.accounts[8].pubkey = h.recipients[0];
    h.reject(
        "finalization cannot redirect holder",
        h.admin,
        wrong_user,
        "InvalidPendingRecord",
    );
    h.send(
        "finish imported shared opening",
        h.admin,
        vec![finalize.clone()],
    );
    assert_missing_or_closed(&h, pending);
    assert_eq!(h.account(fixture.box_asset).data, vec![0]);
    for (figure, id) in figures.iter().zip(ids.iter()) {
        let state = core_asset(&h.account(*figure));
        assert_eq!(state.owner, h.payer);
        assert_eq!(state.update_authority, Some(h.collection));
        assert_eq!(state.uri, format!("{}/f{id}.json", fixture.base));
    }
    h.reject(
        "duplicate finalize",
        h.admin,
        finalize,
        "InvalidPendingRecord",
    );
    h.payer = core_asset(&h.account(fixture.figure_asset)).owner;
    let delivery_id = 291u32;
    let (delivery, delivery_bump) = Pubkey::find_program_address(
        &[
            b"delivery",
            h.operations.as_ref(),
            &delivery_id.to_le_bytes(),
        ],
        &h.program,
    );
    let mut deliver = h.ix(
        box_minter::accounts::Deliver {
            config: h.operations,
            cosigner: h.admin,
            payer: h.payer,
            treasury: h.treasury,
            core_collection: h.collection,
            mpl_core_program: key(MPL_CORE),
            system_program: system_program::ID,
            log_wrapper: key(SPL_NOOP),
            delivery,
        },
        box_minter::instruction::Deliver {
            args: DeliverArgs {
                delivery_id,
                delivery_fee_lamports: 0,
                delivery_bump,
            },
        },
    );
    deliver
        .accounts
        .push(AccountMeta::new(fixture.figure_asset, false));
    h.send(
        "redeem existing figure through imported config",
        h.payer,
        vec![deliver.clone()],
    );
    h.reject(
        "duplicate delivery",
        h.payer,
        deliver,
        "DeliveryAlreadyExists",
    );
    assert_eq!(core_asset(&h.account(fixture.figure_asset)).owner, h.admin);
    let burn = Instruction {
        program_id: key(MPL_CORE),
        accounts: vec![
            AccountMeta::new(fixture.figure_asset, false),
            AccountMeta::new(h.collection, false),
            AccountMeta::new(h.admin, true),
            AccountMeta::new_readonly(h.admin, true),
            AccountMeta::new_readonly(system_program::ID, false),
            AccountMeta::new_readonly(key(SPL_NOOP), false),
        ],
        data: vec![12, 0],
    };
    let receipt = h.receipts_ix(
        h.operations,
        tree,
        tree_config,
        vec![],
        vec![fixture.figure_id],
    );
    let tx = h.transaction(h.admin, vec![burn, receipt]);
    let keys = tx.message.account_keys.clone();
    let result = h.svm.send_transaction(tx).unwrap();
    let minted: Vec<_> = result
        .inner_instructions
        .iter()
        .flatten()
        .filter(|inner| keys[inner.instruction.program_id_index as usize] == key(BUBBLEGUM))
        .map(|inner| {
            let mut reader = Reader::new(&inner.instruction.data, 8);
            let name = reader.string();
            reader.string();
            (name, reader.string())
        })
        .collect();
    assert_eq!(minted.len(), 1);
    assert_eq!(
        minted[0].1,
        format!("{}/rf{}.json", fixture.base, fixture.figure_id)
    );
    assert_eq!(Reader::new(&h.account(tree_config).data, 80).u64(), 2);
    assert_eq!(h.account(fixture.figure_asset).data, vec![0]);
    let close = h.ix(
        box_minter::accounts::CloseDelivery {
            config: h.operations,
            cosigner: h.admin,
            delivery,
            system_program: system_program::ID,
        },
        box_minter::instruction::CloseDelivery {
            _args: CloseDeliveryArgs {
                delivery_id,
                delivery_bump,
            },
        },
    );
    h.send("close restored delivery record", h.admin, vec![close]);
    assert_missing_or_closed(&h, delivery);
    assert_eq!(h.config(h.operations).minted, fixture.supply);
    assert!(!h.config(h.operations).started);
    assert_eq!(h.account(fixture.source), original_source);
    assert!(h.svm.get_account(&fixture.old_program).is_none());
}

#[test]
fn retired_lsb_import_and_real_program_lifecycle() {
    run_retired_gate(RetiredDrop::LittleSwagBoxes);
}

#[test]
fn retired_poncho_import_and_real_program_lifecycle() {
    run_retired_gate(RetiredDrop::PonchoDrifella);
}
