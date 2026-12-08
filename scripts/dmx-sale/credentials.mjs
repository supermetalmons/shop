import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { zeroAddress } from 'viem';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { assertTarotCredentialPin, loadTarotClaimLinks, privateDirectory, readTarotPaidActivationIds } from '../tarot/claimLinks.ts';
import { TAROT_AUTHORIZATION_TTL_SECONDS } from '../../shared/ethereum/tarot.ts';
import { DMX_SEPOLIA_SALE_RELAYER as relayer, pendingOccupancyDigest } from '../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { admin, chainState, checkDrainAnchor, collection, confirmedBlock, digest, ids, idsHash, provider, release, root, safeFailure } from './sepolia.mjs';

export const directory = resolve(root, '.operations/dmx-sale-sepolia-v1');
export const record = name => JSON.parse(readFileSync(resolve(directory, name + '.json'), 'utf8'));
export const has = name => existsSync(resolve(directory, name + '.json'));
export const save = (name, value) => writeJsonOnce(resolve(directory, name + '.json'), value);
const pin = JSON.parse(readFileSync(resolve(root, 'releases/dmx-sepolia-v3/credential-set.json'), 'utf8'));
const scope = "chain_id=11155111 AND contract_address='" + collection + "'";
const selected = new Set(ids);
const sleep = ms => new Promise(done => setTimeout(done, ms));

export function verifyRows(rows) {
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
    prior: digest(originalRows), revoked: rows.filter(row => selected.has(row.token_id) && row.revoked_at_ms !== null).length,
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

export function fenceSql(timestamp) {
  assert.ok(Number.isSafeInteger(timestamp) && timestamp > 0);
  const targeted = scope + ' AND token_id IN (' + ids.join(',') + ')';
  return 'UPDATE tarot_claim_codes SET revoked_at_ms=' + timestamp + ' WHERE ' + targeted + ' AND revoked_at_ms IS NULL' +
    ' AND NOT EXISTS (SELECT 1 FROM dmx_retired_sepolia_deployments WHERE ' + scope + ')' +
    ' AND (SELECT count(*) FROM tarot_claim_codes WHERE ' + scope + ' AND revoked_at_ms IS NULL)=777';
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
    assert.ok(response.ok, 'Sepolia readiness status is unavailable; deploy and verify the signing fence before revocation');
    const status = await response.json().catch(() => { throw new Error('Invalid Sepolia signing-fence status response'); });
    return validateReadiness(status, anchor.tokenId);
  };
  return async () => {
    assert.equal(await client.getChainId(), 11155111, 'Wrong operator nonce RPC chain');
    return observeFenceReadiness(read, () => operatorNonceView(client));
  };
}

function requireReadyNonce(snapshot) {
  assert.equal(snapshot.sponsorshipEnabled, true, 'Sepolia claim sponsorship must be enabled before revocation');
  assert.notEqual(snapshot.nonceStatus, 'untracked', 'Untracked Sepolia relayer nonce; reconcile the chain and journal before revocation');
  assert.ok(snapshot.nonceStatus === 'ready' && typeof snapshot.pendingOccupancySha256 === 'string' && /^[0-9a-f]{64}$/.test(snapshot.pendingOccupancySha256),
    'Could not verify stable Sepolia relayer nonces and transaction hashes; wait and retry');
}

export async function revokeDrainedCredentials(db, timestamp, read) {
  const readiness = await read();
  requireReadyNonce(readiness);
  assert.ok(!readiness.signedReservedPending && !readiness.chainRecoveryRequired, 'The Sepolia relayer changed before revocation; retry');
  db.executeCommand(fenceSql(timestamp));
  return readiness;
}

