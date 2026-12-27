import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runTarotOperations } from '../../../scripts/tarot/cli.ts';
import {
  createMainnetClaimLinks, loadMainnetClaimLinks, mainnetBindingConfiguration,
  mainnetBindingRpc, mainnetClaimCsv, mainnetCredentials,
  mainnetCredentialFingerprint, stageMainnetCredentials, verifyMainnetCredentials,
} from '../../../scripts/tarot/mainnetClaims.ts';
import { binding, bundle, csvName, database, manifestName, repository } from '../../helpers/dmxMainnetClaims.ts';

type Manifest = ReturnType<typeof createMainnetClaimLinks>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function insertPending(fixture: ReturnType<typeof database>, manifest: Manifest, count: number) {
  fixture.db.prepare(`INSERT INTO dmx_mainnet_claim_batches (
    batch_id, chain_id, collection_key, status, contract_address, credential_count,
    credential_set_sha256, created_at_ms, verified_at_ms, bound_at_ms
  ) VALUES (?, 1, 'dmx-mainnet-v1', 'preparing', NULL, 777, ?, ?, NULL, NULL)`)
    .run(manifest.batchId, mainnetCredentialFingerprint(manifest), manifest.createdAtMs);
  const insert = fixture.db.prepare('INSERT INTO dmx_mainnet_claim_codes VALUES (?, ?, ?, ?, NULL)');
  for (const credential of mainnetCredentials(manifest).slice(0, count)) {
    insert.run(manifest.batchId, credential.tokenId, credential.codeHash, manifest.createdAtMs);
  }
}

test('mainnet bundles contain 777 unique canonical links with private JSON and CSV files', t => {
  const before = Date.now();
  const { root, directory, manifest } = bundle(t);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.chainId, 1);
  assert.equal(manifest.collectionKey, 'dmx-mainnet-v1');
  assert.equal(manifest.contractAddress, null);
  assert.match(manifest.batchId, uuid);
  assert.ok(Number.isSafeInteger(manifest.createdAtMs) && manifest.createdAtMs >= before && manifest.createdAtMs <= Date.now());
  assert.equal(manifest.links.length, 777);
  assert.equal(new Set(manifest.links.map(link => link.code)).size, 777);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  for (const name of [manifestName, csvName]) assert.equal(statSync(join(directory, name)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(join(directory, manifestName), 'utf8')), manifest);
  const csv = mainnetClaimCsv(manifest);
  assert.equal(readFileSync(join(directory, csvName), 'utf8'), csv);
  const rows = csv.trimEnd().split(/\r?\n/).map(row => row.split(','));
  assert.equal(rows.length, 777);
  for (const [index, link] of manifest.links.entries()) {
    assert.equal(link.tokenId, index + 1);
    assert.match(link.code, uuid);
    assert.equal(link.url, `https://mons.shop/nfc?code=${link.code}&tokenId=${index + 1}`);
    assert.deepEqual(rows[index], [link.url]);
    assert.equal(new URL(rows[index][0]).searchParams.get('code'), link.code);
  }
  assert.equal(execFileSync('git', ['ls-files', '--', '.operations'], { cwd: root, encoding: 'utf8' }), '');
});

test('create and load resume the exact existing private files without regenerating codes', t => {
  const { root, directory, manifest } = bundle(t);
  const original = [manifestName, csvName].map(name => readFileSync(join(directory, name), 'utf8'));
  assert.deepEqual(createMainnetClaimLinks(directory, root), manifest);
  assert.deepEqual(loadMainnetClaimLinks(directory, root), manifest);
  assert.deepEqual([manifestName, csvName].map(name => readFileSync(join(directory, name), 'utf8')), original);
  writeFileSync(join(directory, csvName), `${original[1]}conflict\n`);
  assert.throws(() => createMainnetClaimLinks(directory, root));
  assert.throws(() => loadMainnetClaimLinks(directory, root));
  assert.equal(readFileSync(join(directory, manifestName), 'utf8'), original[0]);
});

