import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, keccak256, parseAbi } from 'viem';
import { sepolia } from 'viem/chains';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS } from '../../shared/ethereum/dmxSepoliaClaimFence.ts';

export const root = fileURLToPath(new URL('../../', import.meta.url));
const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
export const release = readJson('../../releases/dmx-sepolia-v3/collection-deployment.json');
export const collection = release.contractAddress;
export const admin = release.admin;
export const ids = DMX_CLAIM_FENCE_IDS;
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const idsHash = DMX_CLAIM_FENCE.poolSha256;
assert.equal(release.chainId, sepolia.id);
assert.equal(release.chainId, DMX_CLAIM_FENCE.chainId);
assert.equal(collection, DMX_CLAIM_FENCE.collection);

export const collectionAbi = parseAbi([
  'function owner() view returns (address)', 'function pendingOwner() view returns (address)',
  'function quoteSigner() view returns (address)', 'function mintingPaused() view returns (bool)',
  'function redemptionsPaused() view returns (bool)', 'function issued(uint256) view returns (bool)',
  'function transferOwnership(address)',
]);

export function provider() {
  const url = process.env.ETHEREUM_TAROT_RPC_URL || (process.env.ALCHEMY_API_KEY
    ? 'https://eth-sepolia.g.alchemy.com/v2/' + encodeURIComponent(process.env.ALCHEMY_API_KEY) : '');
  assert.ok(url && new URL(url).protocol === 'https:', 'Configure a Sepolia HTTPS RPC');
  return createPublicClient({chain: sepolia, transport: http(url, {timeout: 30_000})});
}

export async function confirmedBlock(client) {
  assert.equal(await client.getChainId(), sepolia.id, 'Wrong chain');
  const head = await client.getBlockNumber({cacheTime: 0});
  return client.getBlock({blockNumber: head - 3n});
}

export async function sameBlock(client, block) {
  assert.equal((await client.getBlock({blockNumber: block.number})).hash, block.hash, 'Chain reorganized; retry');
}

export async function checkDrainAnchor(client, drain, confirmedHeight) {
  assert.ok(Number.isSafeInteger(drain.state.block) && drain.state.block >= 0 && /^0x[0-9a-f]{64}$/i.test(drain.state.blockHash),
    'Invalid frozen credential drain block');
  assert.ok(confirmedHeight >= drain.state.block, 'The frozen credential drain has lost confirmations; retry');
  const canonical = await client.getBlock({blockNumber: BigInt(drain.state.block)});
  assert.equal(canonical.hash, drain.state.blockHash, 'Credential drain block was reorganized; reconcile the frozen inventory before deployment');
}

export async function chainState(client, selected, block) {
  const read = (functionName, args = []) => ({address: collection, abi: collectionAbi, functionName, args});
  const [code, balance, values] = await Promise.all([
    client.getCode({address: collection, blockNumber: block.number}),
    client.getBalance({address: admin, blockNumber: block.number}),
    client.multicall({allowFailure: false, batchSize: 4096, blockNumber: block.number,
      contracts: [...['owner','pendingOwner','quoteSigner','mintingPaused','redemptionsPaused'].map(name => read(name)),
        ...selected.map(id => read('issued', [BigInt(id)]))]}),
  ]);
  assert.equal(keccak256(code), release.runtimeKeccak256, 'Sepolia collection code changed');
  await sameBlock(client, block);
  const [owner, pendingOwner, signer, mintingPaused, redemptionsPaused, ...flags] = values;
  return {block: Number(block.number), blockHash: block.hash, timestamp: Number(block.timestamp), owner: owner.toLowerCase(),
    pendingOwner: pendingOwner.toLowerCase(), signer: signer.toLowerCase(), mintingPaused, redemptionsPaused,
    balanceWei: balance.toString(), issuedIds: selected.filter((id, index) => flags[index])};
}

export function safeFailure(error) {
  return error?.name === 'AssertionError' ? error.message : (error?.shortMessage?.split('\n')[0] || error?.message?.split('\n')[0] || 'Unknown operation error')
    .replace(/https?:\/\/\S+/gi, '[endpoint]');
}
