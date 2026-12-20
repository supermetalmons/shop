import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CARD_NFT_2_MAX_CARD_ID } from '../../../../shared/cardNft2AssetCore.ts';
import {
  CARD_NFT_2_AS_GOOD_AS_SUPER_RARE_CARD_ID_SET, CARD_NFT_2_COMMON_CARD_ID_SET,
} from '../../../../shared/cardNft2RevealIds.ts';
import { commerceKeys } from '../src/commerceRepository.ts';
import {
  createCommerceD1Harness, initializeCommerceInventory, seedCommerceDocuments, type CommerceDocumentSeed,
} from './commerceD1Harness.ts';

const cards = { dropId: 'cards', dropFamily: 'card_nft_2', itemsPerBox: 3, maxDudeId: CARD_NFT_2_MAX_CARD_ID };

function marker(id: number, generation?: string): CommerceDocumentSeed {
  return {
    key: commerceKeys.dudeAssignment(cards.dropId, String(id)),
    data: { dudeId: id, boxAssetId: 'box', ...(generation ? { inventoryGeneration: generation } : {}) },
  };
}

test('the sampling migration preserves populated inventory, legacy markers, holes and reordered positions', t => {
  const harness = createCommerceD1Harness({ documentPartialIndexesMigration: false });
  const { database } = harness;
  t.after(() => database.close());
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0054_commerce_document_partial_indexes.sql', 'utf8'));
  seedCommerceDocuments(harness, [marker(2)]);
  const generation = initializeCommerceInventory(harness, { ...cards, available: [4, 2, 3, 1] });
  seedCommerceDocuments(harness, [marker(3, generation)]);
  initializeCommerceInventory(harness, { ...cards, dropId: 'empty', available: [] });
  const source = () => ['commerce_inventory_drops', 'commerce_available_dudes', 'commerce_documents', 'commerce_authority_control']
    .map(table => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = source();
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0055_inventory_sampling.sql', 'utf8'));
  assert.deepEqual(source(), before);
  assert.deepEqual(database.prepare('SELECT * FROM commerce_inventory_sampling ORDER BY drop_id').all().map(row => ({ ...row })), [
    { drop_id: 'cards', available_count: 2, assigned_count: 2 },
    { drop_id: 'empty', available_count: 0, assigned_count: 0 },
  ]);
  assert.deepEqual(database.prepare('SELECT drop_id, word, available, mapped FROM commerce_inventory_words')
    .all().map(row => ({ ...row })), [{ drop_id: 'cards', word: 0, available: 9, mapped: 9 }]);
  seedCommerceDocuments(harness, [marker(1, generation), marker(4, generation)]);
  assert.equal(database.prepare('SELECT * FROM commerce_inventory_words').get(), undefined);
  assert.deepEqual({ ...database.prepare("SELECT * FROM commerce_inventory_sampling WHERE drop_id = 'cards'").get() },
    { drop_id: 'cards', available_count: 0, assigned_count: 4 });
});

test('sampling assigns every card to the shared rarity bucket at its actual pool position', t => {
  const harness = createCommerceD1Harness();
  const { database } = harness;
  t.after(() => database.close());
  const available = Array.from({ length: cards.maxDudeId }, (_, index) => cards.maxDudeId - index);
  initializeCommerceInventory(harness, { ...cards, available });
  const words = database.prepare('SELECT * FROM commerce_inventory_words ORDER BY word').all();
  assert.equal(words.length, Math.ceil(available.length / 32));
  for (const [position, id] of available.entries()) {
    const word = words[Math.floor(position / 32)];
    const bit = 1 << (position % 32);
    assert.ok(Number(word.available) & bit);
    assert.equal(Boolean(Number(word.rare) & bit), CARD_NFT_2_AS_GOOD_AS_SUPER_RARE_CARD_ID_SET.has(id), `rare ${id}`);
    assert.equal(Boolean(Number(word.common) & bit), CARD_NFT_2_COMMON_CARD_ID_SET.has(id), `common ${id}`);
    assert.equal(Boolean(Number(word.mapped) & bit), id !== position + 1);
  }
});

test('manifest marker identities reject duplicate fields and numerically equal JSON type changes', t => {
  const harness = createCommerceD1Harness();
  const { database } = harness;
  t.after(() => database.close());
  initializeCommerceInventory(harness, { ...cards, available: [] });
  const generation = crypto.randomUUID();
  const lease = crypto.randomUUID();
  database.exec(`INSERT INTO commerce_authority_control_lease VALUES
      (1, '${lease}', unixepoch() * 1000, unixepoch() * 1000 + 60000);
    INSERT INTO commerce_inventory_initializations (
      drop_id, generation, lease_token, authority_revision, manifest_sha256, catalog_sha256, preorder_snapshot_sha256,
      source_preorder_id, source_cluster, source_collection, drop_family, items_per_box, pack_count, max_dude_id,
      excluded_card_ids_json, eligible_card_ids_json, created_at_ms
    ) SELECT 'manifest', '${generation}', '${lease}', revision, '${'a'.repeat(64)}', '${'b'.repeat(64)}', '${'c'.repeat(64)}',
      'preorder', 'devnet', '${'1'.repeat(32)}', 'mi_note_cards', 2, 1, 2, '[]', '[1,2]', unixepoch() * 1000
    FROM commerce_authority_control`);
  const insert = database.prepare(`INSERT INTO commerce_documents (
    document_path, document_kind, drop_id, document_id, document_json, version, create_time, update_time
  ) VALUES ('drops/manifest/dudeAssignments/1', 'dude_assignment', 'manifest', '1', ?, 1, 'time', 'time')`);
  const update = database.prepare("UPDATE commerce_documents SET document_json = ?, version = version + 1 WHERE drop_id = 'manifest'");
  const json = (id: string) => `{"boxAssetId":"box","inventoryGeneration":"${generation}","dudeId":${id}}`;
  assert.throws(() => insert.run(json('1,"dudeId":2')), /ambiguous/);
  assert.throws(() => insert.run(json('1,"boxAssetId":"other"')), /ambiguous/);
  insert.run(json('1'));
  for (const value of ['true', '1.0', '1,"dudeId":2', '1,"inventoryGeneration":"wrong"']) {
    assert.throws(() => update.run(json(value)), /immutable/);
  }
  update.run(json('1,"otherField":1'));
  assert.deepEqual({ ...database.prepare("SELECT * FROM commerce_inventory_sampling WHERE drop_id = 'manifest'").get() },
    { drop_id: 'manifest', available_count: 1, assigned_count: 1 });
});

test('sampling guards reject direct edits, roll back failed claims and follow paused maintenance and cascades', t => {
  const harness = createCommerceD1Harness();
  const { database } = harness;
  t.after(() => database.close());
  const generation = initializeCommerceInventory(harness, { ...cards, dropFamily: 'clear_cards', maxDudeId: 33 });
  const header = () => ({ ...database.prepare('SELECT available_count, assigned_count FROM commerce_inventory_sampling').get() });
  const masks = () => database.prepare('SELECT available FROM commerce_inventory_words ORDER BY word').all().map(row => row.available);
  for (const sql of [
    'DELETE FROM commerce_inventory_sampling',
    'UPDATE commerce_inventory_sampling SET assigned_count = 1',
    'UPDATE commerce_inventory_sampling SET available_count = 0',
    "INSERT OR REPLACE INTO commerce_inventory_sampling VALUES ('cards', 1, 0)",
    'DELETE FROM commerce_inventory_words',
    'UPDATE commerce_inventory_words SET available = available - 1',
    'UPDATE commerce_inventory_words SET rare = available',
    "INSERT OR REPLACE INTO commerce_inventory_words VALUES ('cards', 0, 1, 1, 0, 0)",
  ]) assert.throws(() => database.exec(sql), /commerce inventory/);
  assert.throws(() => seedCommerceDocuments(harness, [marker(32, generation), marker(33, crypto.randomUUID())]), /transaction conflict/);
  assert.deepEqual(masks(), [0xffff_ffff, 1]);
  assert.deepEqual(header(), { available_count: 33, assigned_count: 0 });
  seedCommerceDocuments(harness, [marker(32, generation), marker(33, generation)]);
  assert.deepEqual(masks(), [0x7fff_ffff]);
  assert.deepEqual(header(), { available_count: 31, assigned_count: 2 });
  database.exec(`INSERT INTO commerce_authority_control_lease VALUES
      (1, '${crypto.randomUUID()}', unixepoch() * 1000, unixepoch() * 1000 + 60000);
    UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
      paused_at_ms = NULL, updated_at_ms = unixepoch() * 1000;
    UPDATE commerce_authority_control SET paused_at_ms = unixepoch() * 1000, updated_at_ms = unixepoch() * 1000;
    DELETE FROM commerce_documents WHERE document_kind = 'dude_assignment';
    DELETE FROM commerce_available_dudes WHERE dude_id = 1`);
  assert.deepEqual(masks(), [0x7fff_fffe]);
  assert.deepEqual(header(), { available_count: 30, assigned_count: 0 });
  database.exec('DELETE FROM commerce_inventory_drops');
  assert.deepEqual(masks(), []);
  assert.deepEqual(header(), {});
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});