test('creation recovers a missing CSV from the durable manifest but refuses a CSV without its manifest', t => {
  const { root, directory, manifest } = bundle(t);
  const json = readFileSync(join(directory, manifestName), 'utf8');
  const csv = readFileSync(join(directory, csvName), 'utf8');
  rmSync(join(directory, csvName));
  assert.throws(() => loadMainnetClaimLinks(directory, root));
  assert.deepEqual(createMainnetClaimLinks(directory, root), manifest);
  assert.equal(readFileSync(join(directory, manifestName), 'utf8'), json);
  assert.equal(readFileSync(join(directory, csvName), 'utf8'), csv);
  rmSync(join(directory, manifestName));
  assert.throws(() => createMainnetClaimLinks(directory, root));
  assert.equal(existsSync(join(directory, manifestName)), false);
  assert.equal(readFileSync(join(directory, csvName), 'utf8'), csv);
});

test('private bundles refuse public, unignored, and tracked paths', t => {
  const { root, directory } = repository(t);
  assert.throws(() => createMainnetClaimLinks(join(root, 'public'), root));
  assert.throws(() => createMainnetClaimLinks(join(root, '.operations'), root));
  writeFileSync(join(root, '.gitignore'), '');
  assert.throws(() => createMainnetClaimLinks(directory, root));
  assert.equal(existsSync(join(directory, manifestName)), false);
  writeFileSync(join(root, '.gitignore'), '.operations/\n');
  createMainnetClaimLinks(directory, root);
  execFileSync('git', ['add', '-f', '--', join(directory, manifestName)], { cwd: root });
  assert.throws(() => createMainnetClaimLinks(directory, root));
  assert.throws(() => loadMainnetClaimLinks(directory, root));
});

test('private bundles reject insecure directory and file permissions without repairing them silently', t => {
  const { root, directory } = bundle(t);
  for (const [path, invalid, valid] of [
    [directory, 0o755, 0o700], [join(directory, manifestName), 0o644, 0o600], [join(directory, csvName), 0o644, 0o600],
  ] as const) {
    chmodSync(path, invalid);
    assert.throws(() => createMainnetClaimLinks(directory, root));
    assert.throws(() => loadMainnetClaimLinks(directory, root));
    assert.equal(statSync(path).mode & 0o777, invalid);
    chmodSync(path, valid);
  }
});

test('private bundles reject symlinked directories and either symlinked artifact', t => {
  const { root, directory } = bundle(t);
  const shortcut = join(root, '.operations', 'shortcut');
  symlinkSync(directory, shortcut);
  assert.throws(() => createMainnetClaimLinks(shortcut, root));
  assert.throws(() => loadMainnetClaimLinks(shortcut, root));
  for (const name of [manifestName, csvName]) {
    const filename = join(directory, name);
    const bytes = readFileSync(filename);
    const target = join(root, `${name}.target`);
    writeFileSync(target, bytes, { mode: 0o600 });
    rmSync(filename);
    symlinkSync(target, filename);
    assert.throws(() => createMainnetClaimLinks(directory, root));
    assert.throws(() => loadMainnetClaimLinks(directory, root));
    assert.deepEqual(readFileSync(target), bytes);
    rmSync(filename);
    writeFileSync(filename, bytes, { mode: 0o600 });
  }
  const other = repository(t);
  const target = join(other.root, 'outside');
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, join(other.root, '.operations'));
  assert.throws(() => createMainnetClaimLinks(other.directory, other.root));
});

test('malformed manifests, duplicate codes, incorrect scope, and noncanonical URLs are rejected', t => {
  const { root, directory, manifest } = bundle(t);
  const changes: Array<(value: Manifest) => void> = [
    value => { Object.assign(value, { chainId: 11155111 }); },
    value => { Object.assign(value, { collectionKey: 'other' }); },
    value => { Object.assign(value, { contractAddress: `0x${'12'.repeat(20)}` }); },
    value => { value.batchId = '00000000-0000-0000-0000-000000000000'; },
    value => { value.createdAtMs = -1; },
    value => { value.links.pop(); },
    value => { value.links[0].tokenId = 2; },
    value => { value.links[0].code = value.links[0].code.toUpperCase(); },
    value => {
      value.links[1].code = value.links[0].code;
      value.links[1].url = `https://mons.shop/nfc?code=${value.links[1].code}&tokenId=2`;
    },
    value => { value.links[0].url += '&testnet=true'; },
    value => { value.links[0].url = value.links[0].url.replace('mons.shop', 'example.test'); },
  ];
  for (const change of changes) {
    const malformed = structuredClone(manifest);
    change(malformed);
    assert.throws(() => mainnetCredentials(malformed));
    assert.throws(() => mainnetClaimCsv(malformed));
    writeFileSync(join(directory, manifestName), JSON.stringify(malformed));
    assert.throws(() => loadMainnetClaimLinks(directory, root));
    assert.throws(() => createMainnetClaimLinks(directory, root));
  }
  writeFileSync(join(directory, manifestName), '{');
  assert.throws(() => loadMainnetClaimLinks(directory, root));
  assert.throws(() => createMainnetClaimLinks(directory, root));
});

