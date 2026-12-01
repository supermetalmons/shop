import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fenceSql } from './credentials.mjs';
import { collection, ids, root } from './sepolia.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(resolve(root, 'cloud/workers/api/ops-migrations/0014_tarot_claim_codes.sql'), 'utf8'));
  db.exec('CREATE TABLE dmx_retired_sepolia_deployments(chain_id INTEGER,contract_address TEXT)');
  const insert = db.prepare('INSERT INTO tarot_claim_codes VALUES (11155111,?,?,?,1,NULL)');
  for (let id = 1; id <= 777; id++) {
    for (const address of [collection, '0x' + 'a'.repeat(40)]) insert.run(address, id, id.toString(16).padStart(64, '0'));
  }
  return db;
}

test('fencing revokes only the selected active Sepolia IDs and preserves the first timestamp on retry', () => {
  const db = fixture();
  db.exec(fenceSql(100));
  db.exec(fenceSql(200));
  const rows = db.prepare('SELECT * FROM tarot_claim_codes WHERE revoked_at_ms IS NOT NULL ORDER BY token_id').all();
  assert.deepEqual(rows.map(row => row.token_id), ids);
  assert.ok(rows.every(row => row.contract_address === collection && row.revoked_at_ms === 100));
  db.close();
});

test('the fence leaves retired or unexpected scopes untouched', () => {
  for (const retired of [false, true]) {
    const db = fixture();
    if (retired) db.prepare('INSERT INTO dmx_retired_sepolia_deployments VALUES(11155111,?)').run(collection);
    else db.prepare('UPDATE tarot_claim_codes SET revoked_at_ms=9 WHERE contract_address=? AND token_id=1').run(collection);
    db.exec(fenceSql(100));
    assert.equal(db.prepare('SELECT count(*) AS n FROM tarot_claim_codes WHERE revoked_at_ms=100').get().n, 0);
    db.close();
  }
});
