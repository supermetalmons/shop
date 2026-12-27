import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import retirement from '../../../releases/solana-legacy-retirement-2026-12-11/retirement.json' with { type: 'json' };
import {
  ADMIN,
  MAINNET_PROGRAM_ATTESTATIONS,
  MAINNET_URI_DROPS,
  SOLANA_LEGACY_RETIREMENT_SIGNATURE,
  UPGRADEABLE_LOADER,
  assertConfigState,
  assertNoMutableLegacy,
  assertProgramState,
  assertRetiredProgramState,
  assertRetirementTransaction,
  assertUpgradeTransaction,
  createMainnetUriVerificationRpc,
  paginateDasAssets,
  scanInventory,
  sha256,
  retiredLineageSpec,
} from '../../../scripts/shared/mainnetUriMigrationVerification.ts';
import { SOLANA_LEGACY_RETIREMENT_SLOT, SOLANA_RETIRED_PROGRAMS } from '../../../shared/solanaProgramLineage.ts';

const spec = MAINNET_URI_DROPS[0];
const cardSpec = MAINNET_URI_DROPS.find((drop) => drop.dropId === 'card_nft_2');

if (!cardSpec) throw new Error('Missing Card NFT 2 mainnet URI drop spec');

function bytesString(value: string): Buffer {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function configData(): Buffer {
  const fields = [
    Buffer.from([62, 29, 116, 188, 219, 247, 48, 227]),
    new PublicKey(ADMIN).toBuffer(),
    new PublicKey(ADMIN).toBuffer(),
    new PublicKey(spec.collection).toBuffer(),
    Buffer.alloc(8 + 8 + 32),
    Buffer.from([77, 1, 0, 0, 15]),
    Buffer.from([77, 1, 0, 0]),
    bytesString('box'),
    bytesString('LSB'),
    bytesString(spec.canonicalBase),
  ];
  const prefix = Buffer.concat(fields);
  return Buffer.concat([prefix, Buffer.alloc(spec.configBytes - prefix.length)]);
}

function programAccountData(programData: string): Buffer {
  const data = Buffer.alloc(36);
  data.writeUInt32LE(2, 0);
  new PublicKey(programData).toBuffer().copy(data, 4);
  return data;
}

function upgradeTransaction(target = spec) {
  const attestation = target.programAttestation;
  return {
    slot: attestation.deploymentSlot,
    meta: { err: null },
    transaction: {
      signatures: [attestation.upgradeSignature],
      message: {
        accountKeys: [
          { pubkey: attestation.address },
          { pubkey: attestation.programData },
          { pubkey: UPGRADEABLE_LOADER },
        ],
        instructions: [{
          program: 'bpf-upgradeable-loader',
          programId: UPGRADEABLE_LOADER,
          parsed: {
            type: 'upgrade',
            info: {
              authority: attestation.authority,
              programAccount: attestation.address,
              programDataAccount: attestation.programData,
            },
          },
        }],
      },
    },
  };
}

function asset(id: string, uri: string, options: { receipt?: boolean; burnt?: boolean } = {}) {
  return {
    id,
    interface: options.receipt ? 'MplBubblegumV2' : 'MplCoreAsset',
    burnt: options.burnt || false,
    mutable: !options.burnt,
    content: { json_uri: uri },
    grouping: [{ group_key: 'collection', group_value: spec.collection }],
    authorities: [{ address: spec.coreAuthority, scopes: ['full'] }],
    compression: options.receipt ? { tree: spec.receiptsTree } : undefined,
  };
}

test('URI verification keeps generic Solana overrides separate from Helius DAS', async t => {
  const standard = 'https://rpc.example/standard-token';
  const helius = 'https://mainnet.helius-rpc.com/?api-key=fixture-key';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (endpoint: string, init: RequestInit) => {
    calls.push(endpoint);
    const { id, method } = JSON.parse(String(init.body));
    return Response.json({ jsonrpc: '2.0', id, result: method });
  });
  for (const key of ['SOLANA_RPC_URL', 'SOLANA_MAINNET_RPC_URL', 'TWO_CONFIG_MAINNET_RPC_URL']) {
    const { rpc, sanitizedRpc } = createMainnetUriVerificationRpc({
      env: { [key]: standard, HELIUS_API_KEY: 'fixture-key', MAINNET_RPC_URL: ' ' },
    });
    assert.equal(sanitizedRpc, 'https://rpc.example');
    assert.equal(await rpc('getGenesisHash'), 'getGenesisHash');
    assert.equal(await rpc('searchAssets', { page: 1 }), 'searchAssets');
    assert.equal(await rpc('getMultipleAccounts'), 'getMultipleAccounts');
    assert.deepEqual(calls.splice(0), [standard, helius, standard]);
  }
});

