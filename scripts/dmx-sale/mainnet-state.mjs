import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {createPublicClient, http, keccak256, parseAbi, zeroAddress} from 'viem';
import {mainnet} from 'viem/chains';
import deployments from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import binding from '../../releases/dmx-mainnet-v1/credential-binding.json' with {type: 'json'};
import {DMX_MAINNET_CLAIM_FENCE, DMX_MAINNET_CLAIM_FENCE_IDS, mainnetSaleRevokedAtMs} from '../../shared/ethereum/dmxMainnetClaimFence.ts';
import {tarotCodeHashInput} from '../../shared/ethereum/tarot.ts';
import {loadMainnetClaimLinks, mainnetCredentialFingerprint} from '../tarot/mainnetClaims.ts';
import {createD1MaintenanceRunner, loadD1Credentials} from '../shared/d1MaintenanceRunner.ts';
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

export function validateMainnetCredentials(manifest, batch, rows) {
  assert.equal(mainnetCredentialFingerprint(manifest), binding.credentialSetSha256, 'Original mainnet credentials changed');
  assert.equal(batch.batch_id, manifest.batchId);
  assert.equal(batch.collection_key, binding.collectionKey);
  assert.equal(batch.status, 'bound');
  assert.equal(batch.chain_id, 1);
  assert.equal(batch.contract_address, collection);
  assert.equal(batch.credential_count, 777);
  assert.equal(batch.credential_set_sha256, binding.credentialSetSha256);
  assert.equal(batch.created_at_ms, manifest.createdAtMs);
  assert.ok(Number.isSafeInteger(batch.verified_at_ms) && batch.verified_at_ms >= manifest.createdAtMs);
  assert.ok(Number.isSafeInteger(batch.bound_at_ms) && batch.bound_at_ms >= batch.verified_at_ms);
  assert.equal(rows.length, 777);
  const reserved = new Set(reservedIds);
  for (const [i, row] of rows.entries()) {
    const id = i + 1;
    assert.equal(row.token_id, id, 'Mainnet credential inventory changed');
    assert.equal(row.batch_id, manifest.batchId);
    assert.equal(row.chain_id, 1);
    assert.equal(row.contract_address, collection);
    assert.equal(row.created_at_ms, manifest.createdAtMs);
    const expectedHash = createHash('sha256').update(tarotCodeHashInput({chainId: 1, contractAddress: collection,
      tokenId: id, code: manifest.links[i].code})).digest('hex');
    assert.equal(row.code_hash, expectedHash, 'Original mainnet credential identity changed');
    if (reserved.has(id)) assert.equal(row.revoked_at_ms, mainnetSaleRevokedAtMs(id), 'Reserved mainnet credential controls changed');
    else assert.ok(row.revoked_at_ms === null || Number.isSafeInteger(row.revoked_at_ms) && row.revoked_at_ms >= manifest.createdAtMs);
  }
  const identities = rows.map(({revoked_at_ms, ...row}) => row);
  const controls = rows.map(({token_id, revoked_at_ms}) => ({token_id, revoked_at_ms}));
  return {identityHash: digest({batch, identities}), controlsHash: digest(controls), reservedCount: reserved.size,
    otherActive: rows.filter(row => !reserved.has(row.token_id) && row.revoked_at_ms === null).length,
    latestReservedRevocationMs: Math.max(...reservedIds.map(mainnetSaleRevokedAtMs)),
    originalCredentialSetSha256: binding.credentialSetSha256};
}

export function readMainnetCredentials(database) {
  loadMainnetEnvironment();
  database ??= createD1MaintenanceRunner('ops');
  const manifest = loadMainnetClaimLinks(resolve(root, '.operations/dmx-mainnet-v1'), root);
  const result = database.queryBatch({
    batch: "SELECT batch_id,chain_id,collection_key,status,contract_address,credential_count,credential_set_sha256,created_at_ms,verified_at_ms,bound_at_ms FROM dmx_mainnet_claim_batches WHERE collection_key='dmx-mainnet-v1'",
    rows: `SELECT batch_id,chain_id,contract_address,token_id,code_hash,created_at_ms,revoked_at_ms FROM dmx_mainnet_bound_claim_codes WHERE chain_id=1 AND contract_address='${collection}' ORDER BY token_id`,
  });
  assert.equal(result.batch.length, 1, 'Missing or ambiguous mainnet credential batch');
  return validateMainnetCredentials(manifest, result.batch[0], result.rows);
}

