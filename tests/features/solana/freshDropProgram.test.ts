import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Keypair, PublicKey, type AccountInfo } from '@solana/web3.js';
import { ensureFreshDropProgram, prepareFreshProgramKeypair, type FreshDropProgramRecord } from '../../../scripts/shared/freshDropProgram.ts';
import { BPF_LOADER_UPGRADEABLE, sha256 } from '../../../scripts/shared/upgradeProgramSnapshot.ts';

const loader = new PublicKey(BPF_LOADER_UPGRADEABLE);
const binary = Buffer.from('tested ELF');
const pin = { sha256: sha256(binary), bytes: binary.length };
type Snapshot = (AccountInfo<Buffer> | null)[];
type Options = Parameters<typeof ensureFreshDropProgram>[0];

function temporaryDirectory(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'fresh-drop-program-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixture(t: TestContext) {
  const directory = temporaryDirectory(t);
  const program = Keypair.generate();
  const programId = program.publicKey;
  const programKeypairPath = prepareFreshProgramKeypair(directory, programId, program);
  const path = join(directory, 'box_minter.so');
  writeFileSync(path, binary, { mode: 0o400 });
  const payer = Keypair.generate().publicKey;
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
  const live = () => {
    const account = { owner: loader, executable: true, lamports: 1, data: Buffer.alloc(36) };
    account.data.writeUInt32LE(2);
    account.data.set(programData.toBytes(), 4);
    const data = { owner: loader, executable: false, lamports: 1, data: Buffer.alloc(45 + binary.length + 16) };
    data.data.writeUInt32LE(3);
    data.data.writeBigUInt64LE(87n, 4);
    data.data[12] = 1;
    data.data.set(payer.toBytes(), 13);
    data.data.set(binary, 45);
    return [account, data];
  };
  const chain = { slot: 100, value: [null, null] as Snapshot };
  const events: string[] = [];
  const records: FreshDropProgramRecord[] = [];
  const options: Options = {
    programId, payer, minimumSlot: 0, artifact: { path, ...pin, verify() {} },
    prepareProgramKeypair: () => prepareFreshProgramKeypair(directory, programId),
    connection: {
      async getMultipleAccountsInfoAndContext(keys, config) {
        assert.deepEqual(keys, [programId, programData]);
        assert(config && typeof config === 'object');
        events.push(`${config.commitment}:${config.minContextSlot}`);
        return { context: { slot: chain.slot }, value: chain.value };
      },
    },
    record(value) { events.push('record'); records.push(value); },
    deploy(filePath) {
      assert.equal(filePath, programKeypairPath);
      events.push('deploy');
      chain.slot++;
      chain.value = live();
    },
  };
  return { options, chain, events, records, live, programKeypairPath };
}

test('fresh program pins its ELF before dispatch and reuses the matching finalized padded image on resume', async t => {
  const { options, records, events, programKeypairPath } = fixture(t);
  assert.equal(await ensureFreshDropProgram(options), 101);
  assert.deepEqual(events, ['finalized:0', 'processed:100', 'record', 'deploy', 'finalized:100', 'record']);
  assert.deepEqual(records, [pin, { ...pin, finalizedSlot: 101 }]);
  rmSync(programKeypairPath);
  events.length = 0;
  assert.equal(await ensureFreshDropProgram({ ...options, recorded: records[1] }), 101);
  assert.deepEqual(events, ['finalized:101', 'record']);
});

test('a resumed program must be observed at or after the latest verified resource slot', async t => {
  const { options, chain, events, records, live } = fixture(t);
  const resume = { ...options, minimumSlot: 150, recorded: { ...pin, finalizedSlot: 100 } };
  chain.value = live();
  chain.slot = 120;
  await assert.rejects(ensureFreshDropProgram(resume), /Stale/);
  assert.deepEqual(events, ['finalized:150']);
  assert.deepEqual(records, []);
  chain.slot = 150;
  assert.equal(await ensureFreshDropProgram(resume), 150);
  assert.deepEqual(records, [{ ...pin, finalizedSlot: 150 }]);
});