test('URI verification requires a DAS provider and honors checkout-local Helius configuration', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'uri-verifier-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { SOLANA_RPC_URL: 'https://rpc.example/' };
  assert.throws(() => createMainnetUriVerificationRpc({ root, env }), /HELIUS_API_KEY/);
  assert.doesNotThrow(() => createMainnetUriVerificationRpc({ root, env: { MAINNET_RPC_URL: 'https://das.example/' } }));
  writeFileSync(path.join(root, '.env.local'), 'HELIUS_API_KEY=fixture-key\n');
  t.mock.method(globalThis, 'fetch', async (endpoint: string) => Response.json({ result: endpoint }));
  const { rpc } = createMainnetUriVerificationRpc({ root, env });
  assert.equal(await rpc('searchAssets'), 'https://mainnet.helius-rpc.com/?api-key=fixture-key');
});

test('an explicit DAS-capable MAINNET_RPC_URL takes priority and keeps provider secrets out of errors and reports', async t => {
  const custom = 'https://custom.example/private-path?api-key=custom-key';
  const { rpc, sanitizedRpc } = createMainnetUriVerificationRpc({
    env: { MAINNET_RPC_URL: custom, SOLANA_RPC_URL: 'https://rpc.example/', HELIUS_API_KEY: 'fixture-key' },
  });
  assert.equal(sanitizedRpc, 'https://custom.example');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (endpoint: string) => {
    calls.push(endpoint);
    if (calls.length === 1) throw new Error(`Failed to reach ${endpoint}`);
    return Response.json({ error: { code: -32601, message: `Unknown method at ${endpoint}` } });
  });
  await assert.rejects(rpc('getGenesisHash'), { message: 'getGenesisHash: RPC request failed' });
  await assert.rejects(rpc('searchAssets'), { message: 'searchAssets: RPC error -32601' });
  assert.deepEqual(calls, [custom, custom]);
});

test('DAS pagination ignores capped totals and deduplicates identical assets', async () => {
  const first = asset('one', `${spec.canonicalBase}/json/boxes/1.json`);
  const second = asset('two', `${spec.canonicalBase}/json/figures/2.json`);
  const pages = [
    { total: 1, items: [first, second] },
    { total: 1, items: [second] },
  ];
  const result = await paginateDasAssets(async (page) => pages[page - 1], 2);
  assert.equal(result.pages, 2);
  assert.deepEqual(result.assets.map((item) => item.id), ['one', 'two']);
});

test('DAS pagination rejects malformed and conflicting duplicate pages', async () => {
  await assert.rejects(() => paginateDasAssets(async () => ({}), 2), /Malformed DAS page/);
  const first = asset('one', `${spec.canonicalBase}/json/boxes/1.json`);
  const changed = asset('one', `${spec.canonicalBase}/json/boxes/2.json`);
  await assert.rejects(
    () => paginateDasAssets(async (page) => page === 1
      ? { items: [first] }
      : { items: [changed] }, 1),
    /Conflicting duplicate DAS asset/,
  );
});

test('inventory accepts canonical live assets and legacy burned history', () => {
  const data = configData();
  const dynamicSpec = { ...spec, configSha256: sha256(data) };
  const config = assertConfigState(dynamicSpec, dynamicSpec.program, data);
  const summary = scanInventory(dynamicSpec, config, [
    asset('core-live', `${spec.canonicalBase}/json/boxes/1.json`),
    asset('receipt-live', `${spec.canonicalBase}/json/receipts/figures/2.json`, { receipt: true }),
    asset('core-burned', `${spec.legacyBase}/json/boxes/3.json`, { burnt: true }),
    asset('receipt-burned', `${spec.legacyBase}/json/receipts/boxes/4.json`, { receipt: true, burnt: true }),
  ]);
  assert.equal(summary.liveCore, 1);
  assert.equal(summary.liveReceipts, 1);
  assert.equal(summary.legacyBurnedCore, 1);
  assert.equal(summary.legacyBurnedReceipts, 1);
  assertNoMutableLegacy(summary, spec.dropId);
});

