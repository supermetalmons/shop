import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { createCommerceD1Harness, type CommerceD1Harness } from './commerceD1Harness.ts';

const CONTRACT = `0x${'11'.repeat(20)}`;
const HASH = `0x${'22'.repeat(32)}`;
const BLOCK_HASH = `0x${'33'.repeat(32)}`;
const CLAIM_ID = `0x${'44'.repeat(32)}`;
const redemption = { kind: 'dmx_redemption', chainId: 11155111, contractAddress: CONTRACT, id: '42',
  status: 'confirmed', transactionHash: HASH, blockNumber: 100, blockHash: BLOCK_HASH, updatedAtMs: 1000 };
const delivery = { ...redemption, kind: 'delivery', chainId: 31337 };
const claim = { ...delivery, kind: 'claim', id: '2000001', orderId: 42, claimId: CLAIM_ID, status: 'claimed' };
const prepared = { ...redemption, id: '43', status: 'prepared', transactionHash: null,
  blockNumber: null, blockHash: null };

function fixture(t: TestContext, migrated = false): CommerceD1Harness {
  const harness = createCommerceD1Harness({ dmxRedemptionStateLookupMigration: migrated });
  t.after(() => harness.database.close());
  const { database } = harness;
  database.prepare(`INSERT INTO dmx_redemptions
    (chain_id, contract_address, order_id, request_id, wallet, address_id, address_json, token_ids_json,
      deadline, created_block, next_block, status, created_at_ms, updated_at_ms)
    VALUES (11155111, ?, 42, 'confirmed-request', 'wallet', 'address', '{}', '["2"]',
      2000, 90, 90, 'prepared', 1000, 1000),
      (11155111, ?, 43, 'prepared-request', 'wallet', 'address', '{}', '["3"]',
      2000, 90, 90, 'prepared', 1000, 1000)`).run(CONTRACT, CONTRACT);
  database.prepare(`UPDATE dmx_redemptions SET status = 'confirmed', transaction_hash = ?,
    block_number = 100, block_hash = ? WHERE order_id = 42`).run(HASH, BLOCK_HASH);
  database.prepare(`UPDATE ethereum_111k_control SET paused = 0, revision = revision + 1,
    paused_at_ms = NULL, chain_id = 31337, contract_address = ?, updated_at_ms = 1000 WHERE singleton = 1`)
    .run(CONTRACT);
  database.prepare(`INSERT INTO ethereum_delivery_quotes
    (chain_id, contract_address, order_id, request_id, wallet, address_id, address_json, token_ids_json,
      items_json, fee_wei, deadline, status, transaction_hash, block_number, block_hash, created_at_ms, updated_at_ms, config_id)
    VALUES (31337, ?, 42, 'request', 'wallet', 'address', '{}', '[]', '[]', '0', 2000,
      'confirmed', ?, 100, ?, 1000, 1000, 1)`).run(CONTRACT, HASH, BLOCK_HASH);
  database.prepare(`INSERT INTO ethereum_crate_claims
    (chain_id, contract_address, receipt_id, crate_id, order_id, code_hash, code, claim_id, status,
      transaction_hash, block_number, block_hash, updated_at_ms)
    VALUES (31337, ?, '2000001', 1, 42, 'code-hash', 'code', ?, 'claimed', ?, 100, ?, 1000)`)
    .run(CONTRACT, CLAIM_ID, HASH, BLOCK_HASH);
  return harness;
}

function checkExpectations(harness: CommerceD1Harness, expectations: readonly Record<string, unknown>[]): void {
  const guardId = crypto.randomUUID();
  harness.database.prepare(`INSERT INTO commerce_commit_guards
    (guard_id, expectations_json, expected_documents_revision, created_at_ms, ethereum_state_expectations_json)
    VALUES (?, '[]', NULL, 2000, ?)`).run(guardId, JSON.stringify(expectations));
  harness.database.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').run(guardId);
}

