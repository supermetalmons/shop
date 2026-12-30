import type { RevealSql } from './ethereumRevealStore.js';

export type RevealSlotOverrideTable = 'owner_hatching_slot_overrides' | 'reveal_effective_slot_overrides';

export function revealSlotOverrideTable(sql: RevealSql): RevealSlotOverrideTable | null {
  return sql.exec<{ name: RevealSlotOverrideTable }>(`SELECT name FROM sqlite_schema
    WHERE name IN ('reveal_effective_slot_overrides','owner_hatching_slot_overrides') ORDER BY name DESC LIMIT 1`).toArray()[0]?.name ?? null;
}
