import { CARD_NFT_2_AS_GOOD_AS_SUPER_RARE_CARD_ID_SET, CARD_NFT_2_COMMON_CARD_ID_SET } from '../../../../shared/cardNft2RevealIds.js';
import { inventoryCountsMatch, type DropInventoryManifest } from '../../../../shared/dropInventoryManifest.js';
import { executeCommerceD1Batch } from './commerceD1Batch.js';
import { createInventoryPicker, type InventoryWord } from './commerceInventoryPicker.js';
import { CommerceRepositoryError, CommerceWriteConflict } from './commerceRepositoryTypes.js';
import { isObject, reportCommerceReadFailure, unavailableCommerce, unavailableCommerceData } from './commerceRepositorySupport.js';

export type CommerceInventoryConfig = Readonly<{
  dropFamily: string;
  dropId: string;
  itemsPerBox: number;
  maxDudeId: number;
  inventoryManifest?: DropInventoryManifest;
}>;

// Safe-integer IDs at this limit fit within D1's 2 MB row limit.
const MAX_INVENTORY_SNAPSHOT_IDS = 100_000;
// Each nonempty word covers at least one ID. Bound the aggregate even when legacy slots are far apart.
const MAX_PACKED_WORDS = 16_384;

function singleRow(result: D1Result<Record<string, unknown>>): Record<string, unknown> {
  if (result.results.length !== 1 || !isObject(result.results[0])) throw unavailableCommerceData();
  return result.results[0];
}

function parsePool(row: Record<string, unknown>, maxDudeId: number): number[] {
  if (row.invalid_count !== 0 || typeof row.available_ids_json !== 'string' ||
    typeof row.available_count !== 'number' || !Number.isSafeInteger(row.available_count) ||
    row.available_count < 0 || row.available_count > MAX_INVENTORY_SNAPSHOT_IDS) throw unavailableCommerceData();
  let pool: unknown;
  try { pool = JSON.parse(row.available_ids_json); } catch { throw unavailableCommerceData(); }
  if (!Array.isArray(pool) || pool.length !== row.available_count ||
    !pool.every((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 && id <= maxDudeId)) {
    throw unavailableCommerceData();
  }
  return pool;
}

function parseManifestPool(
  available: Record<string, unknown>[],
  assignments: Record<string, unknown>[],
  manifest: DropInventoryManifest,
  maxDudeId: number,
  generation: string,
): number[] {
  if (available.length > MAX_INVENTORY_SNAPSHOT_IDS || assignments.length > manifest.cardIds.length) throw unavailableCommerceData();
  const positions = new Map(manifest.cardIds.map((id, position) => [id, position]));
  let previousPosition = -1;
  const pool = available.map((row) => {
    if (!isObject(row)) throw unavailableCommerceData();
    const id = row.dude_id;
    const position = row.pool_position;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > maxDudeId ||
      typeof position !== 'number' || !Number.isSafeInteger(position) || position <= previousPosition ||
      positions.get(id) !== position) throw unavailableCommerceData();
    previousPosition = position;
    return id;
  });
  const accounted = new Set(pool);
  for (const row of assignments) {
    if (!isObject(row)) throw unavailableCommerceData();
    const id = row.dude_id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || !positions.has(id) ||
      row.document_id !== String(id) || row.inventory_generation !== generation || accounted.has(id)) {
      throw unavailableCommerceData();
    }
    accounted.add(id);
  }
  if (accounted.size !== manifest.cardIds.length) throw unavailableCommerceData();
  return pool;
}

const readOptions = {
  invalidResult: unavailableCommerceData,
  requireMeta: true,
  mapBatchError: (error: unknown) => { reportCommerceReadFailure(error); return unavailableCommerce(error); },
};

function inventoryRows(db: D1Database, config: CommerceInventoryConfig, mode: 'draw' | 'snapshot') {
  const limit = MAX_INVENTORY_SNAPSHOT_IDS + 1;
  if (mode === 'draw') {
    const pack = config.maxDudeId <= MAX_PACKED_WORDS;
    return db.prepare(`SELECT ${pack ? 'json_group_array' : 'json_array'}(
        json_array(word, available - rare - common, rare, common, mapped)
      ) AS words_json
      FROM (SELECT word, available, rare, common, mapped FROM commerce_inventory_words
        WHERE drop_id = ? ORDER BY word LIMIT ${pack ? MAX_PACKED_WORDS + 1 : limit})`).bind(config.dropId);
  }
  if (config.inventoryManifest) {
    return db.prepare(`SELECT dude_id, pool_position FROM commerce_available_dudes
      WHERE drop_id = ? ORDER BY pool_position LIMIT ${limit}`).bind(config.dropId);
  }
  return db.prepare(`SELECT json_group_array(dude_id) AS available_ids_json, COUNT(*) AS available_count,
      COALESCE(SUM(typeof(dude_id) <> 'integer' OR dude_id < 1 OR dude_id > ?
        OR typeof(pool_position) <> 'integer' OR pool_position < 0 OR pool_position > 9007199254740991), 0) AS invalid_count
      FROM (SELECT dude_id, pool_position FROM commerce_available_dudes
        WHERE drop_id = ? ORDER BY pool_position LIMIT ${limit})`)
    .bind(config.maxDudeId, config.dropId);
}

