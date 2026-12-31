import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AddressLookupTableProgram, Keypair, PublicKey, SystemProgram, Transaction, type Connection, type SignatureStatus } from '@solana/web3.js';
import bs58 from 'bs58';
import { SOLANA_GENESIS_HASHES } from '../../../shared/solanaGenesis.ts';
import { deploymentDigest, openDropJournal, type DropJournal } from '../../../scripts/shared/dropDeploymentJournal.ts';
import { bubblegumTreeConfigPda } from '../../../scripts/shared/receiptTree.ts';

const key = (id: number) => new PublicKey(Buffer.alloc(32, id));
const signatureStatus = (err: string | null = null): SignatureStatus => ({
  slot: 120, confirmationStatus: 'finalized', confirmations: null, err,
});

function fixture(t: TestContext) {
  t.mock.method(console, 'log', () => {});
  const root = mkdtempSync(join(tmpdir(), 'drop-journal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payer = Keypair.generate();
  const collection = Keypair.generate();
  const plan = {
    dropId: 'journal_drop', cluster: 'devnet' as const, genesis: SOLANA_GENESIS_HASHES.devnet, authority: payer.publicKey.toBase58(),
    recipeSha256: deploymentDigest('recipe'), programId: key(1).toBase58(), reuseProgram: true, existingCollection: null, pooledTree: null,
  };
  const open = () => openDropJournal(root, plan.dropId);
  const { filePath } = open();
  const read = () => readFileSync(filePath, 'utf8');
  const attempts = () => JSON.parse(read()).journal.attempts as Array<NonNullable<ReturnType<DropJournal['verified']>>>;
  const chain = {
    slot: 120, height: 90, valid: true, status: null as SignatureStatus | null, accounts: 0,
    interrupt: true, sends: 0, historyReads: 0, minimums: [] as number[], signature: '', blockhash: '',
  };
  const rpc = {
    async getLatestBlockhash() { return { blockhash: key(10 + chain.sends).toBase58(), lastValidBlockHeight: 100 }; },
    async sendRawTransaction(bytes) {
      const tx = Transaction.from(bytes);
      assert(tx.verifySignatures());
      const signature = bs58.encode(tx.signature!);
      assert.equal(attempts().at(-1)?.signature, signature);
      assert.equal(attempts().at(-1)?.status, 'signed');
      chain.signature = signature;
      chain.blockhash = tx.recentBlockhash!;
      chain.sends++;
      if (chain.interrupt) throw new Error('lost reply');
      return signature;
    },
    async confirmTransaction(_strategy, commitment) {
      assert.equal(commitment, 'finalized');
      return { context: { slot: chain.slot }, value: { err: null } };
    },
    async getMultipleAccountsInfoAndContext(keys, config) {
      assert(config && typeof config === 'object' && config.commitment === 'finalized');
      chain.minimums.push(config.minContextSlot!);
      return { context: { slot: chain.slot }, value: keys.map((_, index) => index < chain.accounts
        ? { executable: false, owner: key(1), data: Buffer.from('state'), lamports: 1 } : null) };
    },
    async getSignatureStatuses(signatures, config) {
      assert.deepEqual(signatures, [chain.signature]);
      assert.equal(config?.searchTransactionHistory, true);
      chain.historyReads++;
      return { context: { slot: chain.slot }, value: [chain.status] };
    },
    async getEpochInfo() {
      return { blockHeight: chain.height, absoluteSlot: chain.slot, epoch: 1, slotIndex: 1, slotsInEpoch: 200 };
    },
    async isBlockhashValid(blockhash) {
      assert.equal(blockhash, chain.blockhash);
      return { context: { slot: chain.slot }, value: chain.valid };
    },
  } satisfies Partial<Connection>;
  const connection = rpc as Connection;
  const start = () => open().start(plan, connection, payer);
  const verify = async (journal: DropJournal, step: Parameters<DropJournal['candidate']>[0]) => {
    const attempt = journal.candidate(step);
    assert(attempt);
    assert.equal(journal.verified(step), undefined);
    assert.equal(attempts().at(-1)?.status, 'signed');
    const keys = attempt.resources.map(address => new PublicKey(address));
    chain.accounts = keys.length;
    await journal.verifyResources(keys, accounts => {
      for (const account of accounts) assert.equal(account?.data.toString(), 'state');
    });
  };
  const create = (journal: DropJournal) => journal.send('collection', [collection.publicKey], [
    SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: collection.publicKey, lamports: 1, space: 4, programId: key(1) }),
  ], collection);
  const instruction = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(2), lamports: 1 });
  return { payer, collection, plan, connection, open, filePath, read, attempts, chain, start, create, instruction, verify };
}

