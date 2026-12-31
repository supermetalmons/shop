import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import bs58 from 'bs58';
import {
  AddressLookupTableInstruction, AddressLookupTableProgram, Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction,
  TransactionInstruction,
  type AccountInfo, type Connection,
} from '@solana/web3.js';
import { runStandardDropDeployment } from '../../../scripts/deploy-all-onchain.ts';
import { boxMinterConfigPda, decodeBoxMinterConfigForDeployPreflight } from '../../../scripts/shared/boxMinterDeployment.ts';
import { buildDiscountMerkleData, resolveDeploymentDiscountAddresses } from '../../../scripts/shared/deploymentDiscounts.ts';
import { readDeploymentDropRegistry } from '../../../scripts/shared/deploymentRegistry.ts';
import { deploymentDigest, openDropJournal } from '../../../scripts/shared/dropDeploymentJournal.ts';
import { deployDropResources, planDropResources, preflightDropCollection } from '../../../scripts/shared/dropResources.ts';
import { defineNewDropConfig } from '../../../scripts/shared/newDropConfig.ts';
import { bubblegumTreeConfigPda, checkedReceiptTreeSpace } from '../../../scripts/shared/receiptTree.ts';
import { DEPLOYMENT_DROPS, RECEIPT_POOL_DEPLOYMENTS } from '../../../shared/deploymentRegistry.ts';
import { SOLANA_GENESIS_HASHES } from '../../../shared/solanaGenesis.ts';
import { BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, MPL_CORE_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS } from '../../../shared/solanaProgramAddresses.ts';
import { deploymentRegistryFixture } from '../../helpers/deploymentRegistryFixture.ts';
import { account, collectionBytes, configuration, lookupAccount, treeAccounts } from '../../helpers/solanaDropResources.ts';

const dropId = 'recovery_devnet';
const source = DEPLOYMENT_DROPS.clear_cards_devnet_v3;
const program = new PublicKey(source.boxMinterProgramId);
const configPda = boxMinterConfigPda(program, createHash('sha256').update(dropId).digest());
const steps = ['collection', 'initialize', 'receipt-tree', 'lookup-table'];