export async function sameBlock(client, block) {
  assert.equal((await client.getBlock({blockNumber: block.number})).hash, block.hash, 'Mainnet snapshot reorganized; retry');
}

export async function mainnetState(client, block, credentials) {
  assert.equal(await client.getChainId(), 1);
  const read = (functionName, args = []) => ({address: collection, abi: collectionAbi, functionName, args});
  const [code, values, balance] = await Promise.all([
    client.getCode({address: collection, blockNumber: block.number}),
    client.multicall({allowFailure: false, batchSize: 4096, blockNumber: block.number, contracts: [
      ...['owner', 'pendingOwner', 'quoteSigner', 'renderer', 'mintingPaused', 'redemptionsPaused'].map(name => read(name)),
      ...reservedIds.flatMap(id => [read('issued', [BigInt(id)]), read('issued', [BigInt(id + 999999)])]),
    ]}),
    client.getBalance({address: admin, blockNumber: block.number}),
  ]);
  assert.equal(keccak256(code), deployments.collection.runtimeKeccak256, 'Mainnet collection runtime changed');
  const [owner, pendingOwner, signer, renderer, mintingPaused, redemptionsPaused, ...issued] = values;
  assert.equal(signer.toLowerCase(), quoteSigner, 'Mainnet claim signer changed');
  assert.equal(mintingPaused, false, 'Existing mainnet claims must remain available');
  assert.ok(issued.every(flag => flag === false), 'Reserved mainnet card or receipt was issued');
  if (credentials) assert.ok(Number(block.timestamp) >= Math.ceil(credentials.latestReservedRevocationMs / 1000) + 630,
    'Reserved mainnet claim authorizations have not drained');
  await sameBlock(client, block);
  return {chainId: 1, collection, block: Number(block.number), blockHash: block.hash, timestamp: Number(block.timestamp),
    owner: owner.toLowerCase(), pendingOwner: pendingOwner.toLowerCase(), quoteSigner: signer.toLowerCase(),
    renderer: renderer.toLowerCase(), mintingPaused, redemptionsPaused, reservedCount: reservedIds.length,
    unissuedCards: reservedIds.length, unissuedReceipts: reservedIds.length, adminBalanceWei: balance.toString()};
}

export async function mainnetBaseline(client, readCredentials = readMainnetCredentials) {
  const before = readCredentials();
  const [finalized, latest, nonces] = await Promise.all([
    client.getBlock({blockTag: 'finalized'}), client.getBlock({blockTag: 'latest'}),
    Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: admin, blockTag}))),
  ]);
  const [finalizedState, latestState] = await Promise.all([mainnetState(client, finalized, before), mainnetState(client, latest, before)]);
  const after = readCredentials();
  assert.deepEqual(after, before, 'Mainnet credential controls changed during preflight');
  assert.deepEqual(nonces, [nonces[0], nonces[0]], 'Resolve pending administrator transactions first');
  for (const state of [finalizedState, latestState]) {
    assert.equal(state.owner, admin, 'Discover and reconcile the current mainnet collection owner');
    assert.equal(state.pendingOwner, zeroAddress);
  }
  return {version: 1, chainId: 1, checkedAt: new Date().toISOString(), admin, collection,
    reserveHash: DMX_MAINNET_CLAIM_FENCE.poolSha256, nonce: nonces[0], credentials: after,
    finalized: finalizedState, latest: latestState};
}

export function safeMainnetFailure(error) {
  return (error?.shortMessage?.split('\n')[0] || error?.message?.split('\n')[0] || 'Mainnet operation failed')
    .replace(/https?:\/\/\S+/gi, '[endpoint]');
}
