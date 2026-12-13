import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {getContractAddress} from 'viem';
import deployment from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {loadD1Credentials} from '../shared/d1MaintenanceRunner.ts';
import {queryRemoteOpsD1} from '../shared/opsD1Maintenance.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {replacementJournal} from './adminNonce.mjs';
import {root} from './controller-build.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {frozenV3Source} from './v3-source.mjs';

function stagedController() {
  const directory = resolve(root, '.operations/dmx-sale-mainnet-v3');
  privateDirectory(directory, root, 'existing');
  const {source} = frozenV3Source(replacementJournal(directory));
  assert.equal(source.predecessor, deployment.controller);
  assert.equal(source.address, getContractAddress({from: source.admin, nonce: BigInt(source.nonce)}).toLowerCase());
  return source.address;
}

export function configureStorefront(argv, query = queryRemoteOpsD1, {active = mainnetSaleRelease, staged = stagedController} = {}) {
  const {positionals, values} = parseArgs({args: argv, allowPositionals: true, options: {controller: {type: 'string', multiple: true}}});
  const [command = 'status'] = positionals;
  assert.ok(positionals.length <= 1 && ['status', 'show', 'hide'].includes(command), 'Use status, show or hide.');
  assert.ok((values.controller?.length ?? 0) <= 1, 'Choose one controller');
  const controller = values.controller ? values.controller[0].toLowerCase() : active().controller;
  assert.match(controller, /^0x[0-9a-f]{40}$/);
  if (values.controller && controller !== deployment.controller) {
    assert.equal(controller, staged(), 'Controller does not match the frozen V3 deployment');
  }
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