function fixture(t: TestContext, existing = false, bubblegum = true) {
  t.mock.method(console, 'log', () => {});
  const root = mkdtempSync(join(tmpdir(), 'standard-drop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts/newDrops'), { recursive: true });
  mkdirSync(join(root, 'shared'));
  const registry = join(root, 'shared/deployments.json');
  const original = deploymentRegistryFixture({ [source.dropId]: source });
  writeFileSync(registry, original);
  const payer = Keypair.generate();
  const authority = payer.publicKey.toBase58();
  const fixed = Keypair.generate().publicKey.toBase58();
  const creators = [{ address: authority, share: 100 }];
  const collectionMetadata = { name: 'Test Drop', creators };
  const metadataBase = 'https://example.com/recovery';
  const recipe = defineNewDropConfig({
    shared: { isMainnet: false, dropSymbol: 'test', sellerFeeBasisPoints: 500 },
    deploy: { reuseProgramId: true, reuseProgramIdFromDropId: source.dropId, ...(existing ? { coreCollectionPubkey: fixed } : {}) },
    onchain: { dropId, dropFamily: 'default', metadataBase, collectionMetadata, treasury: authority,
      receiptsTree: { maxDepth: 14, maxBufferSize: 64, canopyDepth: 0 },
      priceSol: 1, discountPriceSol: 1, stripeCheckoutEnabled: false, discountMintsPerWallet: 1,
      maxSupply: 10, itemsPerBox: 1, maxPerTx: 2, namePrefix: 'box', figureNamePrefix: 'figure' },
  });
  const saveRecipe = () => writeFileSync(join(root, `scripts/newDrops/${dropId}.ts`), `export const NEW_DROP = ${JSON.stringify(recipe)};`);
  saveRecipe();
  const collectionMetadataUri = `${metadataBase}/collection.json`;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests++;
    assert.equal(url, collectionMetadataUri);
    return Response.json({ name: collectionMetadata.name, symbol: 'test', seller_fee_basis_points: 500, properties: { creators } });
  });
  const sent: string[] = [];
  const accounts = new Map<string, AccountInfo<Buffer>>();
  const state = { interrupt: '', conflict: false, slot: 100, prompts: 0, collection: fixed, tree: '', lookup: '', editRecipe: false };
  const core = (creator = authority, royaltiesAuthority?: PublicKey | null) => account(collectionBytes(payer.publicKey, [configPda, payer.publicKey], {
    collectionMetadata: { ...collectionMetadata, creators: [{ address: creator }] }, collectionMetadataUri, royaltiesAuthority,
  }, bubblegum), MPL_CORE_PROGRAM_ADDRESS);
  if (existing) accounts.set(fixed, core(program.toBase58()));
  for (const key of [MPL_CORE_PROGRAM_ADDRESS, BUBBLEGUM_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS,
    MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, program.toBase58()]) {
    accounts.set(key, { ...account(Buffer.alloc(1), key), executable: true });
  }
  const rpc: Partial<Connection> = {
    async getGenesisHash() { return SOLANA_GENESIS_HASHES.devnet; },
    async getAccountInfo(key) { return accounts.get(key.toBase58()) ?? null; },
    async getMultipleAccountsInfoAndContext(keys, options) {
      assert(options && typeof options === 'object' && options.commitment === 'finalized' && options.minContextSlot! <= state.slot);
      return { context: { slot: state.slot }, value: keys.map(key => accounts.get(key.toBase58()) ?? null) };
    },
    async getSlot() { return state.slot; },
    async getMinimumBalanceForRentExemption() { return 1_000_000; },
    async getLatestBlockhash() {
      return { blockhash: new PublicKey(Buffer.alloc(32, state.slot)).toBase58(), lastValidBlockHeight: 500 };
    },
    async getSignatureStatuses() { return { context: { slot: state.slot }, value: [null] }; },
    async sendRawTransaction(bytes) {
      const tx = Transaction.from(bytes);
      assert(tx.verifySignatures());
      const [first, next] = tx.instructions;
      const address = first.keys[0].pubkey.toBase58();
      state.slot++;
      if (first.programId.toBase58() === MPL_CORE_PROGRAM_ADDRESS) {
        state.collection = address;
        sent.push(existing ? 'royalties' : 'collection');
        accounts.set(address, core());
      } else if (first.programId.equals(program)) {
        assert.equal(address, configPda.toBase58());
        sent.push('initialize');
        const data = configuration({
          ...source, ...recipe.onchain, collectionMint: state.collection, symbol: 'test', paymentRouting: undefined,
          operationsConfig: undefined, treasury: authority,
          discountMerkleRoot: buildDiscountMerkleData(resolveDeploymentDiscountAddresses({ root, config: recipe.onchain })).root.toString('hex'),
        }, payer.publicKey, 'mint', false, 0);
        accounts.set(address, account(data, program.toBase58()));
      } else if (first.programId.equals(SystemProgram.programId)) {
        const create = SystemInstruction.decodeCreateAccount(first);
        state.tree = create.newAccountPubkey.toBase58();
        sent.push('receipt-tree');
        const [tree, config] = treeAccounts({ authority, receiptTree: { address: state.tree, space: create.space } });
        accounts.set(state.tree, tree);
        accounts.set(bubblegumTreeConfigPda(create.newAccountPubkey).toBase58(), config);
      } else {
        assert(first.programId.equals(AddressLookupTableProgram.programId));
        const extend = AddressLookupTableInstruction.decodeExtendLookupTable(next);
        sent.push('lookup-table');
        state.lookup = address;
        accounts.set(address, lookupAccount(payer.publicKey, extend.addresses, state.slot));
        if (state.conflict) writeFileSync(registry, deploymentRegistryFixture({}));
      }
      if (state.interrupt === sent.at(-1)) throw new Error('lost RPC reply');
      return bs58.encode(tx.signature!);
    },
    async confirmTransaction() { return { context: { slot: state.slot }, value: { err: null } }; },
  };
  const run = (initializer = payer.publicKey) => runStandardDropDeployment([dropId], {
    root, initializer, createConnection: () => { requests++; return rpc as Connection; }, promptPrivateKey: async () => {
      state.prompts++;
      if (state.editRecipe) writeFileSync(join(root, `scripts/newDrops/${dropId}.ts`), 'export const NEW_DROP = {};');
      return bs58.encode(payer.secretKey);
    },
  });
  return {
    state, run, accounts, sent, registry, original, journal: () => openDropJournal(root, dropId), payer, connection: rpc as Connection,
    root, recipe, saveRecipe, creators, core, get requests() { return requests; },
    proof: join(root, 'src/drops/discountMerkles/default.json'),
  };
}