async function readInventory(db: D1Database, config: CommerceInventoryConfig, mode: 'draw' | 'snapshot', signal?: AbortSignal) {
  signal?.throwIfAborted();
  const manifest = config.inventoryManifest;
  const results = await executeCommerceD1Batch(db, () => [
    db.prepare('SELECT authority_state, dude_inventory_mode FROM commerce_authority_control WHERE singleton = 1'),
    db.prepare(`SELECT generation, ready, drop_family, items_per_box, max_dude_id, available_count, assigned_count
      FROM commerce_inventory_drops LEFT JOIN commerce_inventory_sampling USING (drop_id)
      WHERE drop_id = ?`).bind(config.dropId),
    inventoryRows(db, config, mode),
    ...(manifest ? [
      db.prepare(`SELECT generation, manifest_sha256, eligible_card_ids_json = ? AS manifest_matches, completed_at_ms
        FROM commerce_inventory_initializations WHERE drop_id = ?`).bind(JSON.stringify(manifest.cardIds), config.dropId),
    ] : []),
    ...(manifest && mode === 'snapshot' ? [
      db.prepare(`SELECT document_id, json_extract(document_json, '$.dudeId') AS dude_id,
        json_extract(document_json, '$.inventoryGeneration') AS inventory_generation
        FROM commerce_documents WHERE drop_id = ? AND document_kind = 'dude_assignment' LIMIT ?`)
        .bind(config.dropId, manifest.cardIds.length + 1),
    ] : []),
  ], readOptions);
  signal?.throwIfAborted();
  const authority = singleRow(results[0]);
  if (authority.authority_state !== 'd1' || authority.dude_inventory_mode !== 'rows') throw unavailableCommerce();
  if (results[1].results.length > 1) throw unavailableCommerceData();
  const inventory = results[1].results[0];
  if (!inventory || inventory.ready !== 1 || inventory.drop_family !== config.dropFamily ||
    inventory.items_per_box !== config.itemsPerBox || inventory.max_dude_id !== config.maxDudeId ||
    typeof inventory.generation !== 'string' || inventory.generation.length !== 36) {
    throw new CommerceRepositoryError('unavailable', 'Figure inventory is not initialized for this drop.');
  }
  if (manifest) {
    const authorization = singleRow(results[3]);
    if (authorization.generation !== inventory.generation || authorization.manifest_sha256 !== manifest.sha256 ||
      authorization.manifest_matches !== 1 || !Number.isSafeInteger(authorization.completed_at_ms) || Number(authorization.completed_at_ms) <= 0) {
      throw unavailableCommerceData();
    }
  }
  return { generation: inventory.generation, inventory, results };
}

export async function loadCommerceInventorySnapshot(db: D1Database, config: CommerceInventoryConfig, signal?: AbortSignal) {
  const { generation, results } = await readInventory(db, config, 'snapshot', signal);
  const pool = config.inventoryManifest
    ? parseManifestPool(results[2].results, results[4].results, config.inventoryManifest, config.maxDudeId, generation)
    : parsePool(singleRow(results[2]), config.maxDudeId);
  return { generation, pool };
}

