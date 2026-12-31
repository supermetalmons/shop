import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { assertTarotCredentialPin, loadTarotClaimLinks, readTarotPaidActivationIds } from '../tarot/claimLinks.ts';
import { DMX_SEPOLIA_SALE_RELAYER as relayer, pendingOccupancyDigest } from '../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { chainState, collection, confirmedBlock, digest, ids, idsHash, provider, release, root, safeFailure } from './sepolia.mjs';

const directory = resolve(root, '.operations/dmx-sale-sepolia-v1');
export const record = name => JSON.parse(readFileSync(resolve(directory, name + '.json'), 'utf8'));
const pin = JSON.parse(readFileSync(resolve(root, 'releases/dmx-sepolia-v3/credential-set.json'), 'utf8'));
const scope = "chain_id=11155111 AND contract_address='" + collection + "'";
const selected = new Set(ids);

function verifyRows(rows) {
  assert.ok(rows.length === 777 && rows.every((row, i) => row.token_id === i + 1 &&
    /^[0-9a-f]{64}$/.test(row.code_hash)), 'Incomplete Sepolia credential set');
  const credentials = rows.map(row => ({tokenId: row.token_id, codeHash: row.code_hash}));
  const fingerprint = createHash('sha256').update('mons:tarot:credential-set:v1\n').update(JSON.stringify({
    version: 1, chainId: 11155111, contractAddress: collection, credentialCount: 777, credentials,
  })).digest('hex');
  assert.equal(fingerprint, pin.credentialSetSha256, 'Sepolia credential fingerprint mismatch');
  const originalRows = rows.map(({token_id,code_hash,created_at_ms,revoked_at_ms}) => ({token_id,code_hash,created_at_ms,revoked_at_ms}));
  return {
    integrity: digest(rows.map(row => [row.token_id, row.code_hash, row.created_at_ms])),
    controls: digest(originalRows.filter(row => !selected.has(row.token_id))),
    revoked: rows.filter(row => selected.has(row.token_id) && row.revoked_at_ms !== null).length,
    activated: rows.filter(row => selected.has(row.token_id) && row.revoked_at_ms === null && row.paid_allocation_valid === 1).length,
    otherActive: rows.filter(row => !selected.has(row.token_id) && row.revoked_at_ms === null).length,
  };
}

export function readCredentialState(db) {
  const queries = db.queryBatch({
    rows: 'SELECT token_id,code_hash,created_at_ms,revoked_at_ms FROM tarot_claim_codes WHERE ' + scope + ' ORDER BY token_id',
    retired: 'SELECT 1 FROM dmx_retired_sepolia_deployments WHERE ' + scope,
  });
  assert.equal(queries.retired.length, 0, 'Sepolia collection is retired');
  const activated = readTarotPaidActivationIds(11155111, collection, db);
  const rows = queries.rows.map(row => activated.has(row.token_id) ? {...row, paid_allocation_valid: 1} : row);
  return {...verifyRows(rows), rows};
}

export function verifyFence(snapshot, before) {
  assert.equal(snapshot.integrity, before.integrity, 'Credential identity changed');
  assert.equal(snapshot.controls, before.controls, 'A non-sale credential changed');
  assert.equal(snapshot.revoked + (snapshot.activated ?? 0), ids.length, 'Incomplete Sepolia fence');
  assert.ok(snapshot.rows.filter(row => selected.has(row.token_id)).every(row => row.revoked_at_ms === before.timestamp ||
    row.revoked_at_ms === null && row.paid_allocation_valid === 1),
    'Scoped revocation timestamps mismatch');
}