for (const step of [...steps, 'royalties']) test(`standard deploy recovers a lost ${step} reply without repeat funding`, async t => {
  const f = fixture(t, step === 'royalties');
  f.state.interrupt = step;
  await assert.rejects(f.run(), /lost RPC reply/);
  assert.equal(readFileSync(f.registry, 'utf8'), f.original);
  await f.run();
  const drop = (await readDeploymentDropRegistry(f.registry)).drops[dropId];
  assert.deepEqual(f.sent, step === 'royalties' ? ['royalties', ...steps.slice(1)] : steps);
  assert.equal(drop.collectionMint, f.state.collection);
  assert.equal(drop.receiptsMerkleTree, f.state.tree);
  assert.equal(drop.deliveryLookupTable, f.state.lookup);
  assert(f.journal().registration?.complete);
  await assert.rejects(f.run(), /already exists/);
  assert.equal(f.state.prompts, 2);
});

async function interruptedRegistration(f: ReturnType<typeof fixture>) {
  f.state.conflict = true;
  await assert.rejects(f.run(), /did not match/);
  assert.equal(f.journal().registration?.complete, false);
  const prepared = readFileSync(f.journal().filePath);
  writeFileSync(f.registry, f.original);
  await f.run();
  assert.deepEqual(f.sent, steps);
  assert(f.journal().registration?.complete);
  writeFileSync(f.journal().filePath, prepared);
  return { committed: readFileSync(f.registry, 'utf8'), requests: f.requests, prepared };
}

test('failed registry commit reuses the entire funded deployment after the conflict is resolved', async t => {
  const f = fixture(t);
  const { committed, requests } = await interruptedRegistration(f);
  await f.run();
  assert.equal(f.requests, requests);
  assert.equal(f.state.prompts, 2);
  assert.equal(readFileSync(f.registry, 'utf8'), committed);
  assert.deepEqual(f.sent, steps);
  assert(f.journal().registration?.complete);
});

test('local registration recovery restores a missing family proof using the original discounted whitelist', async t => {
  const f = fixture(t);
  f.recipe.onchain.discountPriceSol = 0.5;
  f.recipe.onchain.discountWhitelistCsvRelativePath = 'wallets.csv';
  writeFileSync(join(f.root, 'wallets.csv'), `${f.payer.publicKey}\n${program}\n`);
  f.saveRecipe();
  const { committed, requests } = await interruptedRegistration(f);
  const proof = readFileSync(f.proof);
  rmSync(f.proof);
  await f.run();
  assert.deepEqual(readFileSync(f.proof), proof);
  assert(f.journal().registration?.complete);
  assert.equal(f.requests, requests);
  assert.equal(f.state.prompts, 2);
  assert.deepEqual(f.sent, steps);
  assert.equal(readFileSync(f.registry, 'utf8'), committed);
});