test('inventory reports mutable legacy assets and rejects unrelated paths', () => {
  const data = configData();
  const dynamicSpec = { ...spec, configSha256: sha256(data) };
  const config = assertConfigState(dynamicSpec, dynamicSpec.program, data);
  const summary = scanInventory(dynamicSpec, config, [
    asset('legacy-live', `${spec.legacyBase}/json/boxes/1.json`),
  ]);
  assert.deepEqual(summary.mutableLegacy, ['legacy-live']);
  assert.throws(() => assertNoMutableLegacy(summary, spec.dropId), /mutable legacy URI/);
  assert.throws(
    () => scanInventory(dynamicSpec, config, [asset('bad', `${spec.canonicalBase}/collection.json`)]),
    /Unexpected Core URI/,
  );
});

test('program and config assertions reject mismatched release state', () => {
  const payload = Buffer.from('elf');
  const programData = Buffer.alloc(45 + payload.length);
  programData.writeUInt32LE(3, 0);
  programData.writeBigUInt64LE(BigInt(spec.programAttestation.deploymentSlot), 4);
  programData[12] = 1;
  new PublicKey(ADMIN).toBuffer().copy(programData, 13);
  payload.copy(programData, 45);
  const dynamicSpec = {
    ...spec,
    programAttestation: { ...spec.programAttestation, elfSha256: sha256(payload) },
  };
  assert.equal(
    assertProgramState(
      dynamicSpec,
      UPGRADEABLE_LOADER,
      true,
      programAccountData(dynamicSpec.programAttestation.programData),
      UPGRADEABLE_LOADER,
      programData,
    ).authority,
    ADMIN,
  );
  assert.throws(
    () => assertProgramState({
      ...dynamicSpec,
      programAttestation: {
        ...dynamicSpec.programAttestation,
        deploymentSlot: spec.programAttestation.deploymentSlot + 1,
      },
    }, UPGRADEABLE_LOADER, true, programAccountData(dynamicSpec.programAttestation.programData), UPGRADEABLE_LOADER, programData),
    /deployed program mismatch/,
  );
  assert.throws(
    () => assertProgramState(
      dynamicSpec,
      UPGRADEABLE_LOADER,
      true,
      programAccountData(ADMIN),
      UPGRADEABLE_LOADER,
      programData,
    ),
    /ProgramData pointer mismatch/,
  );
  const data = configData();
  assert.throws(() => assertConfigState(spec, spec.program, data), /config hash mismatch/);
});

test('Card NFT 2 keeps historical migration evidence separate from its live program attestation', () => {
  assert.equal(cardSpec.deploymentSlot, 437_244_047);
  assert.equal(cardSpec.elfSha256, 'a11f08436c0c1f7da6d3254f5191ba297a7d73b243bd14f3f81622c61eb5cb66');
  assert.deepEqual(cardSpec.programAttestation, MAINNET_PROGRAM_ATTESTATIONS.card_nft_2);
  assert.deepEqual(cardSpec.programAttestation, {
    address: '7FGMn1z6TMi6ndyVooP9n1y3zuWhcrxfcJgcSQs6VNNU',
    programData: 'EoFbiCxRabimw8NHUNcdtMuVTuxVcriZSFZys4GvkWMK',
    deploymentSlot: 480_543_536,
    elfSha256: '1cceabd4de26008ab065fbe6275152b68690438a2d995596da84601bb2978935',
    authority: ADMIN,
    upgradeSignature: '49S6w8dtdHAPBni4xxWJ8NxgKDQhq3WE7f7fbR1fAJHz5JqAqt86J49z28ajk9VpiaujCdzd9KJDsFGkrE9woFjz',
  });
});

test('live program attestations pin the successful upgrade transactions', () => {
  assert.deepEqual(
    Object.values(MAINNET_PROGRAM_ATTESTATIONS).map((attestation) => attestation.upgradeSignature),
    [
      '44x6htchVQ7US11rtPp1H5a2SJqhUr3xXPZSzCqAmkPJcXM8ckgiLxDdAMWMN1duNgu8bDTuKeTxXe7oLmve1uHe',
      '3dKajKrvf8JEoVT8Bgcoiw5pcByeWtMyTdjSN97wKCnoeK5yRP1RYHojmeX8be4pXcc4dDTnHhiwCmenGmNhG9sW',
      '49S6w8dtdHAPBni4xxWJ8NxgKDQhq3WE7f7fbR1fAJHz5JqAqt86J49z28ajk9VpiaujCdzd9KJDsFGkrE9woFjz',
    ],
  );
});

