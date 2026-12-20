import { readApiHarnessConfig } from '../../../../scripts/shared/workerConfig.ts';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { createTestHarness } from 'wrangler';
import { assignCommerceDudes } from '../src/commerceDudeAssignments.ts';
import { D1CommerceRepository, commerceKeys } from '../src/commerceRepository.ts';
import { DEPLOYMENT_DROPS } from '../../../../shared/deploymentRegistry.ts';
import type { DropInventoryManifest } from '../../../../shared/dropInventoryManifest.ts';
import { assertSingleInventoryDraw, observeInventoryBatches } from './inventoryBatches.ts';

const LEASE = '00000000-0000-4000-8000-000000000036';
const GENERATION = '00000000-0000-4000-8000-000000001036';
const NEW_DROP = 'mi_note_cards_devnet_runtime';
const NOW = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";

async function runtimeServer() {
  const productionConfig = await readApiHarnessConfig();
  const config = {
    ...productionConfig, main: resolve('cloud/workers/api/src/index.ts'), routes: undefined,
  };
  delete config.secrets;
  delete config.services;
  return createTestHarness({ root: resolve('.'), workers: [{ config }] });
}

function initialization(
  db: D1Database,
  revision: number,
  token = LEASE,
  manifest: DropInventoryManifest = { sha256: 'a'.repeat(64), cardIds: [2, 3, 1401, 1430] },
) {
  return db.prepare(`INSERT INTO commerce_inventory_initializations (
    drop_id, generation, lease_token, authority_revision, manifest_sha256, catalog_sha256, preorder_snapshot_sha256,
    source_preorder_id, source_cluster, source_collection, drop_family, items_per_box, pack_count, max_dude_id,
    excluded_card_ids_json, eligible_card_ids_json, created_at_ms, completed_at_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'mi_note_cards_devnet', 'devnet',
    '65JF5n29WqB5Z7YsHQXLAPvgsytHRZDixKzqSq2D1RMv', 'mi_note_cards', 2, ?, 1430, '[]', ?, ${NOW}, NULL)`)
    .bind(NEW_DROP, GENERATION, token, revision, manifest.sha256, 'b'.repeat(64), 'c'.repeat(64),
      manifest.cardIds.length / 2, JSON.stringify(manifest.cardIds));
}