test('credential hashes bind the mainnet staging domain, batch, token, and code', t => {
  const { manifest } = bundle(t);
  const credentials = mainnetCredentials(manifest);
  assert.equal(credentials.length, 777);
  assert.equal(new Set(credentials.map(credential => credential.codeHash)).size, 777);
  for (const [index, link] of manifest.links.entries()) {
    assert.deepEqual(credentials[index], {
      tokenId: index + 1,
      codeHash: createHash('sha256').update(`mons:dmx:mainnet-staging:v1:1:${manifest.batchId}:${link.tokenId}:${link.code}`).digest('hex'),
    });
  }
  assert.match(mainnetCredentialFingerprint(manifest), /^[0-9a-f]{64}$/);
  assert.equal(mainnetCredentialFingerprint(structuredClone(manifest)), mainnetCredentialFingerprint(manifest));
  const alternate = structuredClone(manifest);
  alternate.batchId = randomUUID();
  assert.notEqual(mainnetCredentials(alternate)[0].codeHash, credentials[0].codeHash);
  assert.notEqual(mainnetCredentialFingerprint(alternate), mainnetCredentialFingerprint(manifest));
  const changed = structuredClone(manifest);
  changed.links[0].code = randomUUID();
  changed.links[0].url = `https://mons.shop/nfc?code=${changed.links[0].code}&tokenId=1`;
  assert.notEqual(mainnetCredentials(changed)[0].codeHash, credentials[0].codeHash);
  assert.notEqual(mainnetCredentialFingerprint(changed), mainnetCredentialFingerprint(manifest));
});

test('staging stores all hashes idempotently without touching Sepolia or activating a contract binding', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  const sepolia = fixture.sepolia();
  await assert.rejects(async () => verifyMainnetCredentials(manifest, fixture.adapter));
  assert.equal(fixture.commands.length, 0);
  const staged = await stageMainnetCredentials(manifest, fixture.adapter);
  assert.deepEqual(staged, {
    batchId: manifest.batchId, chainId: 1, collectionKey: 'dmx-mainnet-v1', credentialCount: 777,
    credentialSetSha256: mainnetCredentialFingerprint(manifest), status: 'staged', contractAddress: null, verified: true,
  });
  assert.equal(fixture.batches().length, 1);
  const batch = fixture.batches()[0];
  assert.equal(batch.batch_id, manifest.batchId);
  assert.equal(batch.chain_id, 1);
  assert.equal(batch.collection_key, 'dmx-mainnet-v1');
  assert.equal(batch.status, 'staged');
  assert.equal(batch.contract_address, null);
  assert.equal(batch.bound_at_ms, null);
  assert.equal(batch.credential_count, 777);
  assert.equal(batch.credential_set_sha256, mainnetCredentialFingerprint(manifest));
  assert.ok(Number(batch.verified_at_ms) >= manifest.createdAtMs);
  const rows = fixture.credentials();
  assert.equal(rows.length, 777);
  for (const [index, credential] of mainnetCredentials(manifest).entries()) {
    assert.equal(rows[index].batch_id, manifest.batchId);
    assert.equal(rows[index].token_id, credential.tokenId);
    assert.equal(rows[index].code_hash, credential.codeHash);
    assert.equal(rows[index].created_at_ms, manifest.createdAtMs);
    assert.equal(rows[index].revoked_at_ms, null);
  }
  await stageMainnetCredentials(manifest, fixture.adapter);
  assert.deepEqual(fixture.credentials(), rows);
  const writes = fixture.commands.length;
  const verified = await verifyMainnetCredentials(manifest, fixture.adapter);
  assert.deepEqual(verified, staged);
  assert.equal(fixture.commands.length, writes);
  assert.deepEqual(fixture.sepolia(), sepolia);
  const emitted = [...fixture.queries, ...fixture.commands, JSON.stringify(staged), JSON.stringify(verified)].join('\n');
  for (const link of manifest.links) {
    assert.equal(emitted.includes(link.code), false);
    assert.equal(emitted.includes(link.url), false);
  }
});

