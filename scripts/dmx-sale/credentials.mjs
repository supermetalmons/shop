import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { zeroAddress } from 'viem';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { privateDirectory, writeTarotJsonOnce } from '../tarot/claimLinks.ts';
import { TAROT_AUTHORIZATION_TTL_SECONDS } from '../../shared/ethereum/tarot.ts';
import { admin, chainState, collection, confirmedBlock, digest, ids, idsHash, provider, release, root, safeFailure } from './sepolia.mjs';

export const directory = resolve(root, '.operations/dmx-sale-sepolia-v1');
export const record = name => JSON.parse(readFileSync(resolve(directory, name + '.json'), 'utf8'));
export const has = name => existsSync(resolve(directory, name + '.json'));
export const save = (name, value) => writeTarotJsonOnce(resolve(directory, name + '.json'), value);
const pin = JSON.parse(readFileSync(resolve(root, 'releases/dmx-sepolia-v3/credential-set.json'), 'utf8'));
const scope = "chain_id=11155111 AND contract_address='" + collection + "'";
const relayer = '0x0af969392e7598e577c2623bbef9c141fb505c3d';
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
  return {
    integrity: digest(rows.map(row => [row.token_id, row.code_hash, row.created_at_ms])),
    controls: digest(rows.filter(row => !selected.has(row.token_id))),
    prior: digest(rows), revoked: rows.filter(row => selected.has(row.token_id) && row.revoked_at_ms !== null).length,
    otherActive: rows.filter(row => !selected.has(row.token_id) && row.revoked_at_ms === null).length,
  };
}

export function readCredentialState(db) {
  const queries = db.queryBatch({
    rows: 'SELECT token_id,code_hash,created_at_ms,revoked_at_ms FROM tarot_claim_codes WHERE ' + scope + ' ORDER BY token_id',
    retired: 'SELECT 1 FROM dmx_retired_sepolia_deployments WHERE ' + scope,
  });
  assert.equal(queries.retired.length, 0, 'Sepolia collection is retired');
  return {...verifyRows(queries.rows), rows: queries.rows};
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
  assert.equal(snapshot.revoked, ids.length, 'Incomplete Sepolia fence');
  assert.ok(snapshot.rows.filter(row => selected.has(row.token_id)).every(row => row.revoked_at_ms === before.timestamp),
    'Scoped revocation timestamps mismatch');
}

async function relayerNonce(client) {
  const [latest, pending] = await Promise.all(['latest', 'pending'].map(blockTag =>
    client.getTransactionCount({address: relayer, blockTag})));
  assert.equal(pending, latest, 'Sepolia relayer has a pending nonce; retry after confirmation');
  return latest;
}

async function preflight(client, db, requireOriginalOwner = true) {
  const [state, nonce] = await Promise.all([chainState(client, ids, await confirmedBlock(client)), relayerNonce(client)]);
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
  return {state, nonce, database};
}

async function run(action) {
  const client = provider();
  loadD1Credentials(root);
  const db = createD1MaintenanceRunner('ops');
  if (action === 'check') {
    const result = await preflight(client, db, false);
    console.log(JSON.stringify({selected: ids.length, ...result}, null, 2));
    return;
  }
  if (action === 'fence') {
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
      db.executeCommand(fenceSql(before.timestamp));
    }
    verifyFence(readCredentialState(db), before);
    if (!has('fence')) save('fence', {observedAt: Date.now(), scopedRevocations: ids.length, activeCredentials: database.otherActive});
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
  const {state, nonce} = await preflight(client, db);
  assert.ok(state.timestamp >= requiredTimestamp);
  verifyFence(readCredentialState(db), before);
  const eligible = ids.filter(id => !state.issuedIds.includes(id));
  assert.ok(eligible.length, 'The reserved inventory is exhausted');
  if (!has('drain')) save('drain', {collection, idsHash, eligible, requiredTimestamp, state, relayerNonce: nonce});
  assert.deepEqual(record('drain').eligible, eligible, 'Frozen unissued inventory changed since the credential drain');
  console.log(JSON.stringify({reserved: ids.length, eligible: eligible.length, confirmedBlock: state.block, relayerNonce: nonce, drained: true}));
}

if (import.meta.main) {
  try {
    const [action] = process.argv.slice(2);
    assert.ok(process.argv.length === 3 && ['check','fence','drain'].includes(action), 'Use check|fence|drain');
    if (action === 'check') await run(action);
    else {
      privateDirectory(directory, root);
      await withMetadataLock(resolve(directory, 'operation.lock'), () => run(action));
    }
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