test('DMX state lookup migration preserves populated sources and every Ethereum state guard', t => {
  const harness = fixture(t);
  const tables = ['dmx_redemptions', 'dmx_redemption_cards', 'ethereum_delivery_quotes', 'ethereum_crate_claims'];
  const rows = tables.map(table => harness.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const indexes = harness.database.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' ORDER BY name").all();
  checkExpectations(harness, [redemption, prepared, delivery, claim]);
  harness.database.exec(readFileSync('cloud/workers/api/commerce-migrations/0051_dmx_redemption_state_lookup.sql', 'utf8'));
  assert.deepEqual(tables.map(table => harness.database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()), rows);
  assert.deepEqual(harness.database.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' ORDER BY name").all(), indexes);
  checkExpectations(harness, [redemption, prepared, delivery, claim]);
  for (const expectation of [redemption, delivery, claim]) {
    const patches = [
      { chainId: 1 }, { contractAddress: `0x${'55'.repeat(20)}` }, { id: '99' }, { status: 'pending' },
      { transactionHash: `0x${'66'.repeat(32)}` }, { blockNumber: 101 },
      { blockHash: `0x${'77'.repeat(32)}` }, { updatedAtMs: 999 },
      { transactionHash: null }, { blockNumber: null }, { blockHash: null },
    ];
    for (const patch of patches) {
      assert.throws(() => checkExpectations(harness, [{ ...expectation, ...patch }]),
        /ethereum state changed/, `${expectation.kind}: ${JSON.stringify(patch)}`);
    }
  }
  for (const patch of [{ orderId: 43 }, { claimId: `0x${'88'.repeat(32)}` }]) {
    assert.throws(() => checkExpectations(harness, [{ ...claim, ...patch }]), /ethereum state changed/);
  }
  for (const id of ['042', '42.0', '4.2e1', '42suffix', '+42', ' 42', '42 ']) {
    for (const expectation of [redemption, delivery]) {
      assert.throws(() => checkExpectations(harness, [{ ...expectation, id }]), /ethereum state changed/);
    }
  }
  for (const patch of [
    { kind: 'unknown' }, { chainId: '11155111' }, { contractAddress: null }, { id: 42 },
    { status: null }, { transactionHash: 1 }, { blockNumber: '100' }, { blockHash: 1 }, { updatedAtMs: '1000' },
  ]) {
    assert.throws(() => checkExpectations(harness, [{ ...redemption, ...patch }]), /ethereum state changed/);
  }
  for (const field of ['transactionHash', 'blockNumber', 'blockHash']) {
    const missing: Record<string, unknown> = { ...prepared };
    delete missing[field];
    assert.throws(() => checkExpectations(harness, [missing]), /ethereum state changed/);
  }
  harness.database.prepare('UPDATE dmx_redemptions SET updated_at_ms = 1001 WHERE order_id = 42').run();
  assert.throws(() => checkExpectations(harness, [redemption]), /ethereum state changed/);
  checkExpectations(harness, [{ ...redemption, updatedAtMs: 1001 }, prepared]);
  assert.equal(harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_commit_guards').get()!.count, 0);
});

test('DMX publication guard seeks the existing primary key by chain, contract and order ID', t => {
  const { database } = fixture(t, true);
  const trigger = String(database.prepare(`SELECT sql FROM sqlite_schema
    WHERE type = 'trigger' AND name = 'commerce_commit_guard_ethereum_state_validate'`).get()!.sql);
  const lookup = trigger.match(/WHEN 'dmx_redemption' THEN NOT EXISTS \(([\s\S]*?)\n {8}\)/)?.[1];
  assert.ok(lookup);
  const plan = database.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM json_each(?) AS expectation
    WHERE NOT EXISTS (${lookup})`).all(JSON.stringify([redemption])).map(row => String(row.detail)).join('\n');
  assert.match(plan, /SEARCH redemption USING INDEX sqlite_autoindex_dmx_redemptions_1 \(chain_id=\? AND contract_address=\? AND order_id=\?\)/);
  assert.doesNotMatch(plan, /SCAN redemption/);
});
