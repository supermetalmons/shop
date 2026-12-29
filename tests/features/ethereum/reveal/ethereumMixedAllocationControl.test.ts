import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { getInstalledMixedAllocation } from '../../../../shared/ethereum/installedMixedAllocation.ts';
import { MIXED_MAINNET_BATCH_ID } from '../../../../shared/ethereum/mixedAllocation20261117.ts';
import { type MixedAllocationMaintenanceRequest, type MixedAllocationMaintenanceResult } from '../../../../shared/ethereum/mixedAllocationMaintenance.ts';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { computeRevealCatalogDescriptor } from '../../../../shared/ethereum/revealAssetCatalog.ts';
import { mixedAllocationCounts, mixedReleaseBlockData, mixedReleaseBlockHash } from '../../../../shared/ethereum/revealMixedAllocation.ts';
import { bundledCollectionBlocks } from '../../../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import { ASSET_DIRECTORY, encodeRevealCatalog } from '../../../../scripts/ethereum-metadata/revealCatalogHistory.ts';
import { mixedAllocationControlMain as command, readPromotedRelease } from '../../../../scripts/ops/ethereumMixedAllocationControl.ts';
import { withEthereumRevealMaintenance } from '../../../../scripts/shared/ethereumRevealMaintenance.ts';
import { mockMethod } from '../../../helpers/mockMethod.ts';

function mixedAllocationControlMain(args: string[], dependencies: Parameters<typeof command>[1]) {
  return command([...args, '--batch-id', MIXED_MAINNET_BATCH_ID, '--deployment-id', 'mainnet-v1'], dependencies);
}

const { definition } = getInstalledMixedAllocation();
const deployment: EthereumRevealDeployment = {
  deploymentId: 'mainnet-v1', dropId: '111k', chainId: 1, contractAddress: '0x08cded8258730bda384ff198001e47a1b50f7f9d',
  metadataBaseUri: 'https://cdn.mons.shop/111k/', deploymentBlock: 26387160, catalogVersion: '111k-v8',
  templateJson: '{}', templateSha256: 'a'.repeat(64), state: 'active', revision: 9, createdAtMs: 1, updatedAtMs: 3,
  activatedAtMs: 3, provisionedAtMs: 2, lastError: null, effectiveCatalogVersion: definition.predecessor.catalogVersion,
  effectiveCatalogSha256: definition.predecessor.manifestSha256, catalogRevision: 1, catalogUpdateId: null,
};
function status(override: Partial<MixedAllocationMaintenanceResult> = {}): MixedAllocationMaintenanceResult {
  return { deploymentId: 'mainnet-v1', batchId: MIXED_MAINNET_BATCH_ID, phase: 'unstarted', readyCount: 424,
    grailCount: 424, candidates: 500, scanned: 500, total: 500, staged: 6586,
    generationSeeded: 111111, futureCount: 6162, activationChecked: 424, activationSelected: 424, published: 424,
    hatched: 2, retrying: 0, conflicts: 0, pendingEnrichment: 0, failedEnrichment: 0,
    verificationPasses: 0, verificationInProgress: false, observationUntilMs: null, retryAfterMs: 1, complete: false,
    registryRevision: 9, catalogRevision: 1, catalogUpdateId: null, targetVersion: definition.target.catalogVersion,
    targetSha256: definition.target.manifestSha256, sourceSha256: definition.sourceSha256, ...override };
}
async function journalPath(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'mixed-operator-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return join(dir,'mainnet.journal.json');
}