test('journal pins the signed public attempt before dispatch and a live attempt blocks new sends after restart', async t => {
  const { start, filePath, chain, create, read, attempts, payer, collection, instruction } = fixture(t);
  const original = start();
  assert(!existsSync(filePath));
  await assert.rejects(create(original), /lost reply/);
  assert.equal(statSync(filePath).mode & 0o077, 0);
  const source = read();
  const envelope = JSON.parse(source);
  assert.equal(envelope.sha256, deploymentDigest(envelope.journal));
  assert.deepEqual(attempts()[0].resources, [collection.publicKey.toBase58()]);
  assert.doesNotMatch(source, /"(?:secretKey|privateKey|transactionBase64)":/i);
  for (const { secretKey } of [payer, collection]) {
    for (const encoding of [bs58.encode(secretKey), Buffer.from(secretKey).toString('base64'), JSON.stringify([...secretKey])]) {
      assert(!source.replace(/\s/g, '').includes(encoding));
    }
  }
  const resumed = start();
  for (const [height, valid] of [[100, false], [101, true]] as const) {
    Object.assign(chain, { height, valid });
    await assert.rejects(resumed.recover(() => false), /Waiting for collection/);
  }
  chain.status = { ...signatureStatus(), confirmationStatus: 'confirmed' };
  chain.valid = false;
  await assert.rejects(resumed.recover(() => false), /Waiting for collection/);
  await assert.rejects(resumed.send('initialize', [key(2)], [instruction]), /overlap/);
  assert.equal(chain.sends, 1);
  assert.equal(read(), source);
});

for (const expected of ['finalized', 'state-verified'] as const) {
  test(`lost reply recovers a ${expected} collection and refuses a second funding transaction`, async t => {
    const { start, create, chain, collection, read, verify } = fixture(t);
    await assert.rejects(create(start()), /lost reply/);
    if (expected === 'finalized') {
      chain.status = signatureStatus();
      await assert.rejects(start().recover(() => false), /missing its expected state/);
    }
    chain.accounts = 1;
    const resumed = start();
    const signed = read();
    await resumed.recover(() => false);
    await assert.rejects(resumed.verifyResources([key(8)], () => {}), /omitted/);
    await assert.rejects(resumed.verifyResources([collection.publicKey], () => { throw new Error('wrong identity'); }), /wrong identity/);
    assert.equal(read(), signed);
    await verify(resumed, 'collection');
    const reloaded = start();
    assert.equal(reloaded.verified('collection')?.status, expected);
    assert.equal(reloaded.minimumSlot, chain.slot);
    await reloaded.readAccounts([collection.publicKey]);
    assert.equal(chain.minimums.at(-1), chain.slot);
    chain.slot--;
    await assert.rejects(reloaded.readAccounts([collection.publicKey]), /Stale/);
    await assert.rejects(create(reloaded), /repeat/);
    assert.equal(chain.sends, 1);
  });
}

for (const expected of ['failed', 'expired'] as const) {
  test(`${expected} attempts with absent resources permit a new transaction and retain both signatures`, async t => {
    const { start, create, chain, attempts, verify } = fixture(t);
    await assert.rejects(create(start()), /lost reply/);
    if (expected === 'failed') {
      chain.status = signatureStatus('AccountInUse');
      chain.accounts = 1;
      await assert.rejects(start().recover(() => false), /conflicting finalized accounts/);
      chain.accounts = 0;
    } else {
      chain.height = 101;
      chain.valid = false;
    }
    await start().recover(() => false);
    if (expected === 'expired') assert.equal(chain.historyReads, 2);
    chain.interrupt = false;
    const retry = start();
    await create(retry);
    await verify(retry, 'collection');
    const saved = attempts();
    assert.deepEqual(saved.map(entry => entry.status), [expected, 'finalized']);
    assert.notEqual(saved[0].signature, saved[1].signature);
    assert.equal(chain.sends, 2);
  });
}

test('partial tree creation and unmodified royalty accounts do not prove recovery', async t => {
  const tree = fixture(t);
  await assert.rejects(tree.start().send('receipt-tree', [key(2), key(3)], [tree.instruction]), /lost reply/);
  tree.chain.accounts = 1;
  await assert.rejects(tree.start().recover(() => false), /Partially initialized/);
  assert.equal(tree.attempts()[0].status, 'signed');
  const royalties = fixture(t);
  await assert.rejects(royalties.start().send('royalties', [key(2)], [royalties.instruction]), /lost reply/);
  royalties.chain.accounts = 1;
  await assert.rejects(royalties.start().recover(() => false), /Waiting for royalties/);
  const recovered = royalties.start();
  await recovered.recover(data => data.toString() === 'state');
  await royalties.verify(recovered, 'royalties');
  assert.equal(royalties.attempts()[0].status, 'state-verified');
});