test('upgrade transaction assertions require finalized successful loader evidence', () => {
  const transaction = upgradeTransaction(cardSpec);
  assert.doesNotThrow(() => assertUpgradeTransaction(cardSpec, transaction));
  assert.throws(
    () => assertUpgradeTransaction(cardSpec, { ...transaction, meta: { err: { InstructionError: [0, 'Custom'] } } }),
    /failed or has the wrong slot/,
  );
  assert.throws(
    () => assertUpgradeTransaction(cardSpec, {
      ...transaction,
      transaction: {
        ...transaction.transaction,
        message: { ...transaction.transaction.message, instructions: [] },
      },
    }),
    /parsed upgrade instruction mismatch/,
  );
});

test('program assertions reject mismatched live authority and ELF hash', () => {
  const payload = Buffer.from('current-elf');
  const programData = Buffer.alloc(45 + payload.length);
  programData.writeUInt32LE(3, 0);
  programData.writeBigUInt64LE(BigInt(cardSpec.programAttestation.deploymentSlot), 4);
  programData[12] = 1;
  new PublicKey(ADMIN).toBuffer().copy(programData, 13);
  payload.copy(programData, 45);
  const matchingSpec = {
    ...cardSpec,
    programAttestation: { ...cardSpec.programAttestation, elfSha256: sha256(payload) },
  };
  assert.throws(
    () => assertProgramState({
      ...matchingSpec,
      programAttestation: { ...matchingSpec.programAttestation, authority: spec.collection },
    }, UPGRADEABLE_LOADER, true, programAccountData(matchingSpec.programAttestation.programData), UPGRADEABLE_LOADER, programData),
    /deployed program mismatch/,
  );
  assert.throws(
    () => assertProgramState({
      ...matchingSpec,
      programAttestation: { ...matchingSpec.programAttestation, elfSha256: '0'.repeat(64) },
    }, UPGRADEABLE_LOADER, true, programAccountData(matchingSpec.programAttestation.programData), UPGRADEABLE_LOADER, programData),
    /deployed program mismatch/,
  );
});

test('retired lineage preserves historical deployment evidence and recognizes compact successors', () => {
  const historical = structuredClone(spec);
  const retired = retiredLineageSpec(spec);
  assert.ok(retired);
  assert.deepEqual(spec, historical);
  assert.equal(retired.coreAuthority, ADMIN);
  assert.equal(retired.collectionUpdateAuthority, ADMIN);
  const data = configData();
  const dynamic = { ...retired, configSha256: sha256(data) };
  const config = assertConfigState(dynamic, spec.program, data);
  const updated = (id: string, uri: string, receipt = false) => ({ ...asset(id, uri, { receipt }), authorities: [{ address: ADMIN, scopes: ['full'] }] });
  const summary = scanInventory(dynamic, config, [
    asset('old-core', `${spec.canonicalBase}/json/boxes/1.json`),
    updated('compact-core', `${spec.canonicalBase}/json/f2.json`),
    updated('old-receipt', `${spec.canonicalBase}/json/receipts/figures/3.json`, true),
    updated('compact-receipt', `${spec.canonicalBase}/json/rb4.json`, true),
  ]);
  assert.equal(summary.liveCore, 2);
  assert.equal(summary.liveReceipts, 2);
  assertNoMutableLegacy(summary, spec.dropId);
  assert.throws(() => scanInventory(dynamic, config, [{ ...asset('wrong-authority', `${spec.canonicalBase}/json/boxes/1.json`),
    authorities: [{ address: spec.collection, scopes: ['full'] }] }]), /Core authority mismatch/);
  const stub = { owner: PublicKey.default, executable: false, data: Buffer.alloc(0), lamports: 1_000_000 };
  for (const programData of [null, stub]) {
    assert.doesNotThrow(() => assertRetiredProgramState(spec, UPGRADEABLE_LOADER, true, programAccountData(spec.programData), programData));
  }
  for (const invalid of [
    { ...stub, owner: new PublicKey(UPGRADEABLE_LOADER) },
    { ...stub, data: Buffer.from([0]) },
    { ...stub, executable: true },
  ]) assert.throws(() => assertRetiredProgramState(spec, UPGRADEABLE_LOADER, true, programAccountData(spec.programData), invalid), /retired program state mismatch/);
  assert.throws(() => assertRetiredProgramState(spec, UPGRADEABLE_LOADER, true, programAccountData(ADMIN), null), /retired program state mismatch/);
  assert.equal(retiredLineageSpec(cardSpec), null);
});

