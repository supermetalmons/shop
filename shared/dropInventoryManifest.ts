import { resolveDropMaxFigureId } from './dropFigureIds.ts';

export type DropInventoryManifest = Readonly<{
  sha256: string;
  cardIds: readonly number[];
}>;

export function inventoryCountsMatch(
  config: { maxDudeId: number; inventoryManifest?: DropInventoryManifest },
  available: unknown,
  assigned: unknown,
): boolean {
  if (typeof available !== 'number' || !Number.isSafeInteger(available) || available < 0 ||
    typeof assigned !== 'number' || !Number.isSafeInteger(assigned) || assigned < 0) return false;
  const total = available + assigned;
  return total <= config.maxDudeId && (!config.inventoryManifest || total === config.inventoryManifest.cardIds.length);
}

type InventoryDrop = {
  maxSupply: number;
  itemsPerBox: number;
  operationsConfig?: { maxSupply: number };
  inventoryManifest?: DropInventoryManifest;
};

export function resolveDropInventoryManifest(drop: InventoryDrop): DropInventoryManifest | undefined {
  const manifest = drop.inventoryManifest;
  if (manifest === undefined) return undefined;
  const count = drop.maxSupply * drop.itemsPerBox;
  const maximum = resolveDropMaxFigureId(drop);
  if (!manifest || Object.keys(manifest).some(key => key !== 'sha256' && key !== 'cardIds') ||
    typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.sha256) || !Array.isArray(manifest.cardIds) ||
    !Number.isSafeInteger(count) || count < 1 || manifest.cardIds.length !== count ||
    manifest.cardIds.some((id, index) => !Number.isSafeInteger(id) || id < 1 || id > maximum ||
      index > 0 && id <= manifest.cardIds[index - 1])) {
    throw new Error('Invalid drop inventory manifest.');
  }
  return manifest;
}
