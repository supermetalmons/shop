import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { parseProfileAddress, type D1ProfileAddress } from '../../../../shared/profileD1.ts';
import { loadD1ProfileAddress, saveD1ProfileAddress } from '../src/profileD1.ts';
import { loadEthereumProfile, loadEthereumProfileAddress, saveEthereumProfileAddress } from '../src/ethereumProfileStore.ts';
import { ProfileAddressConflictError } from '../src/profilePersistence.ts';
import { d1Database } from './commerceD1Harness.ts';

const ADDRESS_ID = 'ABCDEFGHIJKLMNOPQRST';
const ADDRESS: Omit<D1ProfileAddress, 'wallet'> = {
  id: ADDRESS_ID,
  encrypted: 'encrypted-address',
  country: 'United States',
  countryCode: 'US',
  hint: 'US',
  email: 'owner@example.com',
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
};
const ETHEREUM_CHAIN_ID = 11155111;
const ETHEREUM_WALLET = `0x${'11'.repeat(20)}`;
const adapters = [
  { chain: 'solana', chainId: null, wallet: '11111111111111111111111111111111', profileTable: 'profiles',
    addressTable: 'profile_addresses', save: saveD1ProfileAddress, load: loadD1ProfileAddress },
  { chain: 'ethereum', chainId: null, wallet: ETHEREUM_WALLET, profileTable: 'ethereum_profiles',
    addressTable: 'ethereum_profile_addresses',
    save: (db: D1Database, address: D1ProfileAddress) => saveEthereumProfileAddress(db, ETHEREUM_CHAIN_ID, address),
    load: (db: D1Database, wallet: string, id: string) => loadEthereumProfileAddress(db, ETHEREUM_CHAIN_ID, wallet, id) },
  ...[1, 31337].map(chainId => ({ chain: `ethereum-${chainId}`, chainId, wallet: ETHEREUM_WALLET,
    profileTable: 'ethereum_network_profiles', addressTable: 'ethereum_network_profile_addresses',
    save: (db: D1Database, address: D1ProfileAddress) => saveEthereumProfileAddress(db, chainId, address),
    load: (db: D1Database, wallet: string, id: string) => loadEthereumProfileAddress(db, chainId, wallet, id) })),
] as const;

function fixture(t: TestContext, applyNetworkScope = true) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(readFileSync('cloud/workers/api/ops-migrations/0001_current_schema.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/ops-migrations/0008_ethereum_profiles.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/ops-migrations/0010_ethereum_profile_address_guards.sql', 'utf8'));
  const migrate = () => database.exec(readFileSync('cloud/workers/api/ops-migrations/0022_ethereum_profile_networks.sql', 'utf8'));
  if (applyNetworkScope) migrate();
  return { database, db: d1Database(database), migrate };
}

