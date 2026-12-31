import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tmpdir } from 'node:os';
import { createOpsTestDatabase } from '../../../cloud/workers/api/test/d1TestDatabase.ts';
import { runTarotOperations } from '../../../scripts/tarot/cli.ts';
import { mainnetClaimCsv, mainnetCredentials, mainnetCredentialFingerprint, restoreMainnetClaimCsv,
  type MainnetClaimLinks as Manifest } from '../../../scripts/tarot/mainnetClaims.ts';

const manifestName = 'claim-links.private.json';
const csvName = 'claim-links.private.csv';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function bundle(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dmx-mainnet-claims-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', root]);
  writeFileSync(join(root, '.gitignore'), '.operations/\n');
  const directory = join(root, '.operations', 'mainnet-claims');
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const manifest: Manifest = {
    version: 1, chainId: 1, collectionKey: 'dmx-mainnet-v1', contractAddress: null,
    batchId: randomUUID(), createdAtMs: Date.now(), links: Array.from({ length: 777 }, (_, index) => {
      const tokenId = index + 1;
      const code = randomUUID();
      return { tokenId, code, url: `https://mons.shop/nfc?code=${code}&tokenId=${tokenId}` };
    }),
  };
  writeFileSync(join(directory, manifestName), JSON.stringify(manifest), { mode: 0o600 });
  const fingerprint = mainnetCredentialFingerprint(manifest);
  const restore = (path = directory) => restoreMainnetClaimCsv(path, root, fingerprint);
  restore();
  return { root, directory, manifest, restore };
}

test('retired provisioning commands and options cannot run', async () => {
  for (const command of ['mainnet-bind', 'mainnet-verify', 'mainnet-provision']) {
    await assert.rejects(runTarotOperations([command]), /Use verify-media/);
  }
  for (const option of ['--contract', '--deployment-directory', '--deployment-block', '--deployment-transaction']) {
    await assert.rejects(runTarotOperations(['mainnet-links', option, 'unused']));
  }
});

test('CSV restoration requires the original bound manifest even in a fresh directory', t => {
  const { root, directory, restore } = bundle(t);
  const csv = join(directory, csvName);
  const manifest = join(directory, manifestName);
  rmSync(csv);
  assert.throws(() => restoreMainnetClaimCsv(directory, root, '0'.repeat(64)), /bound credential/);
  assert.equal(existsSync(csv), false);
  rmSync(manifest);
  assert.throws(() => restore());
  assert.equal(existsSync(csv), false);
  assert.equal(existsSync(manifest), false);
});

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

test('CSV restoration preserves the exact existing private files without regenerating codes', t => {
  const { directory, manifest, restore } = bundle(t);
  const original = [manifestName, csvName].map(name => readFileSync(join(directory, name), 'utf8'));
  assert.deepEqual(restore(), manifest);
  assert.deepEqual([manifestName, csvName].map(name => readFileSync(join(directory, name), 'utf8')), original);
  writeFileSync(join(directory, csvName), `${original[1]}conflict\n`);
  assert.throws(() => restore());
  assert.equal(readFileSync(join(directory, manifestName), 'utf8'), original[0]);
});

test('restoration recovers a missing CSV from the durable manifest but refuses a CSV without its manifest', t => {
  const { directory, manifest, restore } = bundle(t);
  const json = readFileSync(join(directory, manifestName), 'utf8');
  const csv = readFileSync(join(directory, csvName), 'utf8');
  rmSync(join(directory, csvName));
  assert.deepEqual(restore(), manifest);
  assert.equal(readFileSync(join(directory, manifestName), 'utf8'), json);
  assert.equal(readFileSync(join(directory, csvName), 'utf8'), csv);
  rmSync(join(directory, manifestName));
  assert.throws(() => restore());
  assert.equal(existsSync(join(directory, manifestName)), false);
  assert.equal(readFileSync(join(directory, csvName), 'utf8'), csv);
});

test('private bundles refuse public, unignored, and tracked paths', t => {
  const { root, directory, restore } = bundle(t);
  assert.throws(() => restore(join(root, 'public')));
  assert.throws(() => restore(join(root, '.operations')));
  writeFileSync(join(root, '.gitignore'), '');
  assert.throws(() => restore());
  writeFileSync(join(root, '.gitignore'), '.operations/\n');
  restore();
  execFileSync('git', ['add', '-f', '--', join(directory, manifestName)], { cwd: root });
  assert.throws(() => restore());
});