export function validateReadiness(value, anchorId) {
  const readiness = value?.saleFence;
  const nonce = text => typeof text === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(text) && BigInt(text) < 2n ** 64n;
  assert.ok((readiness?.paidAllocationVersion === undefined || readiness.paidAllocationVersion === 1 &&
    Number.isSafeInteger(readiness.paidAllocatedPending) && readiness.paidAllocatedPending >= 0 && readiness.paidAllocatedPending <= ids.length) &&
    value?.config?.chainId === 11155111 && value.config.contractAddress === collection &&
    typeof value.config.enabled === 'boolean' && typeof readiness?.sponsorshipEnabled === 'boolean' &&
    (!readiness.sponsorshipEnabled || value.config.enabled) &&
    value.config.testnet === true && Number.isInteger(anchorId) && anchorId >= 1 && anchorId <= 777 &&
    value.tokenId === anchorId && !selected.has(anchorId) && readiness?.version === 1 && readiness.chainId === 11155111 &&
    readiness.collection === collection && readiness.poolSha256 === idsHash && readiness.count === ids.length &&
    readiness.relayerAddress === relayer && Number.isSafeInteger(readiness.signedReservedPending) &&
    readiness.signedReservedPending >= 0 && readiness.signedReservedPending <= ids.length &&
    Number.isSafeInteger(readiness.chainRecoveryRequired) && readiness.chainRecoveryRequired >= 0 &&
    nonce(readiness.latestNonce) && nonce(readiness.pendingNonce) && (readiness.journalNextNonce === null || nonce(readiness.journalNextNonce)) &&
    ['ready','retry','untracked'].includes(readiness.nonceStatus) &&
    (readiness.nonceStatus === 'ready' ? typeof readiness.pendingOccupancySha256 === 'string' && /^[0-9a-f]{64}$/.test(readiness.pendingOccupancySha256) &&
      (readiness.latestNonce !== readiness.pendingNonce || readiness.pendingOccupancySha256 === pendingOccupancyDigest(readiness.latestNonce, readiness.pendingNonce, []))
      : readiness.pendingOccupancySha256 === null) &&
    (readiness.nonceStatus !== 'ready' || (BigInt(readiness.latestNonce) <= BigInt(readiness.pendingNonce) &&
      readiness.pendingNonce === (readiness.journalNextNonce ?? readiness.latestNonce))),
    'Missing or incorrect Sepolia relayer signing-fence attestation; verify the deployed API and relayer');
  return {version: 1, chainId: 11155111, collection, poolSha256: idsHash, count: ids.length, relayerAddress: relayer,
    sponsorshipEnabled: readiness.sponsorshipEnabled, signedReservedPending: readiness.signedReservedPending, chainRecoveryRequired: readiness.chainRecoveryRequired,
    ...(readiness.paidAllocationVersion === 1 ? {paidAllocationVersion: 1, paidAllocatedPending: readiness.paidAllocatedPending} : {}),
    latestNonce: readiness.latestNonce, pendingNonce: readiness.pendingNonce, pendingOccupancySha256: readiness.pendingOccupancySha256, journalNextNonce: readiness.journalNextNonce, nonceStatus: readiness.nonceStatus};
}

export async function observeFenceReadiness(read, readNonces) {
  const before = await readNonces();
  const readiness = await read();
  const after = await readNonces();
  if (before.nonce !== after.nonce || before.pendingNonce !== after.pendingNonce ||
    String(after.nonce) !== readiness.latestNonce || String(after.pendingNonce) !== readiness.pendingNonce ||
    readiness.nonceStatus === 'ready' && (!readiness.pendingOccupancySha256 || before.pendingOccupancySha256 !== readiness.pendingOccupancySha256 ||
      after.pendingOccupancySha256 !== readiness.pendingOccupancySha256)) return {...readiness, nonceStatus: 'retry', pendingOccupancySha256: null};
  return readiness;
}

function readinessReader(credentialRoot, client) {
  const manifest = loadTarotClaimLinks(resolve(credentialRoot, '.operations/dmx-sepolia-v3'), credentialRoot);
  assertTarotCredentialPin(manifest, pin);
  const anchor = manifest.links.find(link => !selected.has(link.tokenId));
  const read = async () => {
    const response = await fetch('https://mons.shop/api/ethereum/tarot/status', {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000),
      headers: {Origin: 'https://mons.shop', 'Content-Type': 'application/json', 'X-Mons-CSRF': '1'},
      body: JSON.stringify({testnet: true, tokenId: anchor.tokenId, code: anchor.code, includeSaleFence: true, background: true}),
    });
    assert.ok(response.ok, 'Sepolia readiness status is unavailable');
    const status = await response.json().catch(() => { throw new Error('Invalid Sepolia signing-fence status response'); });
    return validateReadiness(status, anchor.tokenId);
  };
  return async () => {
    assert.equal(await client.getChainId(), 11155111, 'Wrong operator nonce RPC chain');
    return observeFenceReadiness(read, () => operatorNonceView(client));
  };
}