test('recovery refuses corrupt proofs, conflicting registry rows and changed whitelist or family before completion', async t => {
  const f = fixture(t);
  const { requests, prepared, committed } = await interruptedRegistration(f);
  writeFileSync(f.proof, '{}');
  await assert.rejects(f.run(), /conflicts with the generated dataset/);
  assert.equal(readFileSync(f.proof, 'utf8'), '{}');
  rmSync(f.proof);
  const changed = JSON.parse(committed);
  changed.drops[dropId].collectionName = 'Another collection';
  writeFileSync(f.registry, JSON.stringify(changed));
  await assert.rejects(f.run(), /conflicts with the prepared deployment/);
  writeFileSync(f.registry, committed);
  f.recipe.onchain.discountWhitelistCsvRelativePath = 'wallets.csv';
  writeFileSync(join(f.root, 'wallets.csv'), `${f.payer.publicKey}\n`);
  f.saveRecipe();
  await assert.rejects(f.run(), /Merkle root differs/);
  delete f.recipe.onchain.discountWhitelistCsvRelativePath;
  f.recipe.onchain.dropFamily = 'little_swag_boxes';
  f.saveRecipe();
  await assert.rejects(f.run(), /Discount family/);
  assert.equal(existsSync(f.proof), false);
  assert.deepEqual(readFileSync(f.journal().filePath), prepared);
  assert.equal(f.requests, requests);
  assert.equal(f.state.prompts, 2);
  assert.deepEqual(f.sent, steps);
});

test('implicit program selection resumes the pinned program even after a second lineage is registered', async t => {
  const f = fixture(t);
  delete f.recipe.deploy.reuseProgramIdFromDropId;
  f.saveRecipe();
  f.state.interrupt = 'collection';
  await assert.rejects(f.run(), /lost RPC reply/);
  const secondId = 'another_devnet';
  const secondProgram = Keypair.generate().publicKey;
  const second = {
    ...source, dropId: secondId, boxMinterProgramId: secondProgram.toBase58(),
    boxMinterConfigPda: boxMinterConfigPda(secondProgram, createHash('sha256').update(secondId).digest()).toBase58(),
    collectionMint: Keypair.generate().publicKey.toBase58(), receiptsMerkleTree: Keypair.generate().publicKey.toBase58(),
    deliveryLookupTable: Keypair.generate().publicKey.toBase58(),
  };
  const signed = readFileSync(f.journal().filePath);
  writeFileSync(f.registry, deploymentRegistryFixture({ [secondId]: second }));
  await assert.rejects(f.run(), /from the deployment journal no longer matches/);
  assert.deepEqual(readFileSync(f.journal().filePath), signed);
  writeFileSync(f.registry, deploymentRegistryFixture({ [secondId]: second, [source.dropId]: source }));
  await f.run();
  const { drops } = await readDeploymentDropRegistry(f.registry);
  assert.equal(drops[dropId].boxMinterProgramId, program.toBase58());
  assert.equal(drops[secondId].boxMinterProgramId, secondProgram.toBase58());
  assert.deepEqual(f.sent, steps);
  assert(f.journal().registration?.complete);
});

test('a wrong initializer cannot fund the first resource or bind a new journal', async t => {
  const f = fixture(t);
  await assert.rejects(f.run(program), /requires initializer/);
  assert.deepEqual(f.sent, []);
  assert.equal(f.journal().plan, undefined);
});

for (const [tree, message] of [
  [{ maxDepth: 20, maxBufferSize: 64, canopyDepth: 18 }, /16821432 bytes.*10485760-byte account limit/],
  [{ maxDepth: 14, maxBufferSize: 512, canopyDepth: 0 }, /does not support receipt tree/],
  [{ maxDepth: 26, maxBufferSize: 64, canopyDepth: 9 }, /does not support receipt tree/],
  [{ maxDepth: 24, maxBufferSize: 64, canopyDepth: 0 }, /24 proof accounts.*at most 17.*canopyDepth to at least 7/],
] as const) test(`reject receipt tree ${JSON.stringify(tree)} before network, credentials or funding`, async t => {
  const f = fixture(t);
  f.recipe.onchain.receiptsTree = tree;
  f.saveRecipe();
  await assert.rejects(f.run(), message);
  assert.equal(f.requests, 0);
  assert.equal(f.state.prompts, 0);
  assert.deepEqual(f.sent, []);
  assert.equal(f.journal().plan, undefined);
  assert.equal(existsSync(f.proof), false);
  assert.equal(readFileSync(f.registry, 'utf8'), f.original);
});