export async function waitForFenceReadiness(read, wait = sleep) {
  let retries = 0;
  for (;;) {
    const snapshot = await read();
    assert.equal(snapshot.chainRecoveryRequired, 0, 'Sepolia relayer requires recovery; reconcile the signed journal before revoking credentials');
    if (!snapshot.sponsorshipEnabled || snapshot.nonceStatus === 'untracked') requireReadyNonce(snapshot);
    if (snapshot.signedReservedPending) { await wait(15_000); continue; }
    if (snapshot.nonceStatus === 'retry' && retries++ < 2) { await wait(15_000); continue; }
    requireReadyNonce(snapshot);
    return snapshot;
  }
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

async function preflight(client, db, requireOriginalOwner = true) {
  const [state, nonces] = await Promise.all([chainState(client, ids, await confirmedBlock(client)), relayerNonces(client)]);
  if (requireOriginalOwner) {
    assert.equal(state.owner, admin);
    assert.equal(state.pendingOwner, zeroAddress);
  }
  assert.equal(state.signer, release.quoteSigner);
  assert.equal(state.mintingPaused, false);
  const snapshot = readCredentialState(db);
  if (has('fence')) verifyFence(snapshot, record('before-fence'));
  const {rows, ...database} = snapshot;
  assert.equal(database.otherActive, 278);
  return {state, ...nonces, database};
}

export async function freezeCredentialDrain(client, current, journal = {has, record, save}) {
  const previous = journal.has('drain') ? journal.record('drain') : null;
  const drain = previous ?? current;
  await checkDrainAnchor(client, drain, current.state.block);
  assert.deepEqual(drain.eligible, current.eligible, 'Frozen unissued inventory changed since the credential drain');
  if (!previous) journal.save('drain', current);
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
    const result = await preflight(client, db, false);
    console.log(JSON.stringify({selected: ids.length, ...result}, null, 2));
    return;
  }
  if (action === 'fence') {
    const read = readinessReader(credentialRoot, client);
    let readiness = await waitForFenceReadiness(read);
    const {state, nonce, database} = await preflight(client, db);
    if (!has('before-fence')) {
      assert.equal(database.revoked, 0, 'Already revoked credentials without a matching release journal');
      save('before-fence', {chainId: 11155111, collection, idsHash, timestamp: Date.now(), ...database, state, nonce});
    }
    const before = record('before-fence');
    assert.equal(before.collection, collection);
    assert.equal(before.idsHash, idsHash);
    if (database.revoked === 0) {
      assert.equal(database.prior, before.prior, 'Credential baseline changed');
      readiness = await revokeDrainedCredentials(db, before.timestamp, read);
    }
    verifyFence(readCredentialState(db), before);
    if (!has('fence')) save('fence', {observedAt: Date.now(), scopedRevocations: ids.length, activeCredentials: database.otherActive, readiness});
    console.log(JSON.stringify(record('fence')));
    return;
  }
  const before = record('before-fence');
  const requiredTimestamp = Math.ceil(record('fence').observedAt / 1000) + TAROT_AUTHORIZATION_TTL_SECONDS + 30;
  for (;;) {
    const block = await confirmedBlock(client);
    if (Number(block.timestamp) >= requiredTimestamp) break;
    await sleep(Math.min(15, requiredTimestamp - Number(block.timestamp)) * 1000);
  }
  const readiness = await waitForFenceReadiness(readinessReader(credentialRoot, client));
  const {state, nonce} = await preflight(client, db);
  assert.ok(state.timestamp >= requiredTimestamp);
  verifyFence(readCredentialState(db), before);
  const eligible = ids.filter(id => !state.issuedIds.includes(id));
  assert.ok(eligible.length, 'The reserved inventory is exhausted');
  await freezeCredentialDrain(client, {collection, idsHash, eligible, requiredTimestamp, state, relayerNonce: nonce, readiness});
  console.log(JSON.stringify({reserved: ids.length, eligible: eligible.length, confirmedBlock: state.block, relayerNonce: nonce, drained: true}));
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {'credential-root': {type: 'string', default: root}}});
    const [action] = positionals;
    const credentialRoot = resolve(values['credential-root']);
    assert.ok(positionals.length === 1 && ['check','readiness','fence','drain'].includes(action), 'Use check|readiness|fence|drain [--credential-root PATH]');
    if (action === 'check' || action === 'readiness') await run(action, credentialRoot);
    else {
      privateDirectory(directory, root);
      await withMetadataLock(resolve(directory, 'operation.lock'), () => run(action, credentialRoot));
    }
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