test('a single process sees the newly promoted batch and rejects conflicting descriptors or collection blocks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mixed-promotion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'shared/ethereum');
  await mkdir(directory, { recursive: true });
  const save = (name: string, value: unknown) => writeFile(join(directory, name + '.json'), JSON.stringify(value));
  const { definition, targetCatalog } = getInstalledMixedAllocation('mainnet-mixed-v11-20261119');
  const catalog = { ...targetCatalog, catalogVersion: '111k-v987654321' };
  const target = computeRevealCatalogDescriptor(catalog);
  const { binding, ranges } = mixedReleaseBlockData(bundledCollectionBlocks, definition.target);
  const blocks = { version: 1 as const, source: catalog.source, catalogs: [{ ...binding, ...target }], ranges };
  await mkdir(join(root, ASSET_DIRECTORY), { recursive: true });
  const blocksPath = join(root, ASSET_DIRECTORY, 'collection-blocks.json');
  const batchId = 'newly-promoted';
  const release = { ...definition, target, batchId, collectionBlocksSha256: mixedReleaseBlockHash(blocks, target) };
  await save('mixedAllocationReleases', []);
  assert.throws(() => readPromotedRelease(batchId, root), /Unknown or conflicting/);
  await save('mixedAllocationReleases', [release]);
  await save('revealCatalogCurrent', encodeRevealCatalog(catalog, target));
  await save('revealCatalog', target);
  await writeFile(blocksPath, JSON.stringify(blocks));
  assert.deepEqual(readPromotedRelease(batchId, root), { definition: release, targetCatalog: catalog });
  await save('revealCatalog', definition.target);
  assert.throws(() => readPromotedRelease(batchId, root), /descriptor/);
  await save('revealCatalog', target);
  await writeFile(blocksPath, JSON.stringify({ ...blocks, catalogs: [binding] }));
  assert.throws(() => readPromotedRelease(batchId, root), /collection block binding/);
  ranges.painting[0][1] = 'Changed after promotion';
  await writeFile(blocksPath, JSON.stringify(blocks));
  assert.throws(() => readPromotedRelease(batchId, root), /collection blocks/);
});

test('apply rechecks promoted blocks when the package digest comes only from the journal', async t => {
  const path = await journalPath(t);
  const batchId = 'mainnet-mixed-v11-20261119';
  const { definition: release } = getInstalledMixedAllocation(batchId);
  const { predecessor, target, sourceSha256 } = release;
  const { readyCount, preassignedCount, futureCount } = mixedAllocationCounts(release);
  const packageSha256 = 'a'.repeat(64);
  const args = ['--batch-id', batchId, '--deployment-id', deployment.deploymentId, '--journal', path];
  const actions: string[] = [];
  const deps = {
    registry: async () => ({ ...deployment, revision: 10, catalogUpdateId: batchId,
      effectiveCatalogVersion: predecessor.catalogVersion, effectiveCatalogSha256: predecessor.manifestSha256 }),
    transport: async (request: MixedAllocationMaintenanceRequest) => {
      actions.push(request.action);
      assert.equal(request.packageSha256, packageSha256);
      if (request.action === 'activate') throw new Error('Interrupted at activation');
      return status({ batchId, phase: 'prepared', readyCount, grailCount: preassignedCount, futureCount, sourceSha256,
        targetVersion: target.catalogVersion, targetSha256: target.manifestSha256 });
    },
  };
  await assert.rejects(command(['apply', '--write', ...args, '--package-sha256', packageSha256, '--expected-revision', '9'], deps),
    /Interrupted at activation/);
  assert.deepEqual(actions, ['status', 'activate']);
  const { binding, ranges } = mixedReleaseBlockData(bundledCollectionBlocks, target);
  ranges.painting[0][1] = 'Changed after promotion';
  const changed = JSON.stringify({ ...bundledCollectionBlocks, catalogs: [binding], ranges });
  const read = fs.readFileSync;
  const disk = mockMethod(t, fs, 'readFileSync', (file, options) =>
    String(file).endsWith('collection-blocks.json') ? changed : read(file, options));
  syncBuiltinESMExports();
  try {
    assert.equal((await command(['status', ...args], deps)).phase, 'prepared');
    await assert.rejects(command(['apply', '--write', ...args], deps), /collection blocks/);
    assert.deepEqual(actions, ['status', 'activate', 'status']);
  } finally {
    disk.mock.restore();
    syncBuiltinESMExports();
  }
});

