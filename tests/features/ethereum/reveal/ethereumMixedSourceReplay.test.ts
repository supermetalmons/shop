import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import v18 from '../../../../releases/111k-catalog-v18/preflight.json';
import type { MixedReleasePolicy } from '../../../../scripts/ethereum-metadata/mixedAllocation.ts';
import type { ArtworkSource } from '../../../../scripts/ethereum-metadata/ownerHatchingCatalog.ts';
import { mixedReleaseFileCommand } from '../../../../scripts/ethereum-metadata/promoteMixedRelease.ts';
import { releaseInput } from '../../../../scripts/shared/workerReleaseInputs.ts';
import releases from '../../../../shared/ethereum/mixedAllocationReleases.json';
import { getRevealCatalogDescriptor } from '../../../../shared/ethereum/revealCatalogRegistry.ts';

async function familyFixture(t: TestContext, archive: string, family: string, policy: MixedReleasePolicy) {
  const dir = await mkdtemp(join(tmpdir(), 'mixed-source-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const complete: ArtworkSource = JSON.parse(await readFile(archive, 'utf8'));
  const rows = Object.fromEntries(Object.entries(complete).filter(([path]) => path.startsWith(family + '/')));
  const source = join(dir, family + '.json');
  const policyPath = join(dir, 'policy.json');
  await writeFile(policyPath, JSON.stringify(policy));
  await writeFile(source, JSON.stringify(rows));
  const inspect = (...args: string[]) => mixedReleaseFileCommand('inspect', ['--policy', policyPath, '--source', source, ...args]);
  return { rows, source, inspect };
}

test('v5 family inspection uses the source archived with v6 and honors an explicit predecessor source', async t => {
  const archive = releaseInput('111k-catalog-v6', 'predecessor-source.json');
  const predecessor = getRevealCatalogDescriptor('111k-v5')!;
  const { inspect } = await familyFixture(t, archive, '3d', {
    batchId: 'v5-ordinary', deploymentId: 'replay', chainId: 11155111, contractAddress: '0x' + 'a'.repeat(40),
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/replay/', deploymentBlock: 1,
    originCatalogVersion: predecessor.catalogVersion, predecessor, targetVersion: predecessor.catalogVersion,
    quotas: [], ordinaryCount: 1,
  });
  const explicit = await inspect('--predecessor-source', archive);
  assert.deepEqual(explicit.catalog, predecessor);
  assert.equal(explicit.ordinaryCount, 1);
  assert.deepEqual(await inspect(), explicit);
  await assert.rejects(inspect('--predecessor-source', releaseInput('111k-catalog-v9', 'source.json.gz')), /checksum|does not match|differs/i);
});

test('v18 painting replay restores the published source order and rejects edits to the added block', async t => {
  const release = releases.find(row => row.batchId === v18.batchId)!;
  const { batchId, deploymentId, chainId, contractAddress, metadataBaseUri, deploymentBlock, originCatalogVersion, predecessor } = release;
  const { rows, source, inspect } = await familyFixture(t, releaseInput('111k-catalog-v18', 'original-input.json'), 'paintings', {
    batchId, deploymentId, chainId, contractAddress, metadataBaseUri, deploymentBlock, originCatalogVersion, predecessor,
    targetVersion: release.target.catalogVersion, quotas: [{ collections: ['Toy Wife Machine'], ownerCount: 81 }],
  });
  const result = await inspect();
  assert.deepEqual(result.catalog, v18.catalog.target);
  assert.equal(result.sourceSha256, v18.sourceSha256);
  assert.equal(result.definitionSha256, v18.definitionSha256);
  const added = Object.values(rows).find(row => row[2] === 'Toy Wife Machine')!;
  added[0]++;
  await writeFile(source, JSON.stringify(rows));
  await assert.rejects(inspect(), /changed|differs|does not match|already bound/i);
});