test('staging resumes a pending partial credential set without changing its existing rows', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  insertPending(fixture, manifest, 37);
  const existing = fixture.credentials();
  await assert.rejects(async () => verifyMainnetCredentials(manifest, fixture.adapter));
  assert.equal(fixture.commands.length, 0);
  await stageMainnetCredentials(manifest, fixture.adapter);
  assert.equal(fixture.credentials().length, 777);
  assert.deepEqual(fixture.credentials().slice(0, existing.length), existing);
  assert.equal(fixture.batches()[0].status, 'staged');
  assert.equal(fixture.batches()[0].contract_address, null);
  await verifyMainnetCredentials(manifest, fixture.adapter);
});

test('staging refuses conflicting and revoked credentials without overwriting or clearing them', async t => {
  const { manifest } = bundle(t);
  for (const corruption of ["code_hash='ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'", 'revoked_at_ms=created_at_ms']) {
    const fixture = database(t);
    insertPending(fixture, manifest, 37);
    fixture.db.exec(`UPDATE dmx_mainnet_claim_codes SET ${corruption} WHERE token_id=1`);
    const before = { batches: fixture.batches(), credentials: fixture.credentials(), sepolia: fixture.sepolia() };
    await assert.rejects(async () => stageMainnetCredentials(manifest, fixture.adapter));
    await assert.rejects(async () => verifyMainnetCredentials(manifest, fixture.adapter));
    assert.deepEqual({ batches: fixture.batches(), credentials: fixture.credentials(), sepolia: fixture.sepolia() }, before);
  }
});

test('another batch cannot replace the collection staging identity', async t => {
  const original = bundle(t);
  const alternate = bundle(t);
  const fixture = database(t);
  await stageMainnetCredentials(original.manifest, fixture.adapter);
  const before = { batches: fixture.batches(), credentials: fixture.credentials() };
  await assert.rejects(async () => stageMainnetCredentials(alternate.manifest, fixture.adapter));
  await assert.rejects(async () => verifyMainnetCredentials(alternate.manifest, fixture.adapter));
  assert.deepEqual({ batches: fixture.batches(), credentials: fixture.credentials() }, before);
});

test('completed staging cannot silently repair deleted, changed, or revoked credentials', async t => {
  const { manifest } = bundle(t);
  for (const corruption of [
    'DELETE FROM dmx_mainnet_claim_codes WHERE token_id=777',
    "UPDATE dmx_mainnet_claim_codes SET code_hash='ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' WHERE token_id=777",
    'UPDATE dmx_mainnet_claim_codes SET revoked_at_ms=created_at_ms WHERE token_id=777',
  ]) {
    const fixture = database(t);
    await stageMainnetCredentials(manifest, fixture.adapter);
    fixture.db.exec(corruption);
    const before = { batches: fixture.batches(), credentials: fixture.credentials() };
    const writes = fixture.commands.length;
    await assert.rejects(async () => stageMainnetCredentials(manifest, fixture.adapter));
    await assert.rejects(async () => verifyMainnetCredentials(manifest, fixture.adapter));
    assert.equal(fixture.commands.length, writes);
    assert.deepEqual({ batches: fixture.batches(), credentials: fixture.credentials() }, before);
  }
});

test('a bound batch cannot be staged again or reported as unbound staging', async t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  await stageMainnetCredentials(manifest, fixture.adapter);
  fixture.db.prepare("UPDATE dmx_mainnet_claim_batches SET status='bound', contract_address=?, bound_at_ms=verified_at_ms")
    .run(`0x${'34'.repeat(20)}`);
  const before = { batches: fixture.batches(), credentials: fixture.credentials() };
  const writes = fixture.commands.length;
  await assert.rejects(async () => stageMainnetCredentials(manifest, fixture.adapter));
  await assert.rejects(async () => verifyMainnetCredentials(manifest, fixture.adapter));
  assert.equal(fixture.commands.length, writes);
  assert.deepEqual({ batches: fixture.batches(), credentials: fixture.credentials() }, before);
});

