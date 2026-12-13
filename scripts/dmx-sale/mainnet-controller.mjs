import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {zeroAddress, zeroHash} from 'viem';
import bindings from '../../cloud/workers/api/vars.json' with {type: 'json'};
import legacy from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};

function readV3Release() {
  const file = new URL('../../releases/dmx-sale-mainnet-v3/deployment.json', import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function mainnetSaleRelease(settings = bindings, readRelease = readV3Release) {
  const version = settings.ETHEREUM_DMX_MAINNET_SALE_VERSION;
  assert.ok(version === '2' || version === '3', 'Unknown mainnet DMX controller version');
  const release = version === '3' ? readRelease() : legacy;
  assert.equal(release.chainId, 1, 'Wrong DMX network');
  assert.equal(release.collection, legacy.collection, 'Wrong DMX collection');
  assert.equal(release.controllerOwner, legacy.controllerOwner, 'Wrong DMX administrator');
  assert.match(release.controller, /^0x[0-9a-f]{40}$/);
  assert.ok(![zeroAddress, legacy.collection, legacy.controllerOwner].includes(release.controller), 'Invalid controller address');
  assert.equal(release.controller, settings.ETHEREUM_DMX_MAINNET_SALE_ADDRESS, 'DMX release differs from the configured controller');
  assert.match(release.runtimeKeccak256, /^0x[0-9a-f]{64}$/);
  assert.notEqual(release.runtimeKeccak256, zeroHash);
  if (version === '3') {
    assert.notEqual(release.controller, legacy.controller, 'V3 must use a new controller');
    assert.notEqual(release.runtimeKeccak256, legacy.runtimeKeccak256, 'V3 must use its own runtime');
    if (release.predecessor !== undefined) assert.equal(release.predecessor, legacy.controller);
  }
  return release;
}