for (const adapter of adapters) {
  test(`${adapter.chain} address retries are idempotent and conflicts roll back profile changes`, async (t) => {
    const { database, db } = fixture(t);
    const address = { ...ADDRESS, wallet: adapter.wallet };
    const original = await adapter.save(db, address);
    assert.deepEqual(await adapter.save(db, { ...address, createdAtMs: 2_000, updatedAtMs: 2_000 }), original);
    const before = database.prepare(`SELECT * FROM ${adapter.profileTable}`).get();
    await assert.rejects(adapter.save(db, { ...address, email: 'replacement@example.com',
      hint: 'changed', createdAtMs: 3_000, updatedAtMs: 3_000 }), ProfileAddressConflictError);
    assert.deepEqual(database.prepare(`SELECT * FROM ${adapter.profileTable}`).get(), before);
    assert.equal(database.prepare(`SELECT created_at_ms FROM ${adapter.addressTable}`).get()?.created_at_ms, 1_000);
    assert.equal((await adapter.load(db, adapter.wallet, ADDRESS_ID))?.hint, ADDRESS.hint);
  });

  test(`${adapter.chain} older email writes and address-only writes preserve newer profile email`, async (t) => {
    const { database, db } = fixture(t);
    await adapter.save(db, { ...ADDRESS, wallet: adapter.wallet, createdAtMs: 3_000, updatedAtMs: 3_000 });
    await adapter.save(db, { ...ADDRESS, wallet: adapter.wallet, id: 'B'.repeat(20), email: 'older@example.com' });
    const { email: _, ...withoutEmail } = ADDRESS;
    await adapter.save(db, { ...withoutEmail, wallet: adapter.wallet, id: 'C'.repeat(20), createdAtMs: 4_000, updatedAtMs: 4_000 });
    assert.deepEqual({ ...database.prepare(`SELECT * FROM ${adapter.profileTable}`).get() }, {
      ...(adapter.chainId === null ? {} : { chain_id: adapter.chainId }),
      wallet: adapter.wallet, email: ADDRESS.email, created_at_ms: 1_000, updated_at_ms: 3_000,
    });
  });

  test(`${adapter.chain} concurrent conflicting saves keep only the winning address and email`, async (t) => {
    const { database, db } = fixture(t);
    const first = { ...ADDRESS, wallet: adapter.wallet };
    const results = await Promise.allSettled([
      adapter.save(db, first),
      adapter.save(db, { ...first, email: 'loser@example.com', hint: 'loser', updatedAtMs: 2_000 }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter((result) => result.status === 'rejected' && result.reason instanceof ProfileAddressConflictError).length, 1);
    const saved = await adapter.load(db, adapter.wallet, ADDRESS_ID);
    assert.equal(database.prepare(`SELECT email FROM ${adapter.profileTable}`).get()?.email, saved?.email);
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM ${adapter.addressTable}`).get()?.count, 1);
  });

  test(`${adapter.chain} a lost commit acknowledgement retries the same address safely`, async (t) => {
    const { database } = fixture(t);
    let commits = 0;
    const db = d1Database(database, undefined, () => {
      commits += 1;
      if (commits === 1) throw new Error('D1_ERROR: Network connection lost');
    });
    const result = await adapter.save(db, { ...ADDRESS, wallet: adapter.wallet });
    assert.equal(result.id, ADDRESS_ID);
    assert.equal(commits, 2);
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM ${adapter.addressTable}`).get()?.count, 1);
  });
}