test('mixed command preserves the source-bound operation across a lost activation and monotonically finishes both verification passes and cleanup', async t => {
  const path = await journalPath(t);
  let progress = status(), now = 1000, prune = 0, verifies = 0;
  const seen: string[] = [];
  const transport = async (r: MixedAllocationMaintenanceRequest) => {
    seen.push(r.action);
    assert.deepEqual(r,{ action:r.action, deploymentId:'mainnet-v1', batchId:MIXED_MAINNET_BATCH_ID,expectedRevision:9 });
    if (r.action === 'begin') {
      const j = JSON.parse(await readFile(path,'utf8'));
      assert.equal(j.expectedRevision,9); assert.equal(j.definitionSha256.length,64);
      progress = { ...progress, phase:'scanning',catalogUpdateId:r.batchId,registryRevision:10 };
    }
    if (r.action === 'scan') progress.phase='staging';
    if (r.action === 'stage') progress.phase='prepared';
    if (r.action === 'activate') {
      progress={...progress,phase:'publishing',catalogRevision:2,registryRevision:11};
      throw new Error('Network connection lost after activation');
    }
    if (r.action === 'verify') {
      verifies++;
      progress.verificationInProgress = verifies % 2 === 1;
      if (!progress.verificationInProgress) {
        progress.verificationPasses++;
        if (progress.phase === 'publishing') { progress.phase='observing'; progress.observationUntilMs=now+300_000; }
        else assert.ok(now >= progress.observationUntilMs!);
      }
    }
    if (r.action === 'complete') {
      assert.equal(progress.verificationPasses,2);
      if (++prune === 3) progress={...progress,phase:'complete',registryRevision:12,catalogUpdateId:null,complete:true};
    }
    return {...progress,privateAssignments:['private']};
  };
  const result=await mixedAllocationControlMain(['apply','--expected-revision','9','--write','--journal',path], {
    registry:async()=>deployment,transport,now:()=>now,sleep:async ms=>{ now+=ms; },
  });
  assert.equal(result.complete,true);
  assert.equal(seen.filter(k=>k==='begin').length,1);
  assert.equal(seen.filter(k=>k==='activate').length,1);
  assert.equal(verifies,4);
  assert.equal(prune,3);
  assert.equal('privateAssignments' in result,false);
  assert.equal((await stat(path)).mode & 0o777,0o600);
  const journal=await readFile(path,'utf8');
  const resumed=await mixedAllocationControlMain(['apply','--write','--journal',path],{registry:async()=>({...deployment,revision:12,
    catalogRevision:2,effectiveCatalogVersion:definition.target.catalogVersion,effectiveCatalogSha256:definition.target.manifestSha256}),transport});
  assert.deepEqual(resumed,result); assert.equal(await readFile(path,'utf8'),journal);
  await assert.rejects(mixedAllocationControlMain(['apply','--expected-revision','12','--write','--journal',path],{
    registry:async()=>deployment,transport:async()=>{throw new Error('Unexpected remote request');}
  }),/original journal revision/);
});

test('mixed operation rejects wrong registry identity, a changed revision, foreign lease or ambiguous write before transport', async t => {
  const path=await journalPath(t);
  const transport=async()=>{throw new Error('Unexpected transport');};
  for (const args of [['apply'],['status','--write'],['apply','--write','--expected-revision','9.1'],
    ['freeze','--write'],['apply','--write','--write']]) {
    await assert.rejects(mixedAllocationControlMain([...args,'--journal',path],{registry:async()=>deployment,transport}),/Usage/);
  }
  for (const patch of [{state:'paused' as const},{chainId:11155111},{contractAddress:'0x'+'1'.repeat(40)},
    {metadataBaseUri:'https://other/'},{catalogUpdateId:'other-op'},{revision:10},{effectiveCatalogSha256:'f'.repeat(64)}]){
    await assert.rejects(mixedAllocationControlMain(['apply','--expected-revision','9','--write','--journal',path],{
      registry:async()=>({...deployment,...patch}),transport
    }),/readiness changed|original.*revision/);
  }
  await assert.rejects(stat(path),{code:'ENOENT'});
});

test('mixed status and remote binding return only aggregate fields from non-enumerable linked results', async t=>{
  const path=await journalPath(t), expected=status();
  const proxied=new Proxy({...expected,verificationCursor:'755',mappings:[1]},{ownKeys:()=>[]});
  const args=['status','--journal',path];
  const result=await withEthereumRevealMaintenance(transport=>mixedAllocationControlMain(args,{
    registry:async()=>deployment,transport:r=>transport.mixedAllocation!(r)
  }),async()=>({env:{REVEAL_MAINTENANCE:{
    mixedAllocation:async r=>{assert.equal(r.action,'status');return proxied;},
    inspectRetired:async()=>{throw new Error('Unused');},purgeRetired:async()=>{throw new Error('Unused');}
  }},dispose:async()=>{}}));
  assert.deepEqual(result,expected);
  await assert.rejects(stat(path),{code:'ENOENT'});
});

