import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import bs58 from 'bs58';
import { createTestHarness } from 'wrangler';
import { readApiHarnessConfig } from '../../../../scripts/shared/workerConfig.ts';
import { IRL_CLAIM_CODE_DIGITS } from '../../../../shared/claimCodes.ts';
import { D1CommerceRepository, type CommerceUnitOfWork } from '../src/commerceRepository.ts';
import { runtimeForDrop } from '../src/deliveryReceiptOnchain.ts';
import { assignDeliveryBoxesWithClaimCodes } from '../src/deliveryReceiptStore.ts';
import type { DeliveryIrlClaim } from '../src/deliveryReceiptTypes.ts';

const runtime = runtimeForDrop('mi_note_cards');
const manifest = runtime.config.inventoryManifest!;
const address = (id: number) => bs58.encode(new Uint8Array(32).fill(id));
const box = (boxId: number) => ({ boxId, boxAssetId: address(boxId) });
const delivery = { ownerWallet: address(42), deliveryId: 7 };

async function initializeInventory(db: D1Database) {
  const now = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";
  const lease = crypto.randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO commerce_authority_control_lease VALUES (1, ?, ${now}, ${now} + 60000)`).bind(lease),
    db.prepare(`UPDATE commerce_authority_control SET paused_at_ms = ${now}, updated_at_ms = ${now}`),
    db.prepare("UPDATE commerce_authority_control SET dude_inventory_mode = 'rows'"),
    db.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
      paused_at_ms = NULL, updated_at_ms = ${now}`),
    db.prepare(`INSERT INTO commerce_inventory_initializations (
      drop_id, generation, lease_token, authority_revision, manifest_sha256, catalog_sha256, preorder_snapshot_sha256,
      source_preorder_id, source_cluster, source_collection, drop_family, items_per_box, pack_count, max_dude_id,
      excluded_card_ids_json, eligible_card_ids_json, created_at_ms, completed_at_ms
    ) SELECT ?, ?, ?, revision, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ${now}, NULL FROM commerce_authority_control`)
      .bind(runtime.dropId, crypto.randomUUID(), lease, manifest.sha256, 'b'.repeat(64), 'c'.repeat(64),
        runtime.dropId, runtime.cluster, runtime.collectionMint.toBase58(), runtime.config.dropFamily,
        runtime.itemsPerBox, runtime.maxSupply, runtime.maxDudeId, JSON.stringify(manifest.cardIds)),
    db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1'),
  ]);
}

function observeBatches(db: D1Database) {
  const stats = { batches: 0, statements: 0, cards: 0, rowsRead: 0, rowsWritten: 0 };
  const observed = new Proxy(db, {
    get(target, property) {
      if (property !== 'batch') return Reflect.get(target, property, target);
      return async (statements: D1PreparedStatement[]) => {
        const results = await target.batch<Record<string, unknown>>(statements);
        stats.batches++;
        stats.statements += statements.length;
        for (const result of results) {
          stats.rowsRead += result.meta.rows_read;
          stats.rowsWritten += result.meta.rows_written;
          stats.cards += result.results.filter(row => 'dude_id' in row).length;
        }
        return results;
      };
    },
  });
  return { repository: new D1CommerceRepository(observed), stats };
}

test('native D1 batches ten Mi Note boxes, replays without writes and retries overlapping assignments', async t => {
  const config = { ...await readApiHarnessConfig(), main: resolve('cloud/workers/api/src/index.ts'), routes: undefined };
  delete config.secrets;
  delete config.services;
  const server = createTestHarness({ root: resolve('.'), workers: [{ config }] });
  t.after(() => server.close());
  await server.listen();
  const worker = server.getWorker<Env>('mons-shop-api');
  await worker.applyD1Migrations('COMMERCE_DB');
  const { COMMERCE_DB: db } = await worker.getEnv();
  await initializeInventory(db);

  const context = { signal: new AbortController().signal, nowMs: Date.now() };
  let nextCode = 0;
  const randomInt = (max: number) => max === 10 ** IRL_CLAIM_CODE_DIGITS ? ++nextCode : 0;
  const boxes = Array.from({ length: 10 }, (_, index) => box(index + 1));
  const first = observeBatches(db);
  const claims = await assignDeliveryBoxesWithClaimCodes({ ...context, repository: first.repository }, runtime,
    { ...delivery, boxes }, randomInt);
  assert.deepEqual(claims, boxes.map((entry, index) => ({
    ...entry, dudeIds: manifest.cardIds.slice(index * 2, index * 2 + 2),
    code: String(index + 1).padStart(IRL_CLAIM_CODE_DIGITS, '0'),
  })));
  t.diagnostic(`Ten new boxes ${JSON.stringify(first.stats)}`);
  assert.equal(first.stats.batches, 4);
  assert.equal(first.stats.cards, manifest.cardIds.length);
  assert.ok(first.stats.rowsRead < 2 * manifest.cardIds.length);

  const replay = observeBatches(db);
  assert.deepEqual(await assignDeliveryBoxesWithClaimCodes({ ...context, repository: replay.repository }, runtime,
    { ...delivery, boxes }, () => assert.fail('Replay must reuse stored cards and codes')), claims);
  t.diagnostic(`Ten replayed boxes ${JSON.stringify(replay.stats)}`);
  assert.equal(replay.stats.batches, 3);
  assert.equal(replay.stats.cards, 0);
  assert.equal(replay.stats.rowsWritten, 0);

  const repository = new D1CommerceRepository(db);
  const run = repository.run.bind(repository);
  let winner: DeliveryIrlClaim[] = [];
  t.mock.method(repository, 'run', <T>(now: number, action: (tx: CommerceUnitOfWork) => Promise<T>) =>
    run(now, async tx => {
      const result = await action(tx);
      winner = await assignDeliveryBoxesWithClaimCodes({ ...context, repository: new D1CommerceRepository(db) }, runtime,
        { ...delivery, boxes: [box(12), box(13)] }, randomInt);
      return result;
    }), { times: 1 });
  const retried = await assignDeliveryBoxesWithClaimCodes({ ...context, repository }, runtime,
    { ...delivery, boxes: [box(11), box(12)] }, randomInt);
  assert.deepEqual(retried[1], winner[0]);
  assert.equal(retried[0].boxId, 11);
  assert.deepEqual([...winner, retried[0]].flatMap(claim => claim.dudeIds), manifest.cardIds.slice(20, 26));
  assert.equal(await db.prepare('SELECT COUNT(*) AS count FROM commerce_available_dudes').first('count'), manifest.cardIds.length - 26);
  assert.deepEqual((await db.prepare(`SELECT document_kind, COUNT(*) AS count FROM commerce_documents
    GROUP BY document_kind ORDER BY document_kind`).all()).results, [
    { document_kind: 'box_assignment', count: 13 },
    { document_kind: 'claim_code', count: 13 },
    { document_kind: 'dude_assignment', count: 26 },
  ]);

  const full = observeBatches(db);
  const shipment = Array.from({ length: 32 }, (_, index) => box(index + 14));
  const completed = await assignDeliveryBoxesWithClaimCodes({ ...context, repository: full.repository }, runtime,
    { ownerWallet: delivery.ownerWallet, deliveryId: 8, boxes: shipment }, randomInt);
  assert.deepEqual(completed.flatMap(claim => claim.dudeIds), manifest.cardIds.slice(26, 90));
  assert.equal(new Set(completed.map(claim => claim.code)).size, 32);
  assert.equal(full.stats.cards, manifest.cardIds.length);
  assert.equal(full.stats.batches, 5);
  t.diagnostic(`Full shipment ${JSON.stringify(full.stats)}`);
});
