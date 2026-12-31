import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { duplicateCorrectionDefinition as def } from '../../../../shared/ethereum/installedDuplicateCorrection.ts';
import { parseTwinMetadataRequest, twinMetadataCohortHash,
  type TwinMetadataCohortRow, type TwinMetadataMaintenanceRequest } from '../../../../shared/ethereum/twinMetadataMaintenance.ts';
import { appendTwinTrait } from '../../../../shared/ethereum/twinMetadataTrait.ts';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import type { RevealCanonicalMetadata } from '../src/ethereumRevealCatalogTypes.ts';
import { correctRevealMetadata } from '../src/ethereumRevealCorrections.ts';
import type { RevealSql } from '../src/ethereumRevealStore.ts';
import { EthereumTwinMetadataOperation } from '../src/ethereumTwinMetadata.ts';

const digest = (text: string, algorithm = 'sha256') => createHash(algorithm).update(text).digest('hex');
type FakeObject = { body: string; etag: string; customMetadata: Record<string, string> };
const headers = { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' };

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql: RevealSql = { exec(query, ...bindings) {
    assert.match(query.trim(), /^SELECT/);
    const args = bindings.map(b => b instanceof ArrayBuffer ? new Uint8Array(b) : b) as SQLInputValue[];
    const rows = db.prepare(query).all(...args);
    return { toArray: () => rows as never[] };
  } };
  const deployment = { deploymentId: def.deploymentId, chainId: 1, contractAddress: def.contractAddress,
    metadataBaseUri: def.metadataBaseUri, deploymentBlock: def.deploymentBlock, catalogVersion: def.originCatalogVersion,
    effectiveCatalogVersion: '111k-v11', effectiveCatalogSha256: 'a'.repeat(64), revision: 18, catalogRevision: 4 } as EthereumRevealDeployment;
  db.exec(`CREATE TABLE settings(id,ready,catalog_revision,effective_catalog_version,effective_catalog_sha256,candidate_catalog_generation,deployment_json);
    CREATE TABLE reveal_twin_operation(operation_id,cohort_sha256,registry_revision,catalog_revision,group_count,token_count);
    CREATE TABLE reveal_twin_annotations(token_id,painting_id,role,predecessor_json,predecessor_sha256,
      target_json,target_sha256,metadata_revision,etag,published)`);
  db.prepare('INSERT INTO settings VALUES(1,1,4,?,?,NULL,?)').run(deployment.effectiveCatalogVersion!, deployment.effectiveCatalogSha256!, JSON.stringify(deployment));
  const originals = new Map<string, RevealCanonicalMetadata>(), objects = new Map<string, FakeObject>();
  const rows: TwinMetadataCohortRow[] = [];
  for (let i = 0; i < 6; i++) {
    const tokenId = String(i + 9), paintingId = i + 1;
    const role = i % 2 ? 'evil twin' : 'good twin';
    const image = `https://cdn.lil.org/nft/111k/paintings/${paintingId}.png`;
    const json = `{"image":"${image}","attributes":[{"trait_type":"x","value":1.230000000000000000001}]}\n`;
    const target = appendTwinTrait(json, role);
    const etag = digest(json, 'md5'), beforeSha256 = digest(json);
    originals.set(tokenId, { tokenId, category: 'painting', assetId: paintingId, metadataJson: json, targetSha256: beforeSha256,
      assignmentRevision: 1, metadataRevision: 3, allowMissing: false, migration: false, expectedJsons: [],
      artwork: { tokenId, crateTokenId: '111112', name: 'Test painting', category: 'painting', image, metadataRevision: 3,
        aspectRatio: { width: 1, height: 1 }, observation: { transactionHash: '0x'+'1'.repeat(64), blockNumber: 1, blockHash: '0x'+'2'.repeat(64) } } });
    rows.push({ tokenId, paintingId, role, beforeSha256, etag });
    db.prepare('INSERT INTO reveal_twin_annotations VALUES(?,?,?,?,?,?,?,4,?,1)').run(tokenId, paintingId, role, json, beforeSha256, target, digest(target), etag);
    const body = target.replace('"attributes":[', '"attributes":[{"trait_type":"artist","value":"artist"},');
    objects.set(`111k/${tokenId}.json`, { body, etag: digest(body, 'md5'), customMetadata: { sha256: digest(body), revealMetadataRevision: '5' } });
  }
  const identity = { operationId: 'mainnet-revealed-twins-20261119', deploymentId: def.deploymentId,
    expectedRevision: 15, cohortSha256: twinMetadataCohortHash(rows) };
  db.prepare('INSERT INTO reveal_twin_operation VALUES(?,?,15,3,3,6)').run(identity.operationId, identity.cohortSha256);
  const bucket = {
    async get(key: string) {
      const o = objects.get(key);
      return o && { size: Buffer.byteLength(o.body), etag: o.etag, httpMetadata: headers, customMetadata: o.customMetadata,
        arrayBuffer: async () => new TextEncoder().encode(o.body).buffer };
    },
  } as unknown as Pick<R2Bucket, 'get'>;
  function canonical(id: string) {
    const result = new Map([[id, originals.get(id)!]]);
    correctRevealMetadata(sql, result, 'before-artists');
    return result.get(id)!;
  }
  const verifier = new EthereumTwinMetadataOperation({
    sql, canonical, bucket, current: async () => deployment,
    canonicalAfterArtists(id) {
      const previous = canonical(id);
      const metadataJson = previous.metadataJson.replace('"attributes":[', '"attributes":[{"trait_type":"artist","value":"artist"},');
      return { ...previous, metadataJson, targetSha256: digest(metadataJson), metadataRevision: 5 };
    },
  });
  return { identity, db, objects, run: (action: TwinMetadataMaintenanceRequest['action'], after?: number) =>
    verifier.run(parseTwinMetadataRequest({ ...identity, action, ...(after !== undefined && { after }) })) };
}

test('completed twins verify against the original journal and subsequent artist metadata without writes', async t => {
  const f = fixture(t);
  assert.equal((await f.run('inspect')).published, 6);
  const first = await f.run('verify');
  assert.equal(first.registryRevision, 18);
  assert.equal(first.checked, 4);
  assert.equal(first.next, 4);
  const last = await f.run('verify', first.next!);
  assert.equal(last.checked, 2);
  assert.equal(last.next, null);
  await assert.rejects(f.run('verify', 6), /cursor/);
});

test('historical twin RPC refuses writes, cohorts and inconsistent annotation counts', async t => {
  const f = fixture(t);
  for (const invalid of [{ action: 'prepare' }, { action: 'advance' }, { rows: [] }]) {
    assert.throws(() => parseTwinMetadataRequest({ ...f.identity, action: 'inspect', ...invalid }), /scope/);
  }
  f.db.exec('UPDATE reveal_twin_annotations SET published=0');
  await assert.rejects(f.run('verify'), /cohort changed/);
});

test('twin verification detects incorrect bytes, headers and changed cohort roles', async t => {
  const f = fixture(t);
  const obj = f.objects.get('111k/9.json')!;
  const saved = obj.body;
  obj.body = '{}';
  await assert.rejects(f.run('verify'), /conflict/);
  obj.body = saved;
  obj.customMetadata.sha256 = 'b'.repeat(64);
  await assert.rejects(f.run('verify'), /conflict/);
  f.db.exec("UPDATE reveal_twin_annotations SET role=CASE role WHEN 'good twin' THEN 'evil twin' ELSE 'good twin' END");
  await assert.rejects(f.run('inspect'), /cohort changed/);
});