test('mixed apply cannot declare completion with incomplete evidence and never stages after a cancelled status', async t=>{
  const path=await journalPath(t);
  const args=['apply','--write','--expected-revision','9','--journal',path];
  for(const result of [status({phase:'complete',complete:true}),status({phase:'cancelled'}),status({failedEnrichment:1}),status({targetSha256:'0'.repeat(64)})]) {
    await assert.rejects(mixedAllocationControlMain(args,{registry:async()=>deployment,transport:async r=>{
      assert.equal(r.action,'status');return result;
    }}),/Unexpected mixed|cancelled|enrichment conflicts/);
  }
});

test('mixed recovery commands keep the original revision and return aggregate completion only after their last page', async t => {
  const path = await journalPath(t);
  const run = async (command: string, initial: MixedAllocationMaintenanceResult, replies: MixedAllocationMaintenanceResult[]) => {
    const actions: string[] = [];
    const result = await mixedAllocationControlMain([command, '--write', '--expected-revision', '9', '--journal', path], {
      registry: async () => deployment, sleep: async () => {},
      transport: async request => {
        assert.equal(request.expectedRevision, 9);
        actions.push(request.action);
        return request.action === 'status' ? initial : replies.shift()!;
      },
    });
    assert.equal(replies.length, 0);
    return { actions, result };
  };
  const completed = status({ phase: 'complete', complete: true, registryRevision: 12, catalogRevision: 2, verificationPasses: 2 });
  const verified = await run('verify', completed, [
    { ...completed, verificationInProgress: true },
    { ...completed, verificationPasses: 3 },
  ]);
  assert.deepEqual(verified.actions, ['status', 'verify', 'verify']);
  assert.equal(verified.result.verificationPasses, 3);
  const cancel = await run('cancel', status({ phase: 'prepared' }), [
    status({ phase: 'cancelled', remainingCleanup: 12 }), status({ phase: 'cancelled', remainingCleanup: 0 }),
  ]);
  assert.deepEqual(cancel.actions, ['status', 'cancel', 'cancel']);
  const refresh = await run('refresh-activation', status({ phase: 'activating' }), [status({ phase: 'activating', activationChecked: 0 })]);
  assert.deepEqual(refresh.actions, ['status', 'refresh-activation']);
});

test('both underfilled scan phases direct apply to refresh the frozen batch', async t => {
  const path = await journalPath(t);
  const args = ['--expected-revision','9','--write','--journal',path];
  for (const phase of ['scanning','staging'] as const) {
    const short = status({ phase, scanned: 500, total: 500, candidates: 423 });
    const actions: string[] = [];
    const dependencies = { registry: async () => deployment, transport: async (request: MixedAllocationMaintenanceRequest) => {
      actions.push(request.action);
      return request.action === 'refresh-scan' ? status({ phase: 'scanning', scanned: 0, total: 501, candidates: 0 }) : short;
    } };
    await assert.rejects(mixedAllocationControlMain(['apply', ...args], dependencies), /refresh-scan --write with this journal/);
    assert.equal((await mixedAllocationControlMain(['refresh-scan', ...args], dependencies)).scanned, 0);
    assert.deepEqual(actions, ['status','status','refresh-scan']);
  }
});

test('an opaque Cloudflare reference error reconnects from authoritative progress with a bounded retry budget', async t => {
  const path = await journalPath(t);
  const args = ['apply', '--write', '--expected-revision', '9', '--journal', path];
  const opaque = new Error('internal error; reference = 0123456789abcdefghijklmn');
  const completed = status({ phase: 'complete', complete: true, registryRevision: 12, catalogRevision: 2, verificationPasses: 2 });
  const calls: string[] = [];
  const sleeps: number[] = [];
  let complete = false;
  const result = await mixedAllocationControlMain(args, {
    registry: async () => deployment, sleep: async ms => { sleeps.push(ms); },
    transport: async request => {
      assert.equal(request.expectedRevision, 9);
      calls.push(request.action);
      if (request.action === 'status') return complete ? completed : status({ phase: 'observing', verificationPasses: 2 });
      assert.equal(request.action, 'complete');
      assert.equal(JSON.parse(await readFile(path, 'utf8')).expectedRevision, 9);
      complete = true;
      throw opaque;
    },
  });
  assert.deepEqual(result, completed);
  assert.deepEqual(calls, ['status', 'complete', 'status']);
  assert.deepEqual(sleeps, [1000]);

  calls.length = 0;
  await assert.rejects(mixedAllocationControlMain(args, {
    registry: async () => deployment, sleep: async () => {},
    transport: async request => { calls.push(request.action); throw opaque; },
  }), opaque);
  assert.deepEqual(calls, ['status', 'status', 'status', 'status']);
});

