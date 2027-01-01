import { pathToFileURL } from 'node:url';
import { inventoryCountsMatch } from '../../shared/dropInventoryManifest.ts';
import {
  queryRemoteCommerceD1, queryRemoteCommerceD1Batch, safeInteger,
} from '../shared/commerceD1Maintenance.ts';
import { sequentialD1QueryBatch } from '../shared/commerceD1Audit.ts';
import {
  checkCommerceDeploymentSchema, commercePreorderCardsSql,
  validateCommercePreorderCards,
} from '../shared/currentCommerceSchema.ts';
import { COMMERCE_STORAGE_CONTROLS } from '../shared/commerceStateControl.ts';
import { inventoryDropConfigs, requireInventoryConfig, requireInventoryInitializationHeader } from '../shared/dudeInventoryMaintenance.ts';
import type { D1MaintenanceQueryBatch } from '../shared/d1MaintenanceRunner.ts';

export async function checkCommerceReadiness(
  query: typeof queryRemoteCommerceD1 = queryRemoteCommerceD1,
  options: { queryBatch?: D1MaintenanceQueryBatch } = {},
) {
  const queryBatch = options.queryBatch ?? (query === queryRemoteCommerceD1
    ? queryRemoteCommerceD1Batch : sequentialD1QueryBatch(query));
  const target = checkCommerceDeploymentSchema(queryBatch);
  if (!target) throw new Error('Commerce D1 requires the latest migration.');
  const configs = inventoryDropConfigs();
  const results = queryBatch({
    audit: target.statusSql,
    preorderCards: commercePreorderCardsSql(),
    authority: `SELECT singleton, authority_state, revision, documents_revision, dude_inventory_mode
      FROM commerce_runtime_authority`,
    inventory: `SELECT inventory.*, sampling.available_count, sampling.assigned_count, initialization.generation AS initialization_generation,
        initialization.manifest_sha256, initialization.eligible_card_ids_json, initialization.completed_at_ms
      FROM commerce_inventory_drops AS inventory
      LEFT JOIN commerce_inventory_sampling AS sampling ON sampling.drop_id = inventory.drop_id
      LEFT JOIN commerce_inventory_initializations AS initialization ON initialization.drop_id = inventory.drop_id
      ORDER BY inventory.drop_id LIMIT ${configs.length + 1}`,
  });
  if (results.audit.length !== 1 || results.audit[0].current_ledger !== 1) {
    throw new Error('Commerce migration history changed during readiness checks.');
  }
  validateCommercePreorderCards(results.preorderCards);
  const { authority: authorityRows, inventory } = results;
  const authority = authorityRows[0];
  if (authorityRows.length !== 1 || authority.singleton !== 1 ||
    !['paused', 'd1'].includes(String(authority.authority_state)) || authority.dude_inventory_mode !== 'rows') {
    throw new Error('Commerce requires ready storage, a valid authority and initialized figure inventory (rows mode).');
  }
  safeInteger(authority.revision, 'Commerce authority revision');
  safeInteger(authority.documents_revision, 'Commerce document revision');
  if (inventory.length !== configs.length) throw new Error('Commerce inventory headers differ from the configured drops.');
  for (const config of configs) {
    const row = inventory.find(value => value.drop_id === config.dropId);
    requireInventoryConfig(row, config);
    if (row.ready !== 1) throw new Error(`Commerce inventory initialization is incomplete for ${config.dropId}.`);
    requireInventoryInitializationHeader(row, config, 'readiness');
    if (!inventoryCountsMatch(config, row.available_count, row.assigned_count)) {
      throw new Error(`Commerce inventory counts are invalid for ${config.dropId}.`);
    }
  }
  if (results.audit[0].audited !== 1) {
    throw new Error('The current Commerce migrations require a successful full audit.');
  }
  return {
    scope: 'deployment-readiness', schema: 'current', authorityState: authority.authority_state,
    authorityRevision: authority.revision, inventoryMode: authority.dude_inventory_mode,
    inventoryDrops: inventory.length, controls: Object.fromEntries(COMMERCE_STORAGE_CONTROLS.map(table => [table, 'table'])),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (process.argv.length !== 2) throw new Error('Usage: npm run check:commerce-ready');
  console.log(JSON.stringify(await checkCommerceReadiness(), null, 2));
}