test('fresh uploads enforce the resource slot on the initial, processed and post-upload reads', async t => {
  const { options, chain, events, records } = fixture(t);
  const fresh = { ...options, minimumSlot: 150 };
  await assert.rejects(ensureFreshDropProgram(fresh), /Stale/);
  chain.slot = 155;
  await assert.rejects(ensureFreshDropProgram({ ...fresh, connection: {
    async getMultipleAccountsInfoAndContext(keys, config) {
      const result = await options.connection.getMultipleAccountsInfoAndContext(keys, config);
      chain.slot = 149;
      return result;
    },
  } }), /Stale/);
  assert.deepEqual(events, ['finalized:150', 'finalized:150', 'processed:155']);
  events.length = 0;
  chain.slot = 155;
  await assert.rejects(ensureFreshDropProgram({ ...fresh, deploy(path) { options.deploy(path); chain.slot = 149; } }), /Stale/);
  assert.deepEqual(events, ['finalized:150', 'processed:155', 'record', 'deploy', 'finalized:155']);
  assert.deepEqual(records, [pin]);
});

test('pending fresh programs keep separate private keypairs and reject conflicting or exposed files', t => {
  const root = temporaryDirectory(t);
  const first = Keypair.generate();
  const second = Keypair.generate();
  const firstPath = prepareFreshProgramKeypair(root, first.publicKey, first);
  const original = readFileSync(firstPath);
  const secondPath = prepareFreshProgramKeypair(root, second.publicKey, second);
  assert.notEqual(firstPath, secondPath);
  assert.equal(prepareFreshProgramKeypair(root, first.publicKey), firstPath);
  assert.deepEqual(readFileSync(firstPath), original);
  assert.equal(statSync(firstPath).mode & 0o777, 0o600);
  chmodSync(firstPath, 0o644);
  assert.throws(() => prepareFreshProgramKeypair(root, first.publicKey), /private program keypair/);
  chmodSync(firstPath, 0o600);
  writeFileSync(firstPath, readFileSync(secondPath));
  assert.throws(() => prepareFreshProgramKeypair(root, first.publicKey, first), /private program keypair/);
  assert.deepEqual(readFileSync(firstPath), readFileSync(secondPath));
  rmSync(firstPath);
  symlinkSync(secondPath, firstPath);
  assert.throws(() => prepareFreshProgramKeypair(root, first.publicKey), /symlink/);
});