test('Ethereum network migration preserves legacy Sepolia profiles and immutable address retries', async (t) => {
  const { database, db, migrate } = fixture(t, false);
  const json = JSON.stringify({ hint: ADDRESS.hint, country: ADDRESS.country, id: ADDRESS_ID,
    email: ADDRESS.email, countryCode: ADDRESS.countryCode, encrypted: ADDRESS.encrypted });
  database.prepare('INSERT INTO ethereum_profiles VALUES (?, ?, 1000, 1000)').run(ETHEREUM_WALLET, ADDRESS.email!);
  database.prepare('INSERT INTO ethereum_profile_addresses VALUES (?, ?, ?, 1000)').run(ETHEREUM_WALLET, ADDRESS_ID, json);
  const legacyProfile = { ...database.prepare('SELECT * FROM ethereum_profiles').get() };
  const legacySchema = () => database.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE tbl_name IN ('ethereum_profiles', 'ethereum_profile_addresses') ORDER BY type, name`).all();
  const schemaBefore = legacySchema();
  migrate();
  assert.deepEqual(legacySchema(), schemaBefore);
  assert.deepEqual({ ...database.prepare('SELECT * FROM ethereum_profiles').get() }, legacyProfile);
  assert.deepEqual({ ...database.prepare('SELECT * FROM ethereum_profile_addresses').get() }, {
    wallet: ETHEREUM_WALLET, address_id: ADDRESS_ID, address_json: json, created_at_ms: 1_000,
  });
  for (const chainId of [1, 31337]) {
    assert.deepEqual(await loadEthereumProfile(db, chainId, ETHEREUM_WALLET), { wallet: ETHEREUM_WALLET, addresses: [] });
    assert.equal(await loadEthereumProfileAddress(db, chainId, ETHEREUM_WALLET, ADDRESS_ID), null);
  }
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  const saved = await saveEthereumProfileAddress(db, ETHEREUM_CHAIN_ID, { ...ADDRESS, wallet: ETHEREUM_WALLET });
  assert.equal(database.prepare('SELECT address_json FROM ethereum_profile_addresses').get()?.address_json, json);
  assert.deepEqual(await loadEthereumProfile(db, ETHEREUM_CHAIN_ID, ETHEREUM_WALLET), {
    wallet: ETHEREUM_WALLET, email: ADDRESS.email, addresses: [saved],
  });
  assert.throws(() => database.exec('DELETE FROM ethereum_profile_addresses'), /immutable/);
  assert.throws(() => database.exec("UPDATE ethereum_profile_addresses SET address_json = '{}'"), /immutable/);
});

async function saveLegacyEthereumAddress(db: D1Database, address: D1ProfileAddress) {
  const saved = parseProfileAddress(address);
  await db.batch([
    db.prepare(`INSERT INTO ethereum_profiles (wallet, email, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (wallet) DO UPDATE SET
        email = CASE
          WHEN excluded.email IS NOT NULL AND (
            ethereum_profiles.email IS NULL OR excluded.updated_at_ms >= ethereum_profiles.updated_at_ms
          ) THEN excluded.email ELSE ethereum_profiles.email END,
        created_at_ms = MIN(ethereum_profiles.created_at_ms, excluded.created_at_ms),
        updated_at_ms = CASE
          WHEN excluded.email IS NULL THEN ethereum_profiles.updated_at_ms
          WHEN ethereum_profiles.email IS NULL THEN excluded.updated_at_ms
          ELSE MAX(ethereum_profiles.updated_at_ms, excluded.updated_at_ms) END`)
      .bind(address.wallet, saved.email ?? null, address.createdAtMs, address.updatedAtMs),
    db.prepare(`INSERT INTO ethereum_profile_addresses
      (wallet, address_id, address_json, created_at_ms) VALUES (?, ?, ?, ?)`)
      .bind(address.wallet, address.id, JSON.stringify(saved), address.createdAtMs),
  ]);
  return saved;
}

test('legacy and current workers share Sepolia profile writes across the network migration', async t => {
  const { database, db, migrate } = fixture(t, false);
  const address = { ...ADDRESS, wallet: ETHEREUM_WALLET };
  const original = await saveLegacyEthereumAddress(db, address);
  migrate();
  assert.deepEqual(await loadEthereumProfileAddress(db, ETHEREUM_CHAIN_ID, address.wallet, address.id), original);
  for (const chainId of [1, 31337]) {
    await saveEthereumProfileAddress(db, chainId, { ...address, encrypted: `network-${chainId}`, email: `network-${chainId}@example.com` });
  }
  const legacy = await saveLegacyEthereumAddress(db, { ...address, id: 'B'.repeat(20),
    email: 'legacy-worker@example.com', createdAtMs: 2_000, updatedAtMs: 2_000 });
  assert.deepEqual(await loadEthereumProfile(db, ETHEREUM_CHAIN_ID, address.wallet), {
    wallet: address.wallet, email: legacy.email, addresses: [legacy, original],
  });
  const current = await saveEthereumProfileAddress(db, ETHEREUM_CHAIN_ID, { ...address, id: 'C'.repeat(20),
    email: 'current-worker@example.com', createdAtMs: 3_000, updatedAtMs: 3_000 });
  assert.equal((await db.prepare('SELECT email FROM ethereum_profiles WHERE wallet = ?').bind(address.wallet)
    .first<{ email: string }>())?.email, current.email);
  const legacyRead = await db.prepare(`SELECT address_id, address_json FROM ethereum_profile_addresses
    WHERE wallet = ? ORDER BY created_at_ms DESC LIMIT 100`).bind(address.wallet).all<{ address_json: string }>();
  assert.deepEqual(legacyRead.results.map(row => JSON.parse(row.address_json)), [current, legacy, original]);
  await assert.rejects(saveLegacyEthereumAddress(db, { ...address, email: 'conflict@example.com' }), /profile address id conflict/);
  assert.equal((await loadEthereumProfile(db, ETHEREUM_CHAIN_ID, address.wallet)).email, current.email);
  for (const chainId of [1, 31337]) {
    assert.equal((await loadEthereumProfile(db, chainId, address.wallet)).email, `network-${chainId}@example.com`);
  }
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});

for (const chainId of [ETHEREUM_CHAIN_ID, 1, 31337]) {
  test(`Ethereum ${chainId} address reads validate stored fields and identity`, async (t) => {
    const { database, db } = fixture(t);
    const scoped = chainId !== ETHEREUM_CHAIN_ID;
    const profileTable = scoped ? 'ethereum_network_profiles' : 'ethereum_profiles';
    const addressTable = scoped ? 'ethereum_network_profile_addresses' : 'ethereum_profile_addresses';
    const chain = scoped ? [chainId] : [];
    database.prepare(`INSERT INTO ${profileTable} VALUES (${scoped ? '?, ' : ''}?, NULL, 1000, 1000)`)
      .run(...chain, ETHEREUM_WALLET);
    database.prepare(`INSERT INTO ${addressTable} VALUES (${scoped ? '?, ' : ''}?, ?, ?, 1000)`)
      .run(...chain, ETHEREUM_WALLET, ADDRESS_ID, JSON.stringify({ ...ADDRESS, id: 'B'.repeat(20) }));
    await assert.rejects(loadEthereumProfileAddress(db, chainId, ETHEREUM_WALLET, ADDRESS_ID), /identity is invalid/);
    await assert.rejects(loadEthereumProfile(db, chainId, ETHEREUM_WALLET), /identity is invalid/);
    database.prepare(`INSERT INTO ${addressTable} VALUES (${scoped ? '?, ' : ''}?, ?, ?, 1000)`)
      .run(...chain, ETHEREUM_WALLET, 'C'.repeat(20), JSON.stringify({ ...ADDRESS, id: 'C'.repeat(20), encrypted: 42 }));
    await assert.rejects(loadEthereumProfileAddress(db, chainId, ETHEREUM_WALLET, 'C'.repeat(20)), /ciphertext is invalid/);
  });
}

test('Ethereum profile identity isolates addresses, email and conflicts for the same wallet on each network', async (t) => {
  const { database, db } = fixture(t);
  const address = { ...ADDRESS, wallet: ETHEREUM_WALLET };
  const sepolia = await saveEthereumProfileAddress(db, ETHEREUM_CHAIN_ID, address);
  assert.equal(await loadEthereumProfileAddress(db, 1, ETHEREUM_WALLET, ADDRESS_ID), null);
  assert.deepEqual(await loadEthereumProfile(db, 1, ETHEREUM_WALLET), { wallet: ETHEREUM_WALLET, addresses: [] });
  const mainnet = await saveEthereumProfileAddress(db, 1, { ...address, encrypted: 'mainnet-ciphertext',
    hint: 'Mainnet address', email: 'mainnet@example.com', createdAtMs: 2_000, updatedAtMs: 2_000 });
  const local = await saveEthereumProfileAddress(db, 31337, { ...address, encrypted: 'local-ciphertext',
    hint: 'Local address', email: 'local@example.com', createdAtMs: 3_000, updatedAtMs: 3_000 });
  const expected = [
    [ETHEREUM_CHAIN_ID, { wallet: ETHEREUM_WALLET, email: ADDRESS.email, addresses: [sepolia] }],
    [1, { wallet: ETHEREUM_WALLET, email: mainnet.email, addresses: [mainnet] }],
    [31337, { wallet: ETHEREUM_WALLET, email: local.email, addresses: [local] }],
  ] as const;
  for (const [chainId, profile] of expected) {
    assert.deepEqual(await loadEthereumProfile(db, chainId, ETHEREUM_WALLET), profile);
    assert.deepEqual(await loadEthereumProfileAddress(db, chainId, ETHEREUM_WALLET, ADDRESS_ID), profile.addresses[0]);
    await assert.rejects(saveEthereumProfileAddress(db, chainId, { ...address, email: 'overwrite@example.com',
      createdAtMs: 3_000, updatedAtMs: 3_000 }), ProfileAddressConflictError);
  }
  for (const [chainId, profile] of expected) assert.deepEqual(await loadEthereumProfile(db, chainId, ETHEREUM_WALLET), profile);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM ethereum_profile_addresses').get()?.count, 1);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM ethereum_network_profile_addresses').get()?.count, 2);
  for (const table of ['ethereum_profile_addresses', 'ethereum_network_profile_addresses']) {
    assert.throws(() => database.exec(`DELETE FROM ${table}`), /immutable/);
    assert.throws(() => database.exec(`UPDATE ${table} SET address_json = '{}'`), /immutable/);
  }
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});