function isMask(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

function* inventoryWords(rows: Record<string, unknown>[]) {
  for (const row of rows) {
    if (!isObject(row) || typeof row.words_json !== 'string') throw unavailableCommerceData();
    let page: unknown;
    try { page = JSON.parse(row.words_json); } catch { throw unavailableCommerceData(); }
    if (!Array.isArray(page) || (!page.length && rows.length !== 1) || page.length > MAX_PACKED_WORDS) throw unavailableCommerceData();
    for (const tuple of page) {
      if (!Array.isArray(tuple) || tuple.length !== 5) throw unavailableCommerceData();
      const [word, neither, rare, common, mapped] = tuple;
      if (typeof word !== 'number' || !Number.isSafeInteger(word) || !Number.isSafeInteger(word * 32) ||
        !isMask(neither) || !isMask(rare) || !isMask(common) || !isMask(mapped) ||
        (rare & common) || (neither & (rare | common))) throw unavailableCommerceData();
      const available = (neither | rare | common) >>> 0;
      if (!available || (mapped & ~available)) throw unavailableCommerceData();
      yield { word, available, rare, common, mapped };
    }
  }
}

async function resolveMappedSlots(
  db: D1Database, dropId: string, generation: string, positions: number[], signal?: AbortSignal,
) {
  const [result] = await executeCommerceD1Batch(db, () => [
    db.prepare(`SELECT requested.value AS position, available.dude_id, inventory.generation
      FROM commerce_inventory_drops AS inventory CROSS JOIN json_each(?) AS requested
      LEFT JOIN commerce_available_dudes AS available
        ON available.drop_id = inventory.drop_id AND available.pool_position = requested.value
      WHERE inventory.drop_id = ?`).bind(JSON.stringify(positions), dropId),
  ], readOptions);
  signal?.throwIfAborted();
  if (result.results.length !== positions.length) throw unavailableCommerceData();
  const ids = new Map<number, number>();
  for (const row of result.results) {
    if (!isObject(row) || typeof row.position !== 'number' || typeof row.generation !== 'string') throw unavailableCommerceData();
    if (row.generation !== generation || row.dude_id === null) throw new CommerceWriteConflict();
    if (typeof row.dude_id !== 'number' || ids.has(row.position)) throw unavailableCommerceData();
    ids.set(row.position, row.dude_id);
  }
  return ids;
}

export async function loadCommerceInventoryDraw(db: D1Database, config: CommerceInventoryConfig, signal?: AbortSignal) {
  const { generation, inventory, results } = await readInventory(db, config, 'draw', signal);
  const { available_count: availableCount, assigned_count: assignedCount } = inventory;
  const manifest = config.inventoryManifest?.cardIds;
  if (!inventoryCountsMatch(config, availableCount, assignedCount)) throw unavailableCommerceData();

  const words: InventoryWord[] = [];
  const source = new Map<number, { available: number; rare: number; common: number; mapped: number }>();
  let previous = -1;
  for (const { word, available, rare, common, mapped } of inventoryWords(results[2].results)) {
    if (word <= previous || (config.dropFamily !== 'card_nft_2' && (rare || common))) throw unavailableCommerceData();
    const start = word * 32;
    const direct = manifest ? available : available & ~mapped;
    if (direct && start + 32 - Math.clz32(direct) > (manifest?.length ?? config.maxDudeId)) throw unavailableCommerceData();
    source.set(word, { available, rare, common, mapped });
    words.push({ start, available, rare, common });
    previous = word;
  }
  const picker = createInventoryPicker(words);
  if (picker.remaining !== availableCount || picker.remaining > MAX_INVENTORY_SNAPSHOT_IDS) throw unavailableCommerceData();
  return {
    generation,
    get remaining() { return picker.remaining; },
    pick: (randomInt: (maximum: number) => number) => picker.pick(config.dropFamily, config.itemsPerBox, randomInt),
    async resolve(positions: readonly number[]): Promise<number[]> {
      signal?.throwIfAborted();
      const needed: number[] = [];
      const selected = positions.map(position => {
        const row = source.get(Math.floor(position / 32));
        const bit = 1 << (position % 32);
        if (!Number.isSafeInteger(position) || !row || !(row.available & bit)) throw unavailableCommerceData();
        const mapped = !manifest && Boolean(row.mapped & bit);
        if (mapped) needed.push(position);
        return { position, row, bit, mapped };
      });
      const ids = needed.length ? await resolveMappedSlots(db, config.dropId, generation, needed, signal) : undefined;
      const resolved = selected.map(({ position, row, bit, mapped }) => {
        const id = manifest ? manifest[position] : mapped ? ids?.get(position) : position + 1;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > config.maxDudeId ||
          Boolean(row.mapped & bit) !== (id !== position + 1)) throw unavailableCommerceData();
        if (config.dropFamily === 'card_nft_2' && (
          Boolean(row.rare & bit) !== CARD_NFT_2_AS_GOOD_AS_SUPER_RARE_CARD_ID_SET.has(id) ||
          Boolean(row.common & bit) !== CARD_NFT_2_COMMON_CARD_ID_SET.has(id)
        )) throw unavailableCommerceData();
        return id;
      });
      if (new Set(resolved).size !== resolved.length) throw unavailableCommerceData();
      return resolved;
    },
  };
}