test('dedicated receipt trees allow supported sizes up to the last canopy that fits', () => {
  assert.equal(checkedReceiptTreeSpace({ maxDepth: 30, maxBufferSize: 2048, canopyDepth: 17 }), 10_437_624);
  assert.equal(checkedReceiptTreeSpace({ maxDepth: 20, maxBufferSize: 64, canopyDepth: 17 }), 8_432_824);
  assert.throws(() => checkedReceiptTreeSpace({ maxDepth: 30, maxBufferSize: 2048, canopyDepth: 18 }), /account limit/);
});

for (const reuse of [true, false]) test(`reject missing BubblegumV2 before program or collection funding (reuse=${reuse})`, async t => {
  const f = fixture(t, true, false);
  f.recipe.deploy.reuseProgramId = reuse;
  if (!reuse) delete f.recipe.deploy.reuseProgramIdFromDropId;
  f.saveRecipe();
  await assert.rejects(f.run(), /missing BubblegumV2/);
  assert.deepEqual(f.sent, []);
  assert.equal(f.journal().plan, undefined);
  assert.equal(existsSync(join(f.root, 'onchain')), false);
});

test('reject an oversized collection transaction before a fresh program build', async t => {
  const f = fixture(t);
  f.recipe.deploy.reuseProgramId = false;
  delete f.recipe.deploy.reuseProgramIdFromDropId;
  f.creators.splice(0, 1, ...Array.from({ length: 25 }, () => ({ address: Keypair.generate().publicKey.toBase58(), share: 4 })));
  f.saveRecipe();
  await assert.rejects(f.run(), /Transaction too large/);
  assert.deepEqual(f.sent, []);
  assert.equal(f.journal().plan, undefined);
  assert.equal(existsSync(join(f.root, 'onchain')), false);
});

for (const immutable of [true, false]) test(`an unauthorized royalty change stops before program reservation (immutable=${immutable})`, async t => {
  const f = fixture(t, true);
  f.recipe.deploy.reuseProgramId = false;
  delete f.recipe.deploy.reuseProgramIdFromDropId;
  f.saveRecipe();
  f.accounts.set(f.state.collection, f.core(program.toBase58(), immutable ? null : Keypair.generate().publicKey));
  await assert.rejects(f.run(), immutable ? /royalties are immutable/ : /lacks authority/);
  assert.equal(f.journal().plan, undefined);
  assert.equal(existsSync(join(f.root, '.operations/drop-program-keypairs')), false);
  assert.deepEqual(f.sent, []);
});

test('matching immutable royalties need no change, and an explicit payer authority can update them', async t => {
  const f = fixture(t, true);
  f.accounts.set(f.state.collection, f.core(undefined, null));
  await f.run();
  assert.deepEqual(f.sent, steps.slice(1));
  const g = fixture(t, true);
  g.accounts.set(g.state.collection, g.core(program.toBase58(), g.payer.publicKey));
  await g.run();
  assert.deepEqual(g.sent, ['royalties', ...steps.slice(1)]);
});

test('an existing collection awaiting the fresh config delegate retains one program identity without funding', async t => {
  const f = fixture(t, true);
  f.recipe.deploy.reuseProgramId = false;
  delete f.recipe.deploy.reuseProgramIdFromDropId;
  f.saveRecipe();
  await assert.rejects(f.run(), /required UpdateDelegate/);
  const { filePath, plan } = f.journal();
  assert(plan);
  const expected = boxMinterConfigPda(new PublicKey(plan.programId), createHash('sha256').update(dropId).digest());
  const prepared = readFileSync(filePath);
  assert.deepEqual(JSON.parse(prepared.toString()).journal.attempts, []);
  assert.equal(JSON.parse(prepared.toString()).journal.program, undefined);
  const keyPath = (id: string) => join(f.root, '.operations/drop-program-keypairs', `${id}.json`);
  const firstKey = readFileSync(keyPath(plan.programId));
  const otherId = 'another_fresh_drop';
  const other = { ...f.recipe, onchain: { ...f.recipe.onchain, dropId: otherId } };
  writeFileSync(join(f.root, 'scripts/newDrops', `${otherId}.ts`), `export const NEW_DROP = ${JSON.stringify(other)};`);
  await assert.rejects(runStandardDropDeployment([otherId], {
    root: f.root, initializer: f.payer.publicKey, createConnection: () => f.connection,
    promptPrivateKey: async () => bs58.encode(f.payer.secretKey),
  }), /required UpdateDelegate/);
  const secondPlan = openDropJournal(f.root, otherId).plan!;
  assert.notEqual(secondPlan.programId, plan.programId);
  assert(existsSync(keyPath(secondPlan.programId)));
  assert(readFileSync(keyPath(plan.programId)).equals(firstKey));
  await assert.rejects(f.run(), new RegExp(expected.toBase58()));
  assert.deepEqual(readFileSync(filePath), prepared);
  assert.deepEqual(f.sent, []);
  assert.equal(readFileSync(f.registry, 'utf8'), f.original);
});

