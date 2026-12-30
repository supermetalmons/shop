import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { duplicateCorrectionDefinition as definition, duplicateCorrectionIdentity as identity } from '../../../../shared/ethereum/installedDuplicateCorrection.ts';
import type { DuplicateCorrectionRequest } from '../../../../shared/ethereum/duplicateCorrection.ts';
import type { DuplicateCorrectionLedgerResult } from '../../../../shared/ethereum/duplicateCorrectionLedger.ts';
import { runDuplicateCorrection } from '../src/ethereumDuplicateCorrectionOperation.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';
import { d1Database } from './commerceD1Harness.ts';

const digest = identity.definitionSha256;
const counts = { groups:1, paintings:2, revealed:1, reserved:0, keptFree:0, toReplace:0, replaced:1, conflicts:0, extraRevealed:0 };
function fixture(t: TestContext) {
  const db = createOpsTestDatabase();
  t.after(() => db.close());
  db.prepare(`INSERT INTO ethereum_reveal_deployments(deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,
    deployment_block,catalog_version,template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,
    activated_at_ms)
    VALUES(?,'111k',1,?,?,?,?,?,?,'active',6,1,1,1,1)`).run(definition.deploymentId, definition.contractAddress, definition.metadataBaseUri,
    definition.deploymentBlock, definition.originCatalogVersion, JSON.stringify({name:'A',description:'A',image:'a',attributes:[]}),
    'f'.repeat(64));
  for (const [catalog, digest] of [['111k-v9', 'a'.repeat(64)], [definition.catalogVersion, definition.manifestSha256]]) {
    db.exec("UPDATE ethereum_reveal_deployments SET catalog_update_id='previous',catalog_update_started_at_ms=1,revision=revision+1");
    db.prepare('UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,catalog_revision=catalog_revision+1,revision=revision+1').run(catalog,digest);
    db.exec('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=revision+1');
  }
  const journal = { expectedRevision: Number(identity.expectedRevision), sourceCatalogRevision: identity.sourceCatalogRevision, definitionSha256: digest };
  const result: DuplicateCorrectionLedgerResult = { operationId: identity.operationId, definitionSha256: digest, applied: true, appliedAtMs: 100,
    catalogRevision: 3, totals: counts, pools: [], blocks: [] };
  const host = {
    storage: { get: async (key: string) => {
      assert.equal(key, `duplicate-correction:${identity.operationId}`);
      return journal;
    } } as unknown as Pick<DurableObjectStorage, 'get'>,
    db: d1Database(db, call => assert.match(call.sql.trim(), /^SELECT/)),
    ledger: () => result,
  };
  function complete() {
    db.prepare("UPDATE ethereum_reveal_deployments SET catalog_update_id=?,catalog_update_started_at_ms=1,revision=revision+1").run(identity.operationId);
    db.exec("UPDATE ethereum_reveal_deployments SET catalog_revision=catalog_revision+1,revision=revision+1");
    db.exec('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=revision+1');
  }
  return { db, complete, result, journal, run: (action: DuplicateCorrectionRequest['action']) =>
    runDuplicateCorrection(host, definition, { ...identity, action }) };
}

test('historical duplicate correction requires a completed registry cutover and matching original ledger', async t => {
  const f = fixture(t);
  await assert.rejects(f.run('inspect'), /cutover is incomplete/);
  f.complete();
  assert.equal((await f.run('verify')).phase, 'complete');
  f.result.catalogRevision++;
  await assert.rejects(f.run('verify'), /registry and ledger disagree/);
  f.journal.expectedRevision--;
  await assert.rejects(f.run('inspect'), /journal missing or changed/);
});

test('duplicate correction history remains read-only after later catalog releases', async t => {
  const f = fixture(t);
  f.complete();
  f.db.exec("UPDATE ethereum_reveal_deployments SET catalog_update_id='new-mixed',catalog_update_started_at_ms=2,revision=revision+1");
  f.db.prepare('UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,catalog_revision=catalog_revision+1,revision=revision+1')
    .run('111k-v11','b'.repeat(64));
  f.db.exec('UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,revision=revision+1');
  const before = f.db.prepare('SELECT total_changes() AS n').get()!.n;
  for (const action of ['inspect', 'verify'] as const) {
    const result = await f.run(action);
    assert.equal(result.phase, 'complete');
    assert.equal(result.catalogRevision, 4);
    assert.equal(result.registryRevision, 18);
    assert.equal(result.ledger.catalogRevision, 3);
  }
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get()!.n, before);
  f.db.exec("UPDATE ethereum_reveal_deployments SET state='paused',revision=revision+1,updated_at_ms=2");
  await assert.rejects(f.run('inspect'), /identity or readiness/);
});
