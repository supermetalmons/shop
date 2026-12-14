import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { assertExistingTarotCredentialPin, assertTarotCredentialPin, createTarotClaimLinks, loadTarotClaimLinks,
  provisionTarotCredentials, recordVerifiedTarotCredentials, TAROT_CREDENTIAL_PIN_PATH, tarotCredentialPin, tarotCredentialSql,
  tarotCredentials, verifyTarotCredentials, type TarotClaimLinks } from '../scripts/tarot/claimLinks.ts';
import { runTarotOperations } from '../scripts/tarot/cli.ts';
import { verifyTarotMedia } from '../scripts/tarot/media.ts';
import { tarotCodeHashInput } from '../shared/ethereum/tarot.ts';
import { DMX_SEPOLIA_SALE_REVOKED_AT_MS } from '../shared/ethereum/dmxSepoliaClaimFence.ts';
import sepoliaSale from '../releases/dmx-sale-sepolia-v1/deployment.json' with { type: 'json' };
import reservedIds from '../releases/dmx-sale-sepolia-v1/reserved-ids.json' with { type: 'json' };

const contract = `0x${'12'.repeat(20)}`;

test('private links are unique, resumable, scoped, and protected by filesystem permissions', t => {
  const root = mkdtempSync(join(tmpdir(), 'tarot-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, '.operations', 'tarot');
  const manifest = createTarotClaimLinks(directory, contract, root);
  assert.equal(manifest.links.length, 777);
  assert.equal(new Set(manifest.links.map(link => link.code)).size, 777);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(join(directory, 'claim-links.private.json')).mode & 0o777, 0o600);
  assert.deepEqual(createTarotClaimLinks(directory, contract, root), manifest);
  assert.deepEqual(loadTarotClaimLinks(directory, root), manifest);
  const credentials = tarotCredentials(manifest);
  assert.equal(credentials[0].codeHash, createHash('sha256').update(tarotCodeHashInput({
    chainId: manifest.chainId, contractAddress: contract, tokenId: 1, code: manifest.links[0].code,
  })).digest('hex'));
  const sql = tarotCredentialSql(manifest);
  for (const link of manifest.links) {
    const url = new URL(link.url);
    assert.equal(url.origin, 'https://mons.shop');
    assert.equal(url.pathname, '/nfc');
    assert.equal(url.searchParams.get('tokenId'), String(link.tokenId));
    assert.equal(url.searchParams.get('testnet'), 'true');
    assert.equal(url.searchParams.get('code'), link.code);
    assert.ok(!sql.includes(link.code));
  }
  assert.throws(() => createTarotClaimLinks(directory, `0x${'23'.repeat(20)}`, root), /another deployment/);
  assert.throws(() => createTarotClaimLinks(join(root, 'public'), contract, root), /beneath .operations/);
  const shortcut = join(root, '.operations', 'shortcut');
  symlinkSync(directory, shortcut);
  assert.throws(() => createTarotClaimLinks(shortcut, contract, root), /0700/);
  const tampered = structuredClone(manifest);
  tampered.links[1] = { ...tampered.links[0], tokenId: 2 };
  assert.throws(() => tarotCredentials(tampered), /Invalid private/);
});

test('credential provisioning resumes, stores hashes only, and refuses mismatched or revoked rows', t => {
  const root = mkdtempSync(join(tmpdir(), 'tarot-db-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = createTarotClaimLinks(join(root, '.operations', 'tarot'), contract, root);
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(readFileSync(new URL('../cloud/workers/api/ops-migrations/0014_tarot_claim_codes.sql', import.meta.url), 'utf8'));
  const rows = () => database.prepare('SELECT * FROM tarot_claim_codes ORDER BY token_id').all();
  assert.throws(() => verifyTarotCredentials(manifest, rows(), true), /incomplete/);
  verifyTarotCredentials(manifest, rows(), false);
  database.exec(tarotCredentialSql(manifest));
  database.exec(tarotCredentialSql(manifest));
  verifyTarotCredentials(manifest, rows(), true);
  database.exec('UPDATE tarot_claim_codes SET code_hash=lower(hex(randomblob(32))) WHERE token_id=1');
  assert.throws(() => verifyTarotCredentials(manifest, rows(), false), /conflict/);
  assert.throws(() => database.exec(tarotCredentialSql(manifest)), /NOT NULL/);
  database.prepare('UPDATE tarot_claim_codes SET code_hash=? WHERE token_id=1').run(tarotCredentials(manifest)[0].codeHash);
  database.exec('UPDATE tarot_claim_codes SET revoked_at_ms=created_at_ms WHERE token_id=777');
  assert.throws(() => verifyTarotCredentials(manifest, rows(), true), /conflict/);
  assert.throws(() => database.exec(tarotCredentialSql(manifest)), /NOT NULL/);
});

function paidCredentialFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tarot-paid-provision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  for (const name of ['0014_tarot_claim_codes.sql', '0017_dmx_sepolia_retirement.sql', '0018_dmx_paid_claim_activations.sql']) {
    database.exec(readFileSync(new URL(`../cloud/workers/api/ops-migrations/${name}`, import.meta.url), 'utf8'));
  }
  const manifest: TarotClaimLinks = {version: 1, chainId: 11155111, contractAddress: sepoliaSale.collection, createdAtMs: 1,
    links: Array.from({length: 777}, (_, index) => {
      const tokenId = index + 1;
      const code = `00000000-0000-4000-8000-${String(tokenId).padStart(12, '0')}`;
      return {tokenId, code, url: `https://mons.shop/nfc?code=${code}&tokenId=${tokenId}&testnet=true`};
    })};
  database.exec(tarotCredentialSql(manifest));
  const paidId = reservedIds[0];
  const missingId = paidId === 777 ? 776 : 777;
  const controller = `0x${'22'.repeat(20)}`;
  const order = `0x${'33'.repeat(32)}`;
  database.prepare('INSERT INTO dmx_paid_claim_allocations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    11155111, manifest.contractAddress, controller, order, 'cs_test_provision', 1, JSON.stringify([paidId]),
    `0x${'44'.repeat(32)}`, 1, `0x${'55'.repeat(32)}`, 1, DMX_SEPOLIA_SALE_REVOKED_AT_MS + 1);
  database.prepare('INSERT INTO dmx_paid_claim_activations VALUES (?,?,?,?,?,?,?,?,?)').run(
    11155111, manifest.contractAddress, paidId, controller, order, 0,
    tarotCredentials(manifest)[paidId - 1].codeHash, 1, DMX_SEPOLIA_SALE_REVOKED_AT_MS);
  const credential = (tokenId: number) => database.prepare('SELECT * FROM tarot_claim_codes WHERE token_id=?').get(tokenId);
  const missing = credential(missingId)!;
  database.prepare('DELETE FROM tarot_claim_codes WHERE token_id=?').run(missingId);
  const writes: string[] = [];
  const adapter = {query: (sql: string) => database.prepare(sql).all(), executeCommand: (sql: string) => {
    writes.push(sql);
    database.exec(sql);
  }};
  return {root, database, manifest, adapter, paidId, missingId, missing, credential, writes};
}

test('partial provisioning restores a missing credential and preserves paid activations on retry', t => {
  const f = paidCredentialFixture(t);
  const before = f.adapter.query('SELECT * FROM tarot_claim_codes ORDER BY token_id');
  const activations = f.adapter.query('SELECT * FROM dmx_paid_claim_activations');
  const rows = provisionTarotCredentials(f.manifest, f.adapter, f.root);
  assert.equal(rows.length, 777);
  assert.equal(rows.find(row => row.token_id === f.paidId)?.paid_allocation_valid, 1);
  assert.deepEqual(f.credential(f.missingId), f.missing);
  assert.deepEqual(f.adapter.query('SELECT * FROM tarot_claim_codes ORDER BY token_id')
    .filter(row => row.token_id !== f.missingId), before);
  assert.deepEqual(f.adapter.query('SELECT * FROM dmx_paid_claim_activations'), activations);
  const writeCount = f.writes.length;
  assert.deepEqual(provisionTarotCredentials(f.manifest, f.adapter, f.root), rows);
  assert.equal(f.writes.length, writeCount);
});

test('partial provisioning rejects a conflicting credential inserted after validation', t => {
  const f = paidCredentialFixture(t);
  const execute = f.adapter.executeCommand;
  f.adapter.executeCommand = sql => {
    f.database.prepare('INSERT INTO tarot_claim_codes VALUES (?,?,?,?,?,?)').run(
      11155111, f.manifest.contractAddress, f.missingId, 'f'.repeat(64), 1, f.missing.revoked_at_ms);
    execute(sql);
  };
  assert.throws(() => provisionTarotCredentials(f.manifest, f.adapter, f.root), /NOT NULL/);
  assert.equal(f.credential(f.missingId)?.code_hash, 'f'.repeat(64));
  assert.equal(f.credential(f.paidId)?.revoked_at_ms, null);
});

test('partial provisioning detects an existing credential changed after validation', t => {
  const f = paidCredentialFixture(t);
  const execute = f.adapter.executeCommand;
  f.adapter.executeCommand = sql => {
    f.database.prepare('UPDATE tarot_claim_codes SET code_hash=? WHERE token_id=?').run('f'.repeat(64), f.paidId);
    execute(sql);
  };
  assert.throws(() => provisionTarotCredentials(f.manifest, f.adapter, f.root), /conflict/);
  assert.equal(f.credential(f.paidId)?.code_hash, 'f'.repeat(64));
});

test('credential pins require complete verification and cannot be replaced by another same-contract manifest', t => {
  const root = mkdtempSync(join(tmpdir(), 'tarot-credential-pin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = createTarotClaimLinks(join(root, '.operations', 'original'), contract, root);
  const alternate = createTarotClaimLinks(join(root, '.operations', 'alternate'), contract, root);
  const rowsFor = (value: typeof manifest) => tarotCredentials(value).map(row => ({
    chain_id: value.chainId, contract_address: value.contractAddress, token_id: row.tokenId,
    code_hash: row.codeHash, created_at_ms: value.createdAtMs, revoked_at_ms: null,
  }));
  const rows = rowsFor(manifest);
  const filename = join(root, TAROT_CREDENTIAL_PIN_PATH);
  assert.throws(() => recordVerifiedTarotCredentials(manifest, rows.slice(1), root), /incomplete/);
  assert.throws(() => recordVerifiedTarotCredentials(manifest, rowsFor(alternate), root), /conflict/);
  assert.throws(() => recordVerifiedTarotCredentials(manifest,
    rows.map((row, index) => index === 0 ? { ...row, revoked_at_ms: manifest.createdAtMs } : row), root), /conflict/);
  assert.equal(existsSync(filename), false);
  recordVerifiedTarotCredentials(manifest, rows, root);
  const original = readFileSync(filename, 'utf8');
  const pin = JSON.parse(original);
  assertTarotCredentialPin(manifest, pin);
  assert.equal(pin.credentialCount, 777);
  assert.equal(manifest.links.some(link => original.includes(link.code)), false);
  assert.equal(rows.some(row => original.includes(row.code_hash)), false);
  recordVerifiedTarotCredentials(manifest, rows, root);
  assert.equal(readFileSync(filename, 'utf8'), original);
  assert.throws(() => assertExistingTarotCredentialPin(alternate, root), /verified credential set/);
  assert.throws(() => recordVerifiedTarotCredentials(alternate, rowsFor(alternate), root), /verified credential set/);
  assert.equal(readFileSync(filename, 'utf8'), original);
  assert.deepEqual(tarotCredentialPin({ ...manifest, createdAtMs: manifest.createdAtMs + 1 }), tarotCredentialPin(manifest));
  assert.notEqual(tarotCredentialPin({ ...manifest, contractAddress: `0x${'23'.repeat(20)}` }).credentialSetSha256,
    pin.credentialSetSha256);
});

test('media verification checks DMX metadata PNGs and claim-page WebPs without publishing metadata', async () => {
  const media: string[] = [];
  const result = await verifyTarotMedia(async (input, init) => {
    assert.equal(init?.method, 'HEAD');
    assert.equal(init?.redirect, 'error');
    media.push(String(input));
    return new Response(null, { headers: {
      'content-type': String(input).endsWith('.png') ? 'image/png' : 'image/webp', 'content-length': '100',
    } });
  });
  assert.deepEqual(result, { verified: true, artworkCount: 3972 });
  assert.equal(media.length, 3972);
  assert.equal(new Set(media).size, 3972);
  assert.ok(media.includes('https://cdn.lil.org/nft/dmx/holo.webp'));
  for (const [kind, extension, count] of [
    ['cards', 'png', 777], ['receipts', 'png', 777], ['receipts', 'webp', 777],
    ['clean', 'webp', 777], ['heroes', 'webp', 777], ['layers', 'webp', 86],
  ] as const) {
    const prefix = `https://cdn.lil.org/nft/dmx/${kind}/`;
    const urls = media.filter(url => url.startsWith(prefix) && url.endsWith(`.${extension}`));
    assert.deepEqual(new Set(urls), new Set(Array.from({ length: count }, (_, index) => `${prefix}${index + 1}.${extension}`)));
  }
  const invalidResponses: ResponseInit[] = [
    { status: 404 },
    { headers: { 'content-type': 'text/html', 'content-length': '100' } },
    { headers: { 'content-type': 'image/png', 'content-length': '0' } },
    { headers: { 'content-type': 'image/png' } },
  ];
  for (const response of invalidResponses) {
    await assert.rejects(() => verifyTarotMedia(async () => new Response(null, response)), /media unavailable/);
  }
  for (const contentType of ['image/png', 'image/webp']) {
    await assert.rejects(() => verifyTarotMedia(async () => new Response(null, {
      headers: { 'content-type': contentType, 'content-length': '100' },
    })), /media unavailable/);
  }
});

for (const file of ['layers/86.webp', 'heroes/777.webp', 'holo.webp']) {
  test(`media verification rejects a missing ${file}`, async () => {
    const missingUrl = `https://cdn.lil.org/nft/dmx/${file}`;
    await assert.rejects(() => verifyTarotMedia(async input => new Response(null, {
      status: String(input) === missingUrl ? 404 : 200,
      headers: {
        'content-type': String(input).endsWith('.png') ? 'image/png' : 'image/webp', 'content-length': '100',
      },
    })), { message: `Tarot media unavailable: ${missingUrl}` });
  });
}

test('the CLI rejects removed publisher commands and requires explicit rebind evidence before accessing credentials', async () => {
  for (const command of ['metadata', 'publish', 'verify-public']) await assert.rejects(runTarotOperations([command]), /Use verify-media/);
  for (const args of [['rebind'], ['rebind', '--source-directory', 'unused'],
    ['rebind', '--source-directory', 'unused', '--source-pin', 'unused']]) {
    await assert.rejects(runTarotOperations(args), /rebind requires/);
  }
  await assert.rejects(runTarotOperations(['links', '--source-pin', 'unused']), /only allowed for rebind/);
  await assert.rejects(runTarotOperations(['verify-media', '--directory', 'unused']), /does not accept/);
  assert.equal(TAROT_CREDENTIAL_PIN_PATH, 'releases/dmx-sepolia-v3/credential-set.json');
});