function pooledFixture(t: TestContext) {
  const f = fixture(t, true);
  const payer = f.payer.publicKey;
  const deployment = {
    ...RECEIPT_POOL_DEPLOYMENTS['devnet:mons_shop_receipts'], authority: payer.toBase58(), collectionMint: f.state.collection,
  };
  const tree = { maxDepth: 14, maxBufferSize: 64, canopyDepth: deployment.receiptsTreeCanopyDepth };
  const merkle = deployment.receiptsMerkleTree;
  const bubblegum = bubblegumTreeConfigPda(new PublicKey(merkle)).toBase58();
  const [treeAccount, treeConfig] = treeAccounts({ authority: deployment.authority,
    receiptTree: { address: merkle, space: checkedReceiptTreeSpace(tree) } });
  f.accounts.set(merkle, treeAccount);
  f.accounts.set(bubblegum, treeConfig);
  f.accounts.set(deployment.collectionMint, account(collectionBytes(payer, [payer], {
    collectionMetadataUri: deployment.collectionMetadataUri,
    collectionMetadata: { name: deployment.collectionName, creators: [{ address: deployment.royaltiesRecipient }] },
  }), MPL_CORE_PROGRAM_ADDRESS));
  const plan = {
    dropId, cluster: 'devnet' as const, genesis: SOLANA_GENESIS_HASHES.devnet, authority: payer.toBase58(),
    programId: program.toBase58(), reuseProgram: true, recipeSha256: deploymentDigest('pooled'),
    existingCollection: deployment.collectionMint, pooledTree: merkle,
  };
  const run = async () => {
    const journal = f.journal().start(plan, f.connection, f.payer);
    const resources = await planDropResources(journal, plan.existingCollection, {
      deployment, checkCapacity: minted => assert(minted <= 22, 'Unregistered mints'),
    }, { royaltiesBps: 500, royaltiesCreators: [{ address: new PublicKey(deployment.royaltiesRecipient), percentage: 100 }] });
    const initialize = new TransactionInstruction({
      programId: program, keys: [{ pubkey: configPda, isSigner: false, isWritable: true }],
    });
    const collectionPlan = {
      journal, resources, configPda, payer,
      collectionMetadata: { name: deployment.collectionName, uri: deployment.collectionMetadataUri },
    };
    await preflightDropCollection(collectionPlan);
    const table = await deployDropResources({
      ...collectionPlan, connection: f.connection, programId: program, treasury: payer, initialize, tree,
      existingConfig: f.accounts.has(configPda.toBase58()), saveProof() {},
      validateConfig(data) {
        assert.equal(decodeBoxMinterConfigForDeployPreflight(data).coreCollection.toBase58(), plan.existingCollection);
      },
    });
    return { table, readPoolMinted: resources.readPoolMinted! };
  };
  return { ...f, run, merkle, bubblegum };
}

test('a pooled drop resumes the lookup table without creating or changing shared resources', async t => {
  const f = pooledFixture(t);
  f.state.interrupt = 'lookup-table';
  await assert.rejects(f.run(), /lost RPC reply/);
  assert.equal((await f.run()).table.toBase58(), f.state.lookup);
  assert.deepEqual(f.sent, ['initialize', 'lookup-table']);
});