function requireReadyNonce(snapshot) {
  assert.equal(snapshot.sponsorshipEnabled, true, 'Sepolia claim sponsorship must be enabled');
  assert.notEqual(snapshot.nonceStatus, 'untracked', 'Untracked Sepolia relayer nonce; reconcile the chain and journal');
  assert.ok(snapshot.nonceStatus === 'ready' && typeof snapshot.pendingOccupancySha256 === 'string' && /^[0-9a-f]{64}$/.test(snapshot.pendingOccupancySha256),
    'Could not verify stable Sepolia relayer nonces and transaction hashes; wait and retry');
}

async function relayerNonces(client) {
  const [latest, pending] = await Promise.all(['latest', 'pending'].map(blockTag =>
    client.getTransactionCount({address: relayer, blockTag})));
  return {nonce: latest, pendingNonce: pending};
}

export async function operatorNonceView(client) {
  const counters = await relayerNonces(client);
  const latest = String(counters.nonce), pending = String(counters.pendingNonce);
  const view = pendingOccupancySha256 => ({...counters, pendingOccupancySha256});
  if (counters.nonce === counters.pendingNonce) return view(pendingOccupancyDigest(latest, pending, []));
  if (counters.pendingNonce < counters.nonce) return view(null);
  const read = (tag, full) => client.request({method: 'eth_getBlockByNumber', params: [tag, full]});
  let head, candidate;
  try { [head, candidate] = await Promise.all([read('latest', false), read('pending', true)]); }
  catch { return view(null); }
  const hex = value => typeof value === 'string' && /^0x[0-9a-f]{1,16}$/i.test(value);
  if (!hex(head?.number) || typeof head.hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(head.hash) ||
    typeof candidate?.parentHash !== 'string' || candidate.parentHash.toLowerCase() !== head.hash.toLowerCase() ||
    candidate.number !== null && (!hex(candidate.number) || BigInt(candidate.number) !== BigInt(head.number) + 1n) ||
    !Array.isArray(candidate.transactions) || candidate.transactions.length > 16_384) return view(null);
  const occupants = [];
  for (const tx of candidate.transactions) {
    if (typeof tx?.from !== 'string' || !/^0x[0-9a-f]{40}$/i.test(tx.from)) return view(null);
    if (tx.from.toLowerCase() !== relayer) continue;
    if (!hex(tx.nonce)) return view(null);
    occupants.push({nonce: BigInt(tx.nonce).toString(), hash: tx.hash});
  }
  return view(pendingOccupancyDigest(latest, pending, occupants, head.hash));
}

async function preflight(client, db) {
  const [state, nonces] = await Promise.all([chainState(client, ids, await confirmedBlock(client)), relayerNonces(client)]);
  assert.equal(state.signer, release.quoteSigner);
  assert.equal(state.mintingPaused, false);
  const snapshot = readCredentialState(db);
  verifyFence(snapshot, record('before-fence'));
  const {rows, ...database} = snapshot;
  assert.equal(database.otherActive, 278);
  return {state, ...nonces, database};
}

async function run(action, credentialRoot) {
  const client = provider();
  if (action === 'readiness') {
    const result = await readinessReader(credentialRoot, client)();
    console.log(JSON.stringify(result));
    requireReadyNonce(result);
    assert.ok(!result.signedReservedPending && !result.chainRecoveryRequired, 'Sepolia relayer signing fence is not drained');
    return;
  }
  loadD1Credentials(root);
  const db = createD1MaintenanceRunner('ops');
  if (action === 'check') {
    const result = await preflight(client, db);
    console.log(JSON.stringify({selected: ids.length, ...result}, null, 2));
  }
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {'credential-root': {type: 'string', default: root}}});
    const [action] = positionals;
    const credentialRoot = resolve(values['credential-root']);
    assert.ok(positionals.length === 1 && ['check','readiness'].includes(action), 'Use check|readiness [--credential-root PATH]');
    await run(action, credentialRoot);
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