test('D1 atomically initializes new sparse inventory while another drop keeps assigning cards', async () => {
  const server = await runtimeServer();
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('COMMERCE_DB');
    const { COMMERCE_DB: db } = await worker.getEnv();
    await db.batch([
      db.prepare(`INSERT INTO commerce_authority_control_lease VALUES (1, ?, ${NOW}, ${NOW} + 60000)`).bind(LEASE),
      db.prepare(`UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
        paused_at_ms = NULL, updated_at_ms = ${NOW} WHERE authority_state = 'd1'`),
      db.prepare(`UPDATE commerce_authority_control SET paused_at_ms = ${NOW}, updated_at_ms = ${NOW} WHERE paused_at_ms IS NULL`),
      db.prepare(`INSERT INTO commerce_inventory_drops VALUES ('mainnet-live', ?, 0, 'poncho_drifella', 1, 4, ${NOW})`).bind(GENERATION),
      db.prepare("INSERT INTO commerce_available_dudes VALUES ('mainnet-live', 1, 0), ('mainnet-live', 2, 1), ('mainnet-live', 3, 2), ('mainnet-live', 4, 3)"),
      db.prepare("UPDATE commerce_inventory_drops SET ready = 1 WHERE drop_id = 'mainnet-live'"),
      db.prepare("UPDATE commerce_authority_control SET dude_inventory_mode = 'rows'"),
      db.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
        paused_at_ms = NULL, updated_at_ms = ${NOW}`),
    ]);
    const before = await db.prepare('SELECT * FROM commerce_authority_control').first<Record<string, unknown>>();
    const revision = Number(before!.revision);
    await assert.rejects(initialization(db, revision, '00000000-0000-4000-8000-000000000999').run(), /coordination lease/);
    await db.prepare(`CREATE TRIGGER scoped_inventory_test_failure BEFORE INSERT ON commerce_available_dudes
      WHEN NEW.drop_id = '${NEW_DROP}' AND NEW.dude_id = 1430
      BEGIN SELECT RAISE(ABORT, 'injected final-card failure'); END`).run();
    await assert.rejects(initialization(db, revision).run(), /injected final-card failure/);
    for (const table of ['commerce_inventory_initializations', 'commerce_inventory_drops', 'commerce_available_dudes',
      'commerce_inventory_sampling', 'commerce_inventory_words']) {
      assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE drop_id = ?`).bind(NEW_DROP).first<{ count: number }>())!.count, 0);
    }
    await db.prepare('DROP TRIGGER scoped_inventory_test_failure').run();
    await initialization(db, revision).run();
    const inventory = await db.prepare('SELECT * FROM commerce_inventory_drops WHERE drop_id = ?').bind(NEW_DROP).first<Record<string, unknown>>();
    assert.equal(inventory!.ready, 1);
    assert.equal(inventory!.max_dude_id, 1430);
    const initialized = await db.prepare('SELECT completed_at_ms FROM commerce_inventory_initializations WHERE drop_id = ?')
      .bind(NEW_DROP).first<{ completed_at_ms: number }>();
    assert.ok(Number.isSafeInteger(initialized!.completed_at_ms));
    assert.deepEqual(await db.prepare('SELECT * FROM commerce_authority_control').first(), before);

    const repository = new D1CommerceRepository(db);
    const common = { nowMs: 100, randomInt: () => 0, repository, signal: new AbortController().signal, sleep: async () => undefined };
    assert.deepEqual(await assignCommerceDudes({ ...common, dropId: 'mainnet-live', dropFamily: 'poncho_drifella',
      itemsPerBox: 1, maxDudeId: 4, boxAssetId: 'mainnet-box' }), { dudeIds: [1], outcome: 'created' });
    assert.equal((await db.prepare('SELECT authority_state FROM commerce_authority_control').first<{ authority_state: string }>())!.authority_state, 'd1');
    await assert.rejects(db.prepare('DELETE FROM commerce_available_dudes WHERE drop_id = ? AND dude_id = 2').bind(NEW_DROP).run(),
      /removal requires an assignment/);
    await assert.rejects(db.prepare('UPDATE commerce_inventory_initializations SET completed_at_ms = NULL WHERE drop_id = ?').bind(NEW_DROP).run(),
      /immutable/);
    await assert.rejects(db.prepare('INSERT INTO commerce_available_dudes VALUES (?, 1, 4)').bind(NEW_DROP).run(), /maintenance is not ready/);

    const args = { ...common, dropId: NEW_DROP, dropFamily: 'mi_note_cards', itemsPerBox: 2, maxDudeId: 1430,
      inventoryManifest: { sha256: 'a'.repeat(64), cardIds: [2, 3, 1401, 1430] } };
    let snapshotBatches = 0;
    let snapshotRows = 0;
    const observedDb = new Proxy(db, {
      get(target, property) {
        if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch<Record<string, unknown>>(statements);
          snapshotBatches++;
          assert.deepEqual(results.map(result => result.results.length), [1, 1, 4, 1, 0]);
          assert.deepEqual(results[2].results, [2, 3, 1401, 1430].map((dude_id, pool_position) => ({ dude_id, pool_position })));
          snapshotRows += results.reduce((sum, result) => sum + result.results.length, 0);
          return results;
        };
        return Reflect.get(target, property, target);
      },
    });
    const snapshot = await new D1CommerceRepository(observedDb).getDudeInventory(args);
    assert.deepEqual(snapshot, { generation: GENERATION, pool: [2, 3, 1401, 1430] });
    assert.equal(snapshotBatches, 1);
    assert.equal(snapshotRows, 7);
    const first = await assignCommerceDudes({ ...args, boxAssetId: 'devnet-box-1' });
    const second = await assignCommerceDudes({ ...args, boxAssetId: 'devnet-box-2' });
    assert.deepEqual([...first.dudeIds, ...second.dudeIds], [2, 3, 1401, 1430]);
    await assert.rejects(assignCommerceDudes({ ...args, boxAssetId: 'devnet-box-3' }), /No figures remaining/);
    await assert.rejects(initialization(db, revision).run(), /new drop without public commerce history/);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM commerce_available_dudes WHERE drop_id = ?')
      .bind(NEW_DROP).first<{ count: number }>())!.count, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM commerce_preorder_orders').first<{ count: number }>())!.count, 0);
  } finally {
    await server.close();
  }
});