test('private bundles reject insecure directory and file permissions without repairing them silently', t => {
  const { directory, restore } = bundle(t);
  for (const [path, invalid, valid] of [
    [directory, 0o755, 0o700], [join(directory, manifestName), 0o644, 0o600], [join(directory, csvName), 0o644, 0o600],
  ] as const) {
    chmodSync(path, invalid);
    assert.throws(() => restore());
    assert.equal(statSync(path).mode & 0o777, invalid);
    chmodSync(path, valid);
  }
});

test('private bundles reject symlinked directories and either symlinked artifact', t => {
  const { root, directory, restore } = bundle(t);
  const shortcut = join(root, '.operations', 'shortcut');
  symlinkSync(directory, shortcut);
  assert.throws(() => restore(shortcut));
  for (const name of [manifestName, csvName]) {
    const filename = join(directory, name);
    const bytes = readFileSync(filename);
    const target = join(root, `${name}.target`);
    writeFileSync(target, bytes, { mode: 0o600 });
    rmSync(filename);
    symlinkSync(target, filename);
    assert.throws(() => restore());
    assert.deepEqual(readFileSync(target), bytes);
    rmSync(filename);
    writeFileSync(filename, bytes, { mode: 0o600 });
  }
  const other = bundle(t);
  rmSync(join(other.root, '.operations'), { recursive: true });
  const target = join(other.root, 'outside');
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, join(other.root, '.operations'));
  assert.throws(() => other.restore());
});

test('malformed manifests, duplicate codes, incorrect scope, and noncanonical URLs are rejected', t => {
  const { directory, manifest, restore } = bundle(t);
  const changes: Array<(value: Manifest) => void> = [
    value => { Object.assign(value, { chainId: 11155111 }); },
    value => { Object.assign(value, { collectionKey: 'other' }); },
    value => { Object.assign(value, { contractAddress: `0x${'12'.repeat(20)}` }); },
    value => { value.batchId = '00000000-0000-0000-0000-000000000000'; },
    value => { value.createdAtMs = -1; },
    value => { value.links.pop(); },
    value => { value.links[0].tokenId = 2; },
    value => { value.links[0].code = 'A' + value.links[0].code.slice(1); },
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
    assert.throws(() => restore());
  }
  writeFileSync(join(directory, manifestName), '{');
  assert.throws(() => restore());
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

test('bound credential storage enforces strict scope, hashes, token range, timestamps, and references', t => {
  const { manifest } = bundle(t);
  const db = createOpsTestDatabase();
  t.after(() => db.close());
  const contract = '0x' + '34'.repeat(20);
  db.prepare("INSERT INTO dmx_mainnet_claim_batches VALUES (?,1,'dmx-mainnet-v1','bound',?,777,?,?,?,?)")
    .run(manifest.batchId, contract, mainnetCredentialFingerprint(manifest), manifest.createdAtMs, manifest.createdAtMs, manifest.createdAtMs);
  const columns = db.prepare('PRAGMA table_info(dmx_mainnet_bound_claim_codes)').all().map(row => row.name);
  assert.deepEqual(columns, ['batch_id', 'chain_id', 'contract_address', 'token_id', 'code_hash', 'created_at_ms', 'revoked_at_ms']);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name='dmx_mainnet_bound_claim_codes'").get()?.strict, 1);
  const reference = db.prepare('PRAGMA foreign_key_list(dmx_mainnet_bound_claim_codes)').get();
  assert.equal(reference?.table, 'dmx_mainnet_claim_batches');
  assert.equal(reference?.on_delete, 'NO ACTION');
  const row = [manifest.batchId, 1, contract, 1, 'a'.repeat(64), manifest.createdAtMs, null] as const;
  const insert = db.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const [index, invalid] of [[0, randomUUID()], [1, 11155111], [2, '0x' + '0'.repeat(40)],
    [2, '0x' + 'AB'.repeat(20)], [3, 0], [3, 778], [4, 'a'.repeat(63)], [4, 'A'.repeat(64)], [5, -1],
    [6, manifest.createdAtMs - 1]] as const) {
    const values = [...row];
    values[index] = invalid;
    assert.throws(() => insert.run(...values));
  }
  insert.run(...row);
  assert.throws(() => insert.run(manifest.batchId, 1, contract, 2, 'a'.repeat(64), manifest.createdAtMs, null));
});