test('mainnet binding requires explicit deployment scope and HTTPS read-only RPC configuration', async t => {
  for (const [contract, block] of [[undefined, undefined], [binding.contractAddress, undefined],
    [undefined, 100], ['0x' + '0'.repeat(40), 100], [binding.contractAddress, '1e2'], [binding.contractAddress, 0]]) {
    assert.throws(() => mainnetBindingConfiguration(contract, block, binding.transactionHash));
  }
  for (const transactionHash of [undefined, '', '0x1234', '0x' + 'g'.repeat(64)]) {
    assert.throws(() => mainnetBindingConfiguration(binding.contractAddress, 100, transactionHash));
  }
  assert.deepEqual(mainnetBindingConfiguration(binding.contractAddress.toUpperCase().replace('0X', '0x'), '100', binding.transactionHash), binding);
  for (const args of [['mainnet-bind'], ['mainnet-bind', '--contract', binding.contractAddress],
    ['mainnet-bind', '--deployment-block', '100'],
    ['mainnet-bind', '--contract', binding.contractAddress, '--deployment-block', '100'],
    ['mainnet-bind', '--deployment-transaction', binding.transactionHash]]) {
    await assert.rejects(runTarotOperations(args), /Mainnet binding requires/);
  }
  await assert.rejects(runTarotOperations(['mainnet-verify', '--deployment-block', '100']), /only allowed for mainnet-bind/);
  await assert.rejects(runTarotOperations(['mainnet-verify', '--deployment-transaction', binding.transactionHash]), /only allowed for mainnet-bind/);
  await assert.rejects(runTarotOperations(['mainnet-bind', '--contract', binding.contractAddress,
    '--deployment-block', '100', '--deployment-transaction', binding.transactionHash]), /requires --deployment-directory/);
  for (const command of ['mainnet-links', 'mainnet-provision', 'mainnet-verify']) {
    await assert.rejects(runTarotOperations([command, '--deployment-directory', '.operations/reviewed']), /only allowed for rebind or mainnet-bind/);
  }
  assert.throws(() => mainnetBindingRpc({ ETHEREUM_TAROT_MAINNET_RPC_URL: 'http://rpc.example' }), /HTTPS/);
  const calls: { url: string; method: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
    calls.push({ url: String(input), method: JSON.parse(String(options?.body)).method });
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' });
  });
  const rpc = mainnetBindingRpc({});
  assert.equal(await rpc('eth_chainId'), '0x1');
  assert.equal(await rpc('eth_getTransactionByHash', [binding.transactionHash]), '0x1');
  assert.equal(await rpc('eth_getTransactionReceipt', [binding.transactionHash]), '0x1');
  await assert.rejects(rpc('eth_sendRawTransaction', ['0x']), /read-only/);
  assert.deepEqual(calls, ['eth_chainId', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']
    .map(method => ({ url: 'https://ethereum-rpc.publicnode.com/', method })));
});

test('bound credential storage enforces strict scope, hashes, token range, timestamps, and references', t => {
  const { manifest } = bundle(t);
  const fixture = database(t);
  stageMainnetCredentials(manifest, fixture.adapter);
  const columns = fixture.db.prepare('PRAGMA table_info(dmx_mainnet_bound_claim_codes)').all().map(row => row.name);
  assert.deepEqual(columns, ['batch_id', 'chain_id', 'contract_address', 'token_id', 'code_hash', 'created_at_ms', 'revoked_at_ms']);
  assert.equal(fixture.db.prepare("SELECT strict FROM pragma_table_list WHERE name='dmx_mainnet_bound_claim_codes'").get()?.strict, 1);
  const reference = fixture.db.prepare('PRAGMA foreign_key_list(dmx_mainnet_bound_claim_codes)').get();
  assert.equal(reference?.table, 'dmx_mainnet_claim_batches');
  assert.equal(reference?.on_delete, 'NO ACTION');
  const row = [manifest.batchId, 1, binding.contractAddress, 1, 'a'.repeat(64), manifest.createdAtMs, null] as const;
  const insert = fixture.db.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const [index, invalid] of [[0, randomUUID()], [1, 11155111], [2, '0x' + '0'.repeat(40)],
    [2, '0x' + 'AB'.repeat(20)], [3, 0], [3, 778], [4, 'a'.repeat(63)], [4, 'A'.repeat(64)], [5, -1],
    [6, manifest.createdAtMs - 1]] as const) {
    const values = [...row];
    values[index] = invalid;
    assert.throws(() => insert.run(...values));
  }
  insert.run(...row);
  assert.throws(() => insert.run(manifest.batchId, 1, binding.contractAddress, 2, 'a'.repeat(64), manifest.createdAtMs, null));
});
