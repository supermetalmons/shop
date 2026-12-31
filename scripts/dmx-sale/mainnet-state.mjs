import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {createPublicClient, http, parseAbi} from 'viem';
import {mainnet} from 'viem/chains';
import deployments from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import {DMX_MAINNET_CLAIM_FENCE_IDS} from '../../shared/ethereum/dmxMainnetClaimFence.ts';
import {loadD1Credentials} from '../shared/d1MaintenanceRunner.ts';
import {root} from './controller-build.mjs';

export {root};
export const collection = deployments.collection.contractAddress;
export const admin = deployments.collection.admin;
export const quoteSigner = deployments.collection.quoteSigner;
export const unitPriceWei = '120000000000000000';
export const mainnetDirectory = resolve(root, '.operations/dmx-sale-mainnet-v2');
export const reservedIds = DMX_MAINNET_CLAIM_FENCE_IDS;
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const collectionAbi = parseAbi([
  'function owner() view returns (address)', 'function pendingOwner() view returns (address)',
  'function quoteSigner() view returns (address)', 'function renderer() view returns (address)',
  'function mintingPaused() view returns (bool)', 'function redemptionsPaused() view returns (bool)',
  'function issued(uint256) view returns (bool)', 'function transferOwnership(address)',
]);

export function loadMainnetEnvironment() {
  for (const name of ['.env.local', '.env']) {
    const file = resolve(root, name);
    if (!existsSync(file)) continue;
    const values = parseEnv(readFileSync(file, 'utf8'));
    for (const key of ['ETHEREUM_TAROT_MAINNET_RPC_URL', 'ALCHEMY_API_KEY']) {
      if (process.env[key] === undefined && values[key] !== undefined) process.env[key] = values[key];
    }
  }
  loadD1Credentials(root);
}

export function mainnetProvider() {
  loadMainnetEnvironment();
  const url = process.env.ETHEREUM_TAROT_MAINNET_RPC_URL || (process.env.ALCHEMY_API_KEY &&
    'https://eth-mainnet.g.alchemy.com/v2/' + encodeURIComponent(process.env.ALCHEMY_API_KEY));
  assert.ok(url && new URL(url).protocol === 'https:', 'Configure a mainnet HTTPS RPC');
  return createPublicClient({chain: mainnet, cacheTime: 0, transport: http(url, {timeout: 30_000, retryCount: 2})});
}

export async function sameBlock(client, block) {
  assert.equal((await client.getBlock({blockNumber: block.number})).hash, block.hash, 'Mainnet snapshot reorganized; retry');
}

export function safeMainnetFailure(error) {
  return (error?.shortMessage?.split('\n')[0] || error?.message?.split('\n')[0] || 'Mainnet operation failed')
    .replace(/https?:\/\/\S+/gi, '[endpoint]');
}