test('a lost first claim keeps the default journal and accepts an explicitly bound retry journal', async t => {
  const first = await journalPath(t);
  const retry = await journalPath(t);
  let revision = 9;
  const released = status({ phase: 'complete', complete: true, registryRevision: 13, catalogRevision: 2, verificationPasses: 2 });
  const transport = async (request: MixedAllocationMaintenanceRequest) => {
    if (request.expectedRevision !== revision) throw new Error('Initial mixed claim lost.');
    if (request.action === 'status') return status({ registryRevision: revision });
    assert.equal(request.action, 'begin');
    if (revision === 9) {
      revision++;
      throw new Error('Initial mixed claim lost.');
    }
    assert.equal(JSON.parse(await readFile(retry, 'utf8')).expectedRevision, revision);
    return released;
  };
  const deps = { defaultJournalPath: first, registry: async () => ({ ...deployment, revision }), transport };
  await assert.rejects(mixedAllocationControlMain(['apply','--write','--expected-revision','9'], deps), /claim lost/);
  const initialBytes = await readFile(first, 'utf8');
  assert.equal(JSON.parse(initialBytes).expectedRevision, 9);
  await assert.rejects(mixedAllocationControlMain(['apply','--write'], deps), /claim lost/);
  await assert.rejects(mixedAllocationControlMain(['apply','--write','--expected-revision','10'], deps), /original journal revision/);
  const args = ['--expected-revision','10','--journal',retry];
  assert.equal((await mixedAllocationControlMain(['status',...args], deps)).phase, 'unstarted');
  assert.equal((await mixedAllocationControlMain(['apply','--write',...args], deps)).complete, true);
  assert.equal(await readFile(first, 'utf8'), initialBytes);
});

test('the completed journal can audit a previous release while the registry belongs to a later operation', async t => {
  const path = await journalPath(t);
  let registry = deployment;
  const completed = status({ phase: 'complete', complete: true, registryRevision: 12, catalogRevision: 2, verificationPasses: 2 });
  const deps = { defaultJournalPath: path, registry: async () => registry };
  await mixedAllocationControlMain(['apply','--write','--expected-revision','9'], { ...deps, transport: async () => completed });
  registry = { ...deployment, revision: 15, catalogRevision: 3, effectiveCatalogVersion: '111k-v11',
    effectiveCatalogSha256: '1'.repeat(64), catalogUpdateId: 'later-operation' };
  const actions: string[] = [];
  const transport = async (request: MixedAllocationMaintenanceRequest) => {
    actions.push(request.action);
    assert.equal(request.expectedRevision, 9);
    return { ...completed, catalogRevision: 3, registryRevision: 15, catalogUpdateId: 'later-operation',
      verificationPasses: request.action === 'verify' ? 3 : 2 };
  };
  assert.equal((await mixedAllocationControlMain(['status'], { ...deps, transport })).complete, true);
  assert.equal((await mixedAllocationControlMain(['verify','--write'], { ...deps, transport })).verificationPasses, 3);
  await assert.rejects(mixedAllocationControlMain(['apply','--write'], { ...deps, transport }), /ownership or readiness/);
  assert.deepEqual(actions, ['status','status','verify']);
});

test('apply repairs claims during cleanup and registry release without counting another pass', async t => {
  const path = await journalPath(t);
  const healthy = status({ phase: 'observing', verificationPasses: 2, registryRevision: 11, catalogRevision: 2,
    catalogUpdateId: MIXED_MAINNET_BATCH_ID });
  const pending = { ...healthy, published: 423, retrying: 1, verificationInProgress: true };
  const audited = { ...healthy, hatched: healthy.hatched + 1 };
  const completed = { ...audited, phase: 'complete' as const, complete: true, catalogUpdateId: null, registryRevision: 12 };
  const steps = [
    ['status', healthy], ['complete', pending], ['verify', pending], ['verify', audited],
    ['complete', { ...completed, verificationInProgress: true, hatched: audited.hatched + 1, published: 423, retrying: 1 }],
    ['verify', { ...completed, hatched: audited.hatched + 1 }],
  ] as const;
  let i = 0;
  const result = await mixedAllocationControlMain(['apply','--expected-revision','9','--write','--journal',path], {
    registry: async () => deployment, sleep: async () => {},
    transport: async request => {
      const [action, response] = steps[i++];
      assert.equal(request.action, action);
      return response;
    },
  });
  assert.equal(result.complete, true);
  assert.equal(result.verificationPasses, 2);
  assert.equal(i, steps.length);
});