test('retired lineage rejects altered program, config, collection and tree identities', () => {
  for (const historical of MAINNET_URI_DROPS.filter((drop) => drop.dropId !== 'card_nft_2')) {
    assert.ok(retiredLineageSpec(historical));
    for (const changed of [
      { programAttestation: { ...historical.programAttestation, address: ADMIN } },
      { programAttestation: { ...historical.programAttestation, programData: ADMIN } },
      { config: ADMIN },
      { collection: ADMIN },
      { receiptsTree: ADMIN },
      { receiptsTreeConfig: ADMIN },
    ]) assert.throws(() => retiredLineageSpec({ ...historical, ...changed }), /differs from the recorded deployment/);
  }
});

test('retirement evidence pins both root handoffs and both exact program closures', () => {
  assert.equal(retirement.status, 'completed');
  assert.equal(retirement.signature, SOLANA_LEGACY_RETIREMENT_SIGNATURE);
  assert.equal(retirement.finalizedSlot, SOLANA_LEGACY_RETIREMENT_SLOT);
  assert.equal(retirement.authorityAndRefundRecipient, ADMIN);
  assert.deepEqual(retirement.drops.map((drop) => drop.dropId), SOLANA_RETIRED_PROGRAMS.map((drop) => drop.dropId));
  for (const program of SOLANA_RETIRED_PROGRAMS) {
    const recorded = retirement.drops.find((drop) => drop.dropId === program.dropId);
    assert.ok(recorded);
    assert.equal(recorded.legacyProgram, program.legacyProgramId);
    assert.equal(recorded.closedProgramData, MAINNET_PROGRAM_ATTESTATIONS[program.dropId].programData);
    assert.equal(recorded.retainedConfig, program.legacyConfig);
    assert.equal(recorded.collection, program.collection);
    assert.equal(recorded.receiptTree, program.tree);
  }
  const planned = [
    ...retirement.drops.map((drop) => ({ program: 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d', data: Buffer.from([16, 0, 0]),
      accounts: [drop.collection, ADMIN, ADMIN, ADMIN, PublicKey.default.toBase58(), 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d'] })),
    ...retirement.drops.map((drop) => ({ program: UPGRADEABLE_LOADER, data: Buffer.from([5, 0, 0, 0]),
      accounts: [drop.closedProgramData, ADMIN, ADMIN, drop.legacyProgram] })),
  ];
  const keys = [...new Set([ADMIN, ...planned.flatMap((instruction) => [instruction.program, ...instruction.accounts])])];
  const record = { slot: SOLANA_LEGACY_RETIREMENT_SLOT, meta: { err: null }, transaction: { signatures: [SOLANA_LEGACY_RETIREMENT_SIGNATURE], message: {
    header: { numRequiredSignatures: 1 }, accountKeys: keys, addressTableLookups: [],
    instructions: planned.map((instruction) => ({ programIdIndex: keys.indexOf(instruction.program), accounts: instruction.accounts.map((key) => keys.indexOf(key)), data: bs58.encode(instruction.data) })),
  } } };
  assert.doesNotThrow(() => assertRetirementTransaction(record));
  const wrongRecipient = structuredClone(record);
  wrongRecipient.transaction.message.instructions[2].accounts[1] = keys.indexOf(spec.collection);
  assert.throws(() => assertRetirementTransaction(wrongRecipient), /data or scope mismatch/);
  const missingHandoff = structuredClone(record);
  missingHandoff.transaction.message.instructions.shift();
  assert.throws(() => assertRetirementTransaction(missingHandoff), /identity mismatch/);
  const wrongSlot = { ...record, slot: SOLANA_LEGACY_RETIREMENT_SLOT + 1 };
  assert.throws(() => assertRetirementTransaction(wrongSlot), /identity mismatch/);
});