test('legacy deployment keypairs and rotated backups recover by public ID without moving originals', t => {
  const root = temporaryDirectory(t);
  const directory = join(root, 'onchain/target/deploy');
  mkdirSync(directory, { recursive: true });
  const entries = ['', '.2026-12-01T04-00-00-000Z.bak', '.bak.1735000000000'].map(suffix => {
    const program = Keypair.generate();
    const file = join(directory, `box_minter-keypair${suffix}.json`);
    const source = JSON.stringify([...program.secretKey]);
    writeFileSync(file, source, { mode: 0o600 });
    return { program, file, source };
  });
  const current = Keypair.generate();
  prepareFreshProgramKeypair(root, current.publicKey, current);
  for (const { program, file, source } of entries) {
    const path = prepareFreshProgramKeypair(root, program.publicKey);
    assert.notEqual(path, file);
    assert.equal(readFileSync(file, 'utf8'), source);
    assert.equal(readFileSync(path, 'utf8'), source);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  rmSync(directory, { recursive: true });
  for (const { program } of entries) prepareFreshProgramKeypair(root, program.publicKey);
});

test('legacy recovery ignores unrelated, insecure and symlinked files', t => {
  const root = temporaryDirectory(t);
  const directory = join(root, 'onchain/target/deploy');
  mkdirSync(directory, { recursive: true });
  const program = Keypair.generate();
  const source = JSON.stringify([...program.secretKey]);
  const unrelated = join(directory, 'other-keypair.json');
  writeFileSync(unrelated, source, { mode: 0o600 });
  symlinkSync(unrelated, join(directory, 'box_minter-keypair.json'));
  const exposed = join(directory, 'box_minter-keypair.bak.1735000000000.json');
  writeFileSync(exposed, source);
  chmodSync(exposed, 0o644);
  assert.throws(() => prepareFreshProgramKeypair(root, program.publicKey), /Restore the private program keypair/);
});

test('a CLI interruption that landed recovers by finalized account identity without another send', async t => {
  const { options, records, events } = fixture(t);
  await assert.rejects(ensureFreshDropProgram({ ...options, deploy(path) { options.deploy(path); throw new Error('interrupted'); } }),
    /unconfirmed.*buffer/);
  assert.deepEqual(records, [pin]);
  assert.equal(await ensureFreshDropProgram({ ...options, recorded: records[0] }), 101);
  assert.equal(events.filter(event => event === 'deploy').length, 1);
});

test('an absent program after CLI dispatch requires explicit retry and a finalized program can never be redeployed', async t => {
  const { options, records, events, chain } = fixture(t);
  await assert.rejects(ensureFreshDropProgram({ ...options, deploy() {} }), /without a finalized program/);
  await assert.rejects(ensureFreshDropProgram({ ...options, recorded: records[0] }), /unconfirmed.*buffer/);
  assert(!events.includes('deploy'));
  assert.equal(await ensureFreshDropProgram({ ...options, recorded: records[0], allowRetry: true }), 101);
  chain.value = [null, null];
  await assert.rejects(ensureFreshDropProgram({ ...options, recorded: records.at(-1), allowRetry: true }), /disappeared/);
  assert.equal(events.filter(event => event === 'deploy').length, 1);
});

test('stale reads, pending deployments, RPC failures and inconsistent loader accounts never trigger a CLI upload', async t => {
  const { options, chain, events, live } = fixture(t);
  await assert.rejects(ensureFreshDropProgram({ ...options, recorded: { ...pin, finalizedSlot: 110 } }), /Stale/);
  await assert.rejects(ensureFreshDropProgram({ ...options, connection: {
    async getMultipleAccountsInfoAndContext() { throw new Error('unavailable'); },
  } }), /unavailable/);
  await assert.rejects(ensureFreshDropProgram({ ...options, connection: {
    async getMultipleAccountsInfoAndContext(keys, config) {
      const state = await options.connection.getMultipleAccountsInfoAndContext(keys, config);
      chain.value = live();
      return state;
    },
  } }), /awaiting finality/);
  const [program, data] = live();
  const corrupt = (index: number) => {
    const bytes = Buffer.from(data.data);
    bytes[index] ^= 1;
    return { ...data, data: bytes };
  };
  for (const snapshot of [
    [null], [null, data], [program, null], [{ ...program, executable: false }, data],
    [{ ...program, data: Buffer.alloc(36) }, data], [program, { ...data, owner: options.payer }],
    [program, corrupt(12)], [program, corrupt(13)], [program, corrupt(45)], [program, corrupt(45 + binary.length)],
  ]) {
    chain.value = snapshot;
    await assert.rejects(ensureFreshDropProgram({ ...options, recorded: pin, allowRetry: true }),
      /incomplete|program account|ProgramData|upgrade authority|tested ELF/);
  }
  assert(!events.includes('deploy'));
  assert(!events.includes('record'));
});

test('changed artifacts, journal write failures and program keypair replacement fail before CLI dispatch', async t => {
  const { options, events, programKeypairPath } = fixture(t);
  await assert.rejects(ensureFreshDropProgram({ ...options, recorded: { ...pin, bytes: 1 } }), /journaled ELF/);
  await assert.rejects(ensureFreshDropProgram({ ...options, artifact: { ...options.artifact, sha256: 'changed' } }), /artifact changed/);
  await assert.rejects(ensureFreshDropProgram({ ...options, record() { throw new Error('disk full'); } }), /disk full/);
  await assert.rejects(ensureFreshDropProgram({ ...options, record() {
    writeFileSync(programKeypairPath, JSON.stringify([...Keypair.generate().secretKey]));
  } }), /private program keypair/);
  assert(!events.includes('deploy'));
});