test('native D1 bounds sparse assignment reads from a full manifest through sellout', async (t) => {
  const server = await runtimeServer();
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('COMMERCE_DB');
    const { COMMERCE_DB: db } = await worker.getEnv();
    await db.batch([
      db.prepare(`INSERT INTO commerce_authority_control_lease VALUES (1, ?, ${NOW}, ${NOW} + 60000)`).bind(LEASE),
      db.prepare(`UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
        paused_at_ms = NULL, updated_at_ms = ${NOW} WHERE authority_state = 'd1'`),
      db.prepare(`UPDATE commerce_authority_control SET paused_at_ms = ${NOW}, updated_at_ms = ${NOW} WHERE paused_at_ms IS NULL`),
      db.prepare("UPDATE commerce_authority_control SET dude_inventory_mode = 'rows'"),
      db.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
        paused_at_ms = NULL, updated_at_ms = ${NOW}`),
    ]);
    const authority = await db.prepare('SELECT revision FROM commerce_authority_control')
      .first<{ revision: number }>();
    const manifest = DEPLOYMENT_DROPS.mi_note_cards_devnet.inventoryManifest!;
    assert.equal(manifest.cardIds.length, 1408);
    await initialization(db, authority!.revision, LEASE, manifest).run();
    const config = { dropId: NEW_DROP, dropFamily: 'mi_note_cards', itemsPerBox: 2, maxDudeId: 1430,
      inventoryManifest: manifest };
    let assigned = 0;
    for (const assignedTarget of [0, manifest.cardIds.length / 2, manifest.cardIds.length - 2, manifest.cardIds.length]) {
      for (let first = assigned; first < assignedTarget; first += 100) {
        await db.batch(manifest.cardIds.slice(first, Math.min(first + 100, assignedTarget)).map(id => db.prepare(`
          INSERT INTO commerce_documents (
            document_path, document_kind, drop_id, document_id, document_json, version, create_time, update_time
          ) VALUES (?, 'dude_assignment', ?, ?, ?, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
          .bind(commerceKeys.dudeAssignment(NEW_DROP, String(id)).path, NEW_DROP, String(id),
            JSON.stringify({ dudeId: id, boxAssetId: `box-${id}`, inventoryGeneration: GENERATION }))));
      }
      assigned = assignedTarget;
      const diagnostic = observeInventoryBatches(db);
      const snapshot = await diagnostic.repository.getDudeInventory(config);
      assert.deepEqual(snapshot, { generation: GENERATION, pool: manifest.cardIds.slice(assigned) });
      assert.equal(diagnostic.stats.batches, 1);
      assert.equal(diagnostic.stats.cards, manifest.cardIds.length);
      assert.ok(diagnostic.stats.rowsRead >= manifest.cardIds.length && diagnostic.stats.rowsRead <= manifest.cardIds.length + 5);
      const { repository, stats } = observeInventoryBatches(db);
      const bounds: number[] = [];
      const assignment = assignCommerceDudes({
        ...config, repository, boxAssetId: `target-${assigned}`, signal: new AbortController().signal,
        nowMs: 100, randomInt: maximum => { bounds.push(maximum); return 0; },
      });
      if (snapshot.pool.length) {
        assert.deepEqual(await assignment, { dudeIds: snapshot.pool.slice(0, 2), outcome: 'created' });
        assert.deepEqual(bounds, [snapshot.pool.length, snapshot.pool.length - 1]);
        assert.equal(stats.batches, 4);
        assigned += 2;
      } else {
        await assert.rejects(assignment, /No figures remaining/);
        assert.deepEqual(bounds, []);
        assert.equal(stats.rowsWritten, 0);
        assert.equal(stats.batches, 3);
      }
      t.diagnostic(`${assignedTarget} previously assigned cards ${JSON.stringify(stats)}`);
      assertSingleInventoryDraw(stats, snapshot.pool.length);
      assert.equal(stats.cards, 0);
      assert.ok(stats.rowsRead < 192, `Full assignment read ${stats.rowsRead} rows`);
    }
  } finally {
    await server.close();
  }
});