test('historical verification keeps checking during republication and requires a subsequent healthy pass', async t => {
  const path = await journalPath(t);
  const done = status({ phase: 'complete', complete: true, verificationPasses: 2, registryRevision: 12, catalogRevision: 2 });
  const pending = { ...done, verificationPasses: 3, published: 423, retrying: 1 };
  const published = { ...done, verificationPasses: 3 };
  const replies = [done, pending, published, { ...published, verificationPasses: 4 }];
  const actions: string[] = [];
  const result = await mixedAllocationControlMain(['verify','--expected-revision','9','--write','--journal',path], {
    registry: async () => deployment, sleep: async () => {},
    transport: async request => { actions.push(request.action); return replies.shift()!; },
  });
  assert.equal(result.verificationPasses, 4);
  assert.deepEqual(actions, ['status','verify','verify','verify']);
});

test('mainnet requires explicit selection and a different Sepolia storefront cannot use a reviewed release', async t => {
  const path = await journalPath(t);
  const registry = async () => { throw new Error('Unexpected registry read'); };
  await assert.rejects(command(['apply','--batch-id',MIXED_MAINNET_BATCH_ID,'--journal',path,'--write'], {registry}),
    /Mainnet requires explicit --deployment-id/);
  const scoped = { ...definition, version: 2 as const, batchId: 'test-owners', deploymentId: 'active-test', chainId: 11155111,
    contractAddress: '0x' + '11'.repeat(20), metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/active-test/', deploymentBlock: 50,
    originCatalogVersion: deployment.catalogVersion, ordinaryCount:0 };
  const deps = {registry, installed: () => ({definition: scoped, targetCatalog: getInstalledMixedAllocation().targetCatalog}),
    storefront: async () => ({...scoped, enabled:true, contractAddress:'0x' + '22'.repeat(20)})};
  await assert.rejects(command(['apply','--batch-id',scoped.batchId,'--journal',path,'--write'], deps), /active Sepolia storefront/);
  await assert.rejects(stat(path), {code:'ENOENT'});
});