test('a pooled drop requires all three shared accounts before funding', async t => {
  const f = pooledFixture(t);
  for (const key of [f.state.collection, f.merkle, f.bubblegum]) {
    const saved = f.accounts.get(key)!;
    f.accounts.delete(key);
    await assert.rejects(f.run(), /Missing receipt pool/);
    f.accounts.set(key, saved);
  }
  assert.deepEqual(f.sent, []);
});

test('a pooled drop stops on changed shared accounts after initialization', async t => {
  const f = pooledFixture(t);
  const send = f.connection.sendRawTransaction;
  f.connection.sendRawTransaction = async bytes => {
    const signature = await send(bytes);
    f.accounts.get(f.bubblegum)!.data[88] = 1;
    return signature;
  };
  await assert.rejects(f.run(), /Merkle tree configuration mismatch/);
  assert.deepEqual(f.sent, ['initialize']);
});

test('a pooled drop checks reservations at the lookup-table slot before funding it', async t => {
  const f = pooledFixture(t);
  f.connection.getSlot = async () => {
    f.accounts.get(f.bubblegum)!.data.writeBigUInt64LE(23n, 80);
    return ++f.state.slot;
  };
  await assert.rejects(f.run(), /Unregistered mints/);
  assert.deepEqual(f.sent, ['initialize']);
});

test('a pooled registration requires a coherent snapshot at or after lookup finalization', async t => {
  const f = pooledFixture(t);
  const { readPoolMinted } = await f.run();
  const read = f.connection.getMultipleAccountsInfoAndContext;
  f.connection.getMultipleAccountsInfoAndContext = async (keys, options) => {
    assert.deepEqual(keys.map(key => key.toBase58()), [f.state.collection, f.merkle, f.bubblegum]);
    assert.deepEqual(options, { commitment: 'finalized', minContextSlot: f.state.slot });
    const snapshot = await read(keys, options);
    snapshot.context.slot--;
    return snapshot;
  };
  await assert.rejects(readPoolMinted(), /Stale or incomplete/);
  f.connection.getMultipleAccountsInfoAndContext = read;
  f.accounts.get(f.bubblegum)!.data.writeBigUInt64LE(22n, 80);
  assert.equal(await readPoolMinted(), 22);
  f.accounts.get(f.state.collection)!.owner = SystemProgram.programId;
  await assert.rejects(readPoolMinted(), /collection has the wrong owner/);
});

test('a recipe edit during credential entry stops the first send', async t => {
  const f = fixture(t);
  f.state.editRecipe = true;
  await assert.rejects(f.run(), /recipe or discount list changed/);
  assert.deepEqual(f.sent, []);
  assert.equal(readFileSync(f.registry, 'utf8'), f.original);
});

test('an imported price change during credential entry stops the first send', async t => {
  const f = fixture(t);
  const pricePath = join(f.root, 'scripts/newDrops/price.mjs');
  writeFileSync(pricePath, 'export default 1;');
  writeFileSync(join(f.root, 'scripts/newDrops', `${dropId}.ts`),
    `import price from './price.mjs';
     export const NEW_DROP = ${JSON.stringify(f.recipe)};
     NEW_DROP.onchain.priceSol = NEW_DROP.onchain.discountPriceSol = price;`);
  await assert.rejects(runStandardDropDeployment([dropId], {
    root: f.root, initializer: f.payer.publicKey, createConnection: () => f.connection,
    promptPrivateKey: async () => {
      writeFileSync(pricePath, 'export default 2;');
      return bs58.encode(f.payer.secretKey);
    },
  }), /recipe or discount list changed/);
  assert.deepEqual(f.sent, []);
  assert.equal(f.journal().plan, undefined);
  assert.equal(readFileSync(f.registry, 'utf8'), f.original);
});

