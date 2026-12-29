import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseEthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { isSupportedRevealDeployment } from '../src/ethereumRevealCatalog.ts';
import { bundledRevealOrigin } from '../src/ethereumRevealCollectionBlocks.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';

const firstHash = 'a'.repeat(64);
const otherHash = 'b'.repeat(64);

function register(db: DatabaseSync, id: number, version: string, state = 'active') {
  db.prepare(`INSERT INTO ethereum_reveal_deployments
    (deployment_id,drop_id,chain_id,contract_address,metadata_base_uri,deployment_block,catalog_version,
      template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms)
    VALUES(?,'111k_devnet',11155111,?,?,100,?,?,?,?,3,1,3,?,?)`).run(
    'old-' + id, '0x' + id.toString(16).padStart(40, '0'), 'https://cdn.mons.shop/111k-sepolia/old-' + id + '/',
    version, JSON.stringify({ name: 'fixture', description: '', image: 'placeholder', attributes: [] }), firstHash, state,
    state === 'provisioning' ? null : 2, state === 'active' || state === 'paused' ? 3 : null);
}

function amend(db: DatabaseSync, id: number, version: string, digest: string) {
  const deployment = 'old-' + id;
  db.prepare(`UPDATE ethereum_reveal_deployments SET catalog_update_id='prior',catalog_update_started_at_ms=4,
    revision=revision+1 WHERE deployment_id=?`).run(deployment);
  db.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?,effective_catalog_sha256=?,
    catalog_revision=catalog_revision+1,revision=revision+1,catalog_update_id=NULL,catalog_update_started_at_ms=NULL
    WHERE deployment_id=?`).run(version, digest, deployment);
}

function retire(db: DatabaseSync, id: number, replacement: number) {
  db.prepare("UPDATE ethereum_reveal_deployments SET state='paused',revision=revision+1 WHERE deployment_id=?").run('old-' + id);
  db.prepare(`UPDATE ethereum_reveal_deployments SET retired_at_ms=8,replacement_deployment_id=?,revision=revision+1
    WHERE deployment_id=?`).run('old-' + replacement, 'old-' + id);
}

function row(db: DatabaseSync, id: number) {
  return parseEthereumRevealDeployment(db.prepare('SELECT * FROM ethereum_reveal_deployments WHERE deployment_id=?').get('old-' + id)!);
}

function reservation(db: DatabaseSync, version: string) {
  return db.prepare(`SELECT catalog_version AS catalogVersion,manifest_sha256 AS manifestSha256,
    collection_blocks_sha256 AS collectionBlocksSha256 FROM ethereum_reveal_catalog_versions WHERE catalog_version=?`).get(version);
}

test('migration pins the exact historical v5–v22 origin identities without changing deployment state or revision', () => {
  const states = ['provisioning', 'ready', 'active', 'paused'];
  using db = createOpsTestDatabase(41, (database, migration) => {
    if (migration !== 40) return;
    for (let i = 5; i <= 22; i++) register(database, i, '111k-v' + i, states[(i - 5) % states.length]);
    register(database, 4, '111k-v4', 'paused');
  });
  for (let i = 5; i <= 22; i++) {
    const version = '111k-v' + i;
    const expected = bundledRevealOrigin(version)!;
    const deployment = row(db, i);
    assert.deepEqual({ ...reservation(db, version) }, expected);
    assert.equal(deployment.originManifestSha256, expected.manifestSha256);
    assert.equal(deployment.originCollectionBlocksSha256, expected.collectionBlocksSha256);
    assert.equal(deployment.state, states[(i - 5) % states.length]);
    assert.equal(deployment.revision, 3);
    assert.equal(deployment.catalogRevision, 0);
    assert.equal(deployment.updatedAtMs, 3);
    assert.equal(isSupportedRevealDeployment(deployment), true);
    assert.equal(isSupportedRevealDeployment({ ...deployment, originManifestSha256: otherHash }), false);
  }
  assert.equal(row(db, 4).originManifestSha256, undefined);
  assert.equal(row(db, 4).originCollectionBlocksSha256, undefined);
  assert.equal(reservation(db, '111k-v4'), undefined);
  assert.throws(() => db.exec('UPDATE ethereum_reveal_deployments SET origin_manifest_sha256=NULL,origin_collection_blocks_sha256=NULL'), /immutable/);
});

test('legacy effective manifests survive upgrades and retirement without inventing missing collection-block checksums', () => {
  const effective = bundledRevealOrigin('111k-v18')!;
  using db = createOpsTestDatabase(41, (database, migration) => {
    if (migration !== 40) return;
    register(database, 1, '111k-v5');
    register(database, 2, '111k-v8');
    register(database, 3, '111k-v4');
    amend(database, 1, effective.catalogVersion, effective.manifestSha256);
    retire(database, 1, 2);
    amend(database, 3, '111k-v98', firstHash);
  });
  assert.deepEqual({ ...reservation(db, effective.catalogVersion) }, effective);
  assert.equal(row(db, 1).retiredAtMs, 8);
  assert.equal(row(db, 3).originManifestSha256, undefined);
  assert.equal(reservation(db, '111k-v98'), undefined);
  const reserve = db.prepare('INSERT INTO ethereum_reveal_catalog_versions VALUES(?,?,?) ON CONFLICT(catalog_version) DO NOTHING');
  assert.throws(() => reserve.run(effective.catalogVersion, effective.manifestSha256, otherHash), /different manifest or collection blocks/);
  amend(db, 3, '111k-v99', otherHash);
  amend(db, 3, '111k-v100', firstHash);
  retire(db, 3, 2);
  assert.throws(() => reserve.run('111k-v98', otherHash, firstHash), /legacy effective manifest/);
  assert.throws(() => reserve.run('111k-v99', firstHash, otherHash), /legacy effective manifest/);
  assert.throws(() => db.exec('DELETE FROM ethereum_reveal_legacy_catalog_manifests'), /permanent/);
  assert.throws(() => db.exec('UPDATE ethereum_reveal_legacy_catalog_manifests SET manifest_sha256=manifest_sha256'), /immutable/);
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO ethereum_reveal_legacy_catalog_manifests VALUES(?,?)')
    .run('111k-v98', otherHash), /different manifest/);
  reserve.run('111k-v98', firstHash, otherHash);
  assert.equal(reservation(db, '111k-v98')?.manifestSha256, firstHash);
  assert.throws(() => amend(db, 2, '111k-v98', otherHash), /different manifest/);
  assert.equal(row(db, 2).catalogRevision, 0);
});

test('migration aborts on contradictory historical manifests and known bundled identities', () => {
  for (const conflict of ['legacy', 'bundled']) {
    assert.throws(() => createOpsTestDatabase(41, (db, migration) => {
      if (migration !== 40) return;
      register(db, 1, '111k-v5');
      register(db, 2, '111k-v6');
      amend(db, 1, conflict === 'bundled' ? '111k-v7' : '111k-v98', firstHash);
      if (conflict === 'legacy') amend(db, 2, '111k-v98', otherHash);
    }), /different manifest|legacy effective manifest/, conflict);
  }
});

test('an old Worker cannot complete a new unpinned provisioning row during rollout', () => {
  using db = createOpsTestDatabase();
  const origin = bundledRevealOrigin('111k-v5')!;
  register(db, 1, origin.catalogVersion, 'provisioning');
  const ready = () => db.exec(`UPDATE ethereum_reveal_deployments SET state='ready',provisioned_at_ms=4,revision=revision+1
    WHERE state='provisioning'`);
  assert.throws(ready, /pinned catalog origin/);
  assert.equal(row(db, 1).state, 'provisioning');
  assert.equal(row(db, 1).revision, 3);
  db.prepare('UPDATE ethereum_reveal_deployments SET origin_manifest_sha256=?,origin_collection_blocks_sha256=?')
    .run(origin.manifestSha256, origin.collectionBlocksSha256);
  ready();
  assert.equal(row(db, 1).state, 'ready');
  assert.equal(row(db, 1).revision, 4);
  assert.deepEqual({ ...reservation(db, origin.catalogVersion) }, origin);
  assert.throws(() => register(db, 2, origin.catalogVersion, 'provisioning'), /requires the original manifest/);
});