test('first apply checks the registered template before publishing a journal or acquiring the registry', async t => {
  const path = await journalPath(t);
  const release = { ...definition, version: 2 as const, batchId: 'template-check', deploymentId: deployment.deploymentId,
    chainId: deployment.chainId, contractAddress: deployment.contractAddress, metadataBaseUri: deployment.metadataBaseUri,
    deploymentBlock: deployment.deploymentBlock, originCatalogVersion: deployment.catalogVersion, ordinaryCount: 0 };
  const registeredTemplate = JSON.stringify({ name: 'Artwork {{tokenId}}', description: 'Registered template' });
  const actions: string[] = [];
  const args = ['apply', '--write', '--batch-id', release.batchId, '--deployment-id', release.deploymentId,
    '--expected-revision', '9', '--journal', path];
  await assert.rejects(command(args, {
    installed: () => ({ definition: release, targetCatalog: getInstalledMixedAllocation().targetCatalog }),
    registry: async () => ({ ...deployment, templateJson: registeredTemplate }),
    transport: async request => { actions.push(request.action); return status({ batchId: release.batchId }); },
    preflight: async (_definition, _catalog, _fetch, template) => {
      assert.equal(template, registeredTemplate);
      throw new Error('Enriched metadata exceeds limit');
    },
  }), /Enriched metadata exceeds/);
  assert.deepEqual(actions, ['status']);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('first apply stops before the registry claim when a new painting alternate is missing', async t => {
  const path = await journalPath(t);
  const { definition, targetCatalog } = getInstalledMixedAllocation();
  const groups = definition.groups.filter(group => group.category === 'painting');
  const release = { ...definition, version: 2 as const, groups, batchId: 'alternate-check', deploymentId: deployment.deploymentId,
    chainId: deployment.chainId, contractAddress: deployment.contractAddress, metadataBaseUri: deployment.metadataBaseUri,
    deploymentBlock: deployment.deploymentBlock, originCatalogVersion: deployment.catalogVersion, ordinaryCount: 0 };
  const actions: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.includes('/alt/')) return new Response(null, { status: 404 });
    if (new Headers(init?.headers).has('Range')) {
      assert.equal(init?.method, 'GET');
      return new Response('sample', { headers: { 'content-type': 'image/png', 'access-control-allow-origin': '*' } });
    }
    const id = Number(url.pathname.split('/').at(-1)!.split('.')[0]);
    const group = groups.find(group => id >= group.firstId && id <= group.lastId);
    assert.ok(group);
    return Response.json({ 'collection block': group.collectionBlock, attributes: [] });
  });
  const readyCount = groups.reduce((sum, group) => sum + group.ownerCount, 0);
  await assert.rejects(command(['apply', '--write', '--batch-id', release.batchId, '--deployment-id', deployment.deploymentId,
    '--expected-revision', '9', '--journal', path], {
    installed: () => ({ definition: release, targetCatalog }),
    registry: async () => ({ ...deployment, templateJson: '{"name":"Artwork {{tokenId}}"}' }),
    transport: async request => {
      actions.push(request.action);
      return status({ batchId: release.batchId, readyCount, grailCount: readyCount });
    },
  }), /paintings\/alt\//);
  assert.deepEqual(actions, ['status']);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('first apply reports aggregate media evidence before begin and distinguishes a completed retry', async t => {
  const path = await journalPath(t);
  const release = { ...definition, version: 2 as const, batchId: 'media-evidence', deploymentId: deployment.deploymentId,
    chainId: deployment.chainId, contractAddress: deployment.contractAddress, metadataBaseUri: deployment.metadataBaseUri,
    deploymentBlock: deployment.deploymentBlock, originCatalogVersion: deployment.catalogVersion, ordinaryCount: 0 };
  const { mixedAllocationHash } = await import('../../../../shared/ethereum/revealMixedAllocation.ts');
  const receipt = { mediaObjects: 9, traitSources: 7, checkedAt: new Date(0).toISOString(), definitionSha256: mixedAllocationHash(release) };
  let complete = false;
  const reported: typeof receipt[] = [];
  const args = ['apply','--write','--batch-id',release.batchId,'--deployment-id',release.deploymentId,'--expected-revision','9','--journal',path];
  const run = () => command(args, {
    installed: () => ({ definition: release, targetCatalog: getInstalledMixedAllocation().targetCatalog }),
    registry: async () => deployment,
    preflight: async () => receipt,
    onMediaPreflight: value => reported.push(value),
    transport: async request => {
      if (request.action === 'begin') { assert.deepEqual(reported, [receipt]); complete = true; }
      return status({ batchId: release.batchId, ...(complete && { complete, phase:'complete', verificationPasses:2, catalogRevision:2, registryRevision:12 }) });
    },
  });
  assert.deepEqual((await run()).mediaPreflight, receipt);
  assert.equal((await run()).mediaPreflight, null);
  assert.deepEqual(reported, [receipt]);
});

test('private ready-list comparisons keep only the match flag after transport disposal', async () => {
  for (const readyListMatched of [true, false]) {
    const expected = status({ batchId: 'packaged', phase: 'complete', complete: true, remainingCleanup: 0, readyListMatched });
    const request: MixedAllocationMaintenanceRequest = { action: 'status', batchId: expected.batchId,
      deploymentId: expected.deploymentId, expectedRevision: 9, definitionSha256: 'a'.repeat(64),
      packageSha256: 'b'.repeat(64), readyListSha256: 'c'.repeat(64) };
    const { proxy, revoke } = Proxy.revocable({ ...expected, readyListSha256: request.readyListSha256,
      tokenIds: ['1'], assignments: ['private'] }, { ownKeys: () => [] });
    const result = await withEthereumRevealMaintenance(transport => transport.mixedAllocation!(request), async () => ({
      env: { REVEAL_MAINTENANCE: {
        mixedAllocation: async input => { assert.deepEqual(input, request); return proxy; },
        inspectRetired: async () => { throw new Error('Unused'); },
        purgeRetired: async () => { throw new Error('Unused'); },
      } },
      dispose: async () => revoke(),
    }));
    assert.deepEqual(result, expected);
  }
});