test('editing the recipe during module evaluation cannot pin a stale result', async t => {
  const f = fixture(t);
  const file = join(f.root, 'scripts/newDrops', `${dropId}.ts`);
  const next = { ...f.recipe, onchain: { ...f.recipe.onchain, priceSol: 2, discountPriceSol: 2 } };
  writeFileSync(file, `import { writeFileSync } from 'node:fs';
    export const NEW_DROP = ${JSON.stringify(f.recipe)};
    writeFileSync(${JSON.stringify(file)}, ${JSON.stringify('export const NEW_DROP = ' + JSON.stringify(next))});`);
  await assert.rejects(f.run(), /recipe or discount list changed/);
  assert.deepEqual(f.sent, []);
  assert.equal(f.journal().plan, undefined);
});

for (const resource of ['tree', 'lookup', 'collection'] as const) test(`recovery stops on a changed ${resource}`, async t => {
  const f = fixture(t);
  f.state.interrupt = 'lookup-table';
  await assert.rejects(f.run(), /lost RPC reply/);
  const signed = readFileSync(f.journal().filePath);
  f.accounts.get(f.state[resource])!.owner = SystemProgram.programId;
  await assert.rejects(f.run(), /owner/);
  assert.deepEqual(readFileSync(f.journal().filePath), signed);
  assert.deepEqual(f.sent, steps);
  assert.equal(readFileSync(f.registry, 'utf8'), f.original);
});

for (const legacy of [false, true]) test(`a lookup collision can recover after removal and proven expiry (legacy=${legacy})`, async t => {
  const f = fixture(t);
  const send = f.connection.sendRawTransaction;
  f.connection.sendRawTransaction = async bytes => {
    const [first] = Transaction.from(bytes).instructions;
    if (!first.programId.equals(AddressLookupTableProgram.programId)) return send(bytes);
    f.state.lookup = first.keys[0].pubkey.toBase58();
    f.accounts.set(f.state.lookup, lookupAccount(f.payer.publicKey, [program], f.state.slot));
    throw new Error('lost reply');
  };
  await assert.rejects(f.run(), /lost reply/);
  if (legacy) {
    const { filePath } = f.journal();
    const { journal } = JSON.parse(readFileSync(filePath, 'utf8'));
    Object.assign(journal.attempts.at(-1), { status: 'state-verified', finalizedSlot: f.state.slot });
    writeFileSync(filePath, JSON.stringify({ journal, sha256: deploymentDigest(journal) }));
  }
  const saved = readFileSync(f.journal().filePath);
  const collision = f.state.lookup;
  await assert.rejects(f.run(), /Lookup table authority or addresses/);
  assert.deepEqual(readFileSync(f.journal().filePath), saved);
  assert.deepEqual(f.sent, steps.slice(0, 3));
  f.accounts.delete(collision);
  f.connection.getEpochInfo = async () => ({ blockHeight: f.state.slot, absoluteSlot: f.state.slot, epoch: 1, slotIndex: 1, slotsInEpoch: 2_000 });
  f.connection.isBlockhashValid = async () => ({ context: { slot: f.state.slot }, value: f.state.slot <= 500 });
  await assert.rejects(f.run(), /Waiting for lookup-table/);
  assert.deepEqual(readFileSync(f.journal().filePath), saved);
  f.state.slot += 1_000;
  const history = f.connection.getSignatureStatuses;
  f.connection.getSignatureStatuses = async () => ({ context: { slot: f.state.slot },
    value: [{ slot: 104, confirmations: null, confirmationStatus: 'finalized', err: null }] });
  await assert.rejects(f.run(), /missing its expected state/);
  assert.deepEqual(readFileSync(f.journal().filePath), saved);
  f.connection.getSignatureStatuses = history;
  f.connection.sendRawTransaction = send;
  await f.run();
  assert.deepEqual(f.sent, steps);
  assert.notEqual(f.state.lookup, collision);
  assert(f.journal().registration?.complete);
  const attempts = JSON.parse(readFileSync(f.journal().filePath, 'utf8')).journal.attempts;
  assert.equal(attempts.at(-2).status, 'expired');
  assert.equal(attempts.at(-1).status, 'finalized');
});
