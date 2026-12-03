import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import deployment from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {loadD1Credentials} from '../shared/d1MaintenanceRunner.ts';
import {queryRemoteOpsD1} from '../shared/opsD1Maintenance.ts';

export function configureStorefront(argv, query = queryRemoteOpsD1) {
  const [command = 'status'] = argv;
  assert.ok(argv.length <= 1 && ['status', 'show', 'hide'].includes(command), 'Use status, show or hide.');
  const controller = deployment.controller;
  assert.match(controller, /^0x[0-9a-f]{40}$/);
  const rows = command === 'status'
    ? query(`SELECT visible FROM dmx_mainnet_storefront WHERE controller_address='${controller}'`)
    : query(`INSERT INTO dmx_mainnet_storefront (controller_address, visible) VALUES ('${controller}', ${command === 'show' ? 1 : 0})
        ON CONFLICT(controller_address) DO UPDATE SET visible = excluded.visible RETURNING visible`);
  const visible = rows[0]?.visible;
  assert.ok(command === 'status' && rows.length === 0 || rows.length === 1 && (visible === 0 || visible === 1),
    'Invalid DMX mainnet storefront control.');
  if (command !== 'status') assert.equal(visible, command === 'show' ? 1 : 0);
  return {chainId: 1, controller, storefrontVisible: visible === 1};
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  loadD1Credentials();
  console.log(JSON.stringify(configureStorefront(process.argv.slice(2))));
}
