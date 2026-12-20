import assert from 'node:assert/strict';
import { D1CommerceRepository } from '../src/commerceRepository.ts';

export function observeInventoryBatches(db: D1Database) {
  const inventoryReads: { rowsRead: number; rowsReturned: number; bytes: number }[] = [];
  const stats = { batches: 0, statements: 0, cards: 0, lists: 0, rowsRead: 0, rowsWritten: 0, inventoryReads, lookupReads: 0 };
  const observed = new Proxy(db, {
    get(target, property) {
      if (property !== 'batch') return Reflect.get(target, property, target);
      return async (statements: D1PreparedStatement[]) => {
        const results = await target.batch<Record<string, unknown>>(statements);
        const rows = results.flatMap(result => result.results);
        const rowsRead = results.reduce((sum, result) => sum + result.meta.rows_read, 0);
        stats.batches++;
        stats.statements += statements.length;
        stats.rowsRead += rowsRead;
        stats.rowsWritten += results.reduce((sum, result) => sum + result.meta.rows_written, 0);
        const cards = rows.filter(row => 'dude_id' in row).length;
        stats.cards += cards;
        if (cards) stats.lookupReads += rowsRead;
        stats.lists += rows.filter(row => 'available_ids_json' in row || 'eligible_card_ids_json' in row).length;
        if (rows.some(row => 'max_dude_id' in row)) {
          inventoryReads.push({ rowsRead, rowsReturned: rows.length, bytes: Buffer.byteLength(JSON.stringify(rows)) });
        }
        return results;
      };
    },
  });
  return { repository: new D1CommerceRepository(observed), stats };
}

export function assertSingleInventoryDraw(stats: ReturnType<typeof observeInventoryBatches>['stats'], size: number) {
  assert.equal(stats.inventoryReads.length, 1);
  assert.equal(stats.lists, 0);
  const [draw] = stats.inventoryReads;
  const words = Math.ceil(size / 32);
  assert.ok(draw.rowsRead <= words + 8, `Read ${draw.rowsRead} D1 rows for ${size} slots`);
  assert.ok(draw.rowsReturned <= 4, `Returned ${draw.rowsReturned} rows for ${size} slots`);
  assert.ok(draw.bytes <= words * 48 + 640, `Transferred ${draw.bytes} bytes for ${size} slots`);
}
