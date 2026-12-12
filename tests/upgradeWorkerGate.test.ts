import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey, SystemProgram, type AccountInfo, type Connection } from '@solana/web3.js';
import { captureWorkerUpgradeGateState } from '../scripts/shared/upgradeWorkerGate.ts';
import { assertUpgradeGateUnchanged } from '../scripts/shared/upgradeGate.ts';
import { captureStableProgramSnapshot } from '../scripts/shared/upgradeProgramSnapshot.ts';
import { type PendingRetiredDropImportAudit, type SharedProgramConfigAudit, type SharedProgramConfigAuditResult, type inspectSharedProgramConfigs } from '../scripts/shared/upgradeConfigAudit.ts';

const PROGRAM = new PublicKey('7FGMn1z6TMi6ndyVooP9n1y3zuWhcrxfcJgcSQs6VNNU');
const AUTHORITY = new PublicKey('kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx');
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const PROGRAM_DATA = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER)[0];
const GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
type Account = AccountInfo<Buffer>;
const owned = (data: Buffer, executable: boolean): Account => ({ owner: LOADER, data, executable, lamports: 1_000_000, rentEpoch: 0 });
function fixture() {
  const program = Buffer.alloc(36); program.writeUInt32LE(2); PROGRAM_DATA.toBuffer().copy(program, 4);
  const data = Buffer.alloc(45 + 96); data.writeUInt32LE(3); data.writeBigUInt64LE(700n, 4); data[12] = 1; AUTHORITY.toBuffer().copy(data, 13); data.fill(9, 45);
  const image = Buffer.from(data.subarray(45));
  const config: SharedProgramConfigAudit = { dropId: 'fixture', source: 'active-registry', configPda: PublicKey.unique().toBase58(), size: 376, schema: 'legacy', dropSeed: 'ab'.repeat(32), bump: 254, collectionMint: PublicKey.unique().toBase58(), paymentRoute: { deliveryPaymentReceiver: AUTHORITY.toBase58(), mintProceeds: [{ address: AUTHORITY.toBase58(), percentage: 100 }] } };
  const pending: PendingRetiredDropImportAudit = { dropId: 'pending', configPda: PublicKey.unique().toBase58(), sourceConfig: PublicKey.unique().toBase58(), sourceSha256: 'cd'.repeat(32), retiredProgramData: PublicKey.unique().toBase58(), collectionMint: PublicKey.unique().toBase58() };
  const events: Array<{ kind: string; minimum?: number }> = [];
  let snapshots = 0, audits = 0;
  const state = { genesis: GENESIS, genesisCalls: 0, slot: 900,
    mutate: (_index: number, _accounts: Array<Account | null>) => {},
    snapshotSlot: (_index: number, slot: number) => slot,
    audit: (_index: number, slot: number): SharedProgramConfigAuditResult => ({ slot, configs: [config], pendingImports: [pending] }),
  };
  const connection = {
    getGenesisHash: async () => { state.genesisCalls++; return state.genesis; },
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], options: { commitment: string; minContextSlot: number }) => {
      assert.deepEqual(keys.map(String), [PROGRAM.toBase58(), PROGRAM_DATA.toBase58()]); assert.equal(options.commitment, 'finalized');
      events.push({ kind: 'snapshot', minimum: options.minContextSlot });
      const accounts: Array<Account | null> = [owned(Buffer.from(program), true), owned(Buffer.from(data), false)];
      state.mutate(snapshots, accounts);
      return { context: { slot: state.snapshotSlot(snapshots++, state.slot++) }, value: accounts };
    },
  } as unknown as Connection;
  const inspect = async (args: Parameters<typeof inspectSharedProgramConfigs>[0]) => {
    assert.equal(args.connection, connection); assert.equal(args.cluster, 'mainnet-beta'); assert(args.programId.equals(PROGRAM)); assert.equal(args.registryPath, '/fixture/registry.ts'); assert.equal(args.allowRetiredDropImports, true);
    events.push({ kind: 'audit', minimum: args.minContextSlot });
    return state.audit(audits++, state.slot++);
  };
  const options = { connection, cluster: 'mainnet-beta' as const, programId: PROGRAM, registryPath: '/fixture/registry.ts', allowRetiredDropImports: true, minContextSlot: 850, stage: 'Worker readiness' };
  return { options, state, events, image, config, pending, inspect, run: () => captureWorkerUpgradeGateState(options, { inspectConfigs: inspect }) };
}

test('Worker RPC gate matches the canonical CLI snapshot with three atomic reads and two audits', async () => {
  const f = fixture(), result = await f.run();
  assert.equal(f.state.genesisCalls, 1); assert.equal(result.minContextSlot, 904);
  assert.deepEqual(f.events, [{ kind: 'snapshot', minimum: 850 }, { kind: 'audit', minimum: 900 }, { kind: 'snapshot', minimum: 901 }, { kind: 'audit', minimum: 902 }, { kind: 'snapshot', minimum: 903 }]);
  const cli = captureStableProgramSnapshot({ expectedProgramId: PROGRAM.toBase58(), stage: 'CLI baseline', dumpImage: () => Buffer.from(f.image), readShow: () => ({ programId: PROGRAM.toBase58(), owner: LOADER.toBase58(), programdataAddress: PROGRAM_DATA.toBase58(), authority: AUTHORITY.toBase58(), lastDeploySlot: 700, dataLen: f.image.length, lamports: 1_000_000 }) });
  assert.deepEqual(result.program, cli);
  assert.doesNotThrow(() => assertUpgradeGateUnchanged({ program: cli, configs: [f.config], pendingImports: [f.pending], minContextSlot: 850 }, result, 'before Worker signing'));
});