test('a changed journal is never overwritten and torn, corrupt, or non-private evidence cannot resume', async t => {
  const { start, create, read, open, filePath, chain } = fixture(t);
  await assert.rejects(create(start()), /lost reply/);
  const resumed = start();
  const source = read();
  writeFileSync(filePath, source.slice(0, -8));
  chain.accounts = 1;
  await assert.rejects(resumed.recover(() => false), /journal changed/);
  assert.equal(read(), source.slice(0, -8));
  assert.throws(open);
  writeFileSync(filePath, source.replace('"signed"', '"failed"'));
  assert.throws(open, /checksum/);
  writeFileSync(filePath, source);
  chmodSync(filePath, 0o644);
  assert.throws(open, /private/);
  assert.equal(chain.sends, 1);
});

test('changed authority, recipe, network, program or resource selection cannot reuse a signed attempt', async t => {
  const { start, create, read, open, connection, payer, plan } = fixture(t);
  await assert.rejects(create(start()), /lost reply/);
  const source = read();
  for (const change of [
    { cluster: 'mainnet-beta' as const, genesis: SOLANA_GENESIS_HASHES['mainnet-beta'] }, { recipeSha256: deploymentDigest('other') },
    { programId: key(2).toBase58() }, { existingCollection: key(3).toBase58() }, { pooledTree: key(4).toBase58() },
  ]) assert.throws(() => open().start({ ...plan, ...change }, connection, payer), /plan, authority or network changed/);
  assert.throws(() => open().start(plan, connection, Keypair.generate()), /authority/);
  assert.equal(read(), source);
});

test('registration recovers after registry commit, checks the exact row and cannot reopen a completed deployment', async t => {
  const { start, chain, open, plan, create, collection, instruction, payer, read, verify } = fixture(t);
  chain.interrupt = false;
  const journal = start();
  const [lookupIx, lookup] = AddressLookupTableProgram.createLookupTable({
    payer: payer.publicKey, authority: payer.publicKey, recentSlot: chain.slot,
  });
  await create(journal);
  await verify(journal, 'collection');
  await journal.send('initialize', [key(3)], [instruction]);
  await verify(journal, 'initialize');
  await journal.send('receipt-tree', [key(4), bubblegumTreeConfigPda(key(4))], [instruction]);
  await verify(journal, 'receipt-tree');
  await journal.send('lookup-table', [lookup], [lookupIx], undefined, chain.slot);
  await verify(journal, 'lookup-table');
  const row = {
    dropId: plan.dropId, solanaCluster: plan.cluster, dropFamily: 'default' as const, collectionName: 'Test',
    metadataBase: 'https://example.com/test', metadataPathFormat: 'compact' as const, treasury: plan.authority,
    priceSol: 1, discountPriceSol: 1, discountMintsPerWallet: 1, discountMerkleRoot: '11'.repeat(32),
    maxSupply: 10, maxPerTx: 1, itemsPerBox: 1, namePrefix: 'box', figureNamePrefix: 'figure', symbol: 'test',
    boxMinterProgramId: plan.programId, boxMinterConfigPda: key(3).toBase58(), collectionMint: collection.publicKey.toBase58(),
    receiptsMerkleTree: key(4).toBase58(), deliveryLookupTable: lookup.toBase58(),
  };
  journal.prepareRegistration(row);
  assert.equal(open().registration?.complete, false);
  const prepared = read();
  const stale = open();
  const conflict = { ...row, deliveryLookupTable: key(5).toBase58() };
  assert.throws(() => start().prepareRegistration(conflict), /registration changed/);
  const ensureProof = t.mock.fn(() => {});
  assert.throws(() => open().complete(conflict, ensureProof), /conflicts/);
  assert.equal(ensureProof.mock.callCount(), 0);
  assert.throws(() => open().complete(row, () => { throw new Error('invalid proof'); }), /invalid proof/);
  assert.equal(read(), prepared);
  open().complete(row, ensureProof);
  assert.equal(open().registration?.complete, true);
  const saved = read();
  assert.throws(() => stale.complete(row, ensureProof), /journal changed/);
  open().complete(row, ensureProof);
  assert.equal(ensureProof.mock.callCount(), 1);
  assert.equal(read(), saved);
  assert.throws(start, /already completed/);
  assert.equal(chain.sends, 4);
});