test('Worker RPC gate rejects the wrong network, target, or invalid slot before account reads', async () => {
  const f = fixture(); f.state.genesis = 'wrong-network';
  await assert.rejects(f.run(), /genesis hash mismatch/); assert.equal(f.events.length, 0);
  await assert.rejects(captureWorkerUpgradeGateState({ ...f.options, cluster: 'devnet' }, { inspectConfigs: f.inspect }), /only support mainnet/);
  await assert.rejects(captureWorkerUpgradeGateState({ ...f.options, programId: PublicKey.unique() }, { inspectConfigs: f.inspect }), /another program/);
  for (const minContextSlot of [-1, 1.5, Number.NaN]) await assert.rejects(captureWorkerUpgradeGateState({ ...f.options, minContextSlot }, { inspectConfigs: f.inspect }), /minimum context slot/);
  assert.equal(f.events.length, 0);
});

test('Worker RPC gate refuses stale program or config results at every boundary', async () => {
  for (const stage of [0, 1, 2]) {
    const f = fixture(); f.state.snapshotSlot = (index, slot) => index === stage ? 849 : slot;
    await assert.rejects(f.run(), /stale or invalid context/);
    assert.equal(f.events.filter(event => event.kind === 'snapshot').length, stage + 1);
  }
  for (const stage of [0, 1]) {
    const f = fixture(); f.state.audit = (index, slot) => ({ slot: index === stage ? 849 : slot, configs: [f.config], pendingImports: [f.pending] });
    await assert.rejects(f.run(), /stale or invalid context/);
  }
});

test('Worker RPC snapshots reject malformed loader accounts and authority headers', async () => {
  const changes: Array<[string, (accounts: Array<Account | null>) => void]> = [
    ['missing program', accounts => { accounts[0] = null; }],
    ['program owner', accounts => { accounts[0]!.owner = SystemProgram.programId; }],
    ['program executable', accounts => { accounts[0]!.executable = false; }],
    ['program size', accounts => { accounts[0]!.data = accounts[0]!.data.subarray(0, 35); }],
    ['program discriminator', accounts => { accounts[0]!.data.writeUInt32LE(1); }],
    ['programdata pointer', accounts => { PublicKey.unique().toBuffer().copy(accounts[0]!.data, 4); }],
    ['missing programdata', accounts => { accounts[1] = null; }],
    ['programdata owner', accounts => { accounts[1]!.owner = SystemProgram.programId; }],
    ['programdata executable', accounts => { accounts[1]!.executable = true; }],
    ['truncated header', accounts => { accounts[1]!.data = accounts[1]!.data.subarray(0, 44); }],
    ['empty payload', accounts => { accounts[1]!.data = accounts[1]!.data.subarray(0, 45); }],
    ['programdata discriminator', accounts => { accounts[1]!.data.writeUInt32LE(2); }],
    ['missing authority', accounts => { accounts[1]!.data[12] = 0; }],
    ['invalid authority option', accounts => { accounts[1]!.data[12] = 2; }],
    ['default authority', accounts => { accounts[1]!.data.fill(0, 13, 45); }],
    ['future deployment', accounts => { accounts[1]!.data.writeBigUInt64LE(901n, 4); }],
    ['unsafe deployment', accounts => { accounts[1]!.data.writeBigUInt64LE(9007199254740992n, 4); }],
    ['negative balance', accounts => { accounts[1]!.lamports = -1; }],
  ];
  for (const [label, change] of changes) {
    const f = fixture(); f.state.mutate = (_index, accounts) => change(accounts);
    await assert.rejects(f.run(), /Invalid|invalid|pointer|authority|deployment slot/, label);
    assert.equal(f.events.filter(event => event.kind === 'audit').length, 0, label);
  }
});

test('Worker RPC gate detects image and authority changes across either config audit', async () => {
  for (const changeAt of [1, 2]) {
    for (const field of ['image', 'authority', 'slot'] as const) {
      const f = fixture();
      f.state.mutate = (index, accounts) => {
        if (index < changeAt) return;
        if (field === 'image') accounts[1]!.data[45] ^= 1;
        else if (field === 'authority') accounts[1]!.data[13] ^= 1;
        else accounts[1]!.data.writeBigUInt64LE(701n, 4);
      };
      await assert.rejects(f.run(), /Deployed program changed/, `${field} at snapshot ${changeAt}`);
    }
  }
});

test('Worker RPC gate retains config-lineage and pending-import coherence checks', async () => {
  const changedConfig = fixture();
  changedConfig.state.audit = (index, slot) => ({ slot, configs: [{ ...changedConfig.config, collectionMint: index ? PublicKey.unique().toBase58() : changedConfig.config.collectionMint }], pendingImports: [changedConfig.pending] });
  await assert.rejects(changedConfig.run(), /Shared program config audit changed/);
  const changedImport = fixture();
  changedImport.state.audit = (index, slot) => ({ slot, configs: [changedImport.config], pendingImports: index ? [] : [changedImport.pending] });
  await assert.rejects(changedImport.run(), /Pending retired-drop imports changed/);
});
