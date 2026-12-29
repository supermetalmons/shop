import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { artistMetadataMain } from '../../../../scripts/ops/ethereumArtistMetadata.ts';
import type { ArtistMetadataEvidence, ArtistMetadataPage, ArtistMetadataRequest } from '../../../../shared/ethereum/artistMetadataMaintenance.ts';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';

const hash = 'b'.repeat(64);
const deployment: EthereumRevealDeployment = {
  deploymentId: 'mainnet-v1', chainId: 1, dropId: '111k', contractAddress: `0x${'1'.repeat(40)}`,
  metadataBaseUri: 'https://cdn.mons.shop/111k/', deploymentBlock: 1, catalogVersion: '111k-v11', effectiveCatalogVersion: '111k-v11',
  effectiveCatalogSha256: hash, catalogRevision: 4, revision: 18, state: 'active', templateJson: '{}', templateSha256: hash,
  createdAtMs: 1, updatedAtMs: 1, provisionedAtMs: 1, activatedAtMs: 1, lastError: null,
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'artist-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = join(root, 'operation.json');
  const evidence = join(root, 'evidence.jsonl');
  const shared = ['--deployment-id', 'mainnet-v1', '--journal', journal, '--page-size', '1', '--parallel', '4'];
  const start = async (command: 'apply' | 'verify', send: (request: ArtistMetadataRequest) => Promise<ArtistMetadataPage>, ...args: string[]) =>
    artistMetadataMain([command, ...shared, ...(command === 'apply' ? ['--write'] : []), ...args], { deployment: async () => deployment, send });
  return { journal, evidence, start };
}

function page(request: ArtistMetadataRequest, fields: Partial<ArtistMetadataPage> = {}): ArtistMetadataPage {
  return { action: request.action, scope: request.scope, started: true, next: null, scanned: 0, eggs: 0, credited: 0,
    published: 0, deferred: [], conflicts: [], records: [], frozenThroughMs: request.frozenThroughMs ?? request.scope.frozenThroughMs, ...fields };
}

function select(request: ArtistMetadataRequest, ids: string[]) {
  const candidates = ids.filter(id => id > (request.after ?? '')).slice(0, request.limit);
  return { candidates, next: candidates.length === request.limit ? candidates.at(-1)! : null };
}

test('targeted corrections pin the reviewed IDs, require confirmed writes and verify the same pages', async t => {
  const f = fixture(t);
  const file = f.journal + '.targets';
  const first = ['--targets', file, '--max-pages', '1'];
  const seen: string[] = [];
  let publish = false;
  const send = async (request: ArtistMetadataRequest) => {
    if (request.action === 'inspect') return page(request);
    const [tokenId] = request.retryTokenIds!;
    seen.push(request.action + '/' + tokenId);
    if (request.action === 'verify') {
      const record: ArtistMetadataEvidence = { tokenId, category: 'painting', assetId: 76299, assignmentRevision: 1,
        metadataRevision: 3, metadataSha256: hash, frozenMetadataSha256: hash, nonAttributeSha256: hash,
        nonArtistSha256: hash, collectionBlock: 'driflady bodies', artists: ['gremlins2movie'] };
      return page(request, { scanned: 1, credited: 1, records: [record] });
    }
    return page(request, { scanned: 1, ...(publish ? { published: 1 } : { credited: 1 }) });
  };
  for (const invalid of [[], ['1', '1'], [1]]) {
    writeFileSync(file, JSON.stringify(invalid));
    await assert.rejects(f.start('apply', send, ...first), /unique artwork token ID/);
  }
  writeFileSync(file, '["9","10"]');
  await assert.rejects(f.start('apply', send, ...first), /not all targeted/i);
  publish = true;
  assert.equal((await f.start('apply', send, ...first)).published, 1);
  assert.equal((await f.start('verify', send, ...first)).credited, 1);
  writeFileSync(file, '["3"]');
  await assert.rejects(f.start('apply', send, ...first), /pinned artist targets/);
  assert.equal((await f.start('apply', send)).published, 2);
  assert.equal((await f.start('verify', send, '--later-cutoff')).credited, 2);
  assert.deepEqual(seen, ['apply/10', 'apply/10', 'verify/10', 'apply/9', 'verify/10', 'verify/9']);
});

test('parallel apply plans disjoint bursts, respects the page cap, and resumes deferred tokens', async t => {
  const f = fixture(t);
  const ids = ['1', '10', '11', '12', '2', '20'];
  const requests: ArtistMetadataRequest[] = [];
  const attempts = new Set<string>();
  const inFlight = new Set<string>();
  let concurrent = 0;
  const send = async (request: ArtistMetadataRequest) => {
    requests.push(request);
    if (request.action === 'inspect') return page(request);
    if (request.action === 'plan') {
      const { candidates, next } = select(request, ids);
      return page(request, { scanned: candidates.length, plannedTokenIds: candidates, next });
    }
    assert.equal(request.action, 'apply');
    const [id] = request.retryTokenIds ?? [];
    assert.ok(id && !inFlight.has(id));
    inFlight.add(id);
    concurrent = Math.max(concurrent, inFlight.size);
    await delay(5);
    inFlight.delete(id);
    if (['1', '10'].includes(id) && !attempts.has(id)) {
      attempts.add(id);
      return page(request, { scanned: 1, deferred: [id] });
    }
    return page(request, { scanned: 1, published: 1 });
  };
  const first = await f.start('apply', send, '--max-pages', '3');
  assert.ok('pages' in first);
  assert.equal(first.pages, 3);
  assert.equal(first.scanned, 3);
  assert.equal(first.deferred, 2);
  assert.equal(concurrent, 3);
  assert.equal(requests[1].action, 'plan');
  assert.equal(requests[1].limit, 3);
  const original = JSON.parse(readFileSync(f.journal, 'utf8'));
  assert.equal(original.after, '11');
  const second = await f.start('apply', send);
  assert.ok('pages' in second);
  assert.equal(second.pages, 5);
  assert.equal(second.scanned, 6);
  assert.equal(second.published, 6);
  assert.equal(second.deferred, 0);
  assert.equal(second.complete, true);
  assert.deepEqual(second.scope, original.scope);
  assert.deepEqual(requests.slice(-2).map(request => request.retryTokenIds), [['1'], ['10']]);
});

test('parallel apply drains sibling writes before an interrupted burst can release the journal', async t => {
  const f = fixture(t);
  const ids = ['1', '10', '11'];
  const completed = new Set<string>();
  let interrupt = true;
  const send = async (request: ArtistMetadataRequest) => {
    if (request.action === 'inspect') return page(request);
    if (request.action === 'plan') return page(request, { scanned: ids.length, plannedTokenIds: ids });
    const [id] = request.retryTokenIds!;
    if (interrupt && id === '10') throw new Error('Mock interrupted page.');
    await delay(20);
    completed.add(id);
    return page(request, { scanned: 1, published: 1 });
  };
  await assert.rejects(f.start('apply', send), /Mock interrupted page/);
  assert.deepEqual(completed, new Set(['1', '11']));
  const before = JSON.parse(readFileSync(f.journal, 'utf8'));
  assert.equal(before.after, null);
  assert.equal(before.counts.scanned, 0);
  interrupt = false;
  const resumed = await f.start('apply', send);
  assert.equal(resumed.complete, true);
  assert.equal(resumed.scanned, ids.length);
  assert.deepEqual(resumed.scope, before.scope);
});

test('parallel verification includes the requested later cutoff and merges retried evidence in cohort order', async t => {
  const f = fixture(t);
  await f.start('apply', async request => page(request, request.action === 'plan' ? { plannedTokenIds: [] } : {}));
  const requestedCutoff = Date.now() - 1;
  const ids = ['1', '10', '100', '11', '2', '20'];
  const attempted = new Set<string>();
  const record = (tokenId: string): ArtistMetadataEvidence => ({ tokenId, category: 'painting', assetId: 1,
    assignmentRevision: 1, metadataRevision: 3, metadataSha256: hash, frozenMetadataSha256: hash, nonAttributeSha256: hash,
    nonArtistSha256: hash, collectionBlock: 'plane of existence', artists: ['evil biscuit'] });
  const checked = await f.start('verify', async request => {
    assert.equal(request.frozenThroughMs, requestedCutoff);
    if (request.action === 'plan') {
      const { candidates, next } = select(request, ids);
      return page(request, { scanned: candidates.length, plannedTokenIds: candidates, next });
    }
    assert.equal(request.action, 'verify');
    const [id] = request.retryTokenIds!;
    if (id === '1' || id === '2') {
      if (!attempted.has(id)) {
        attempted.add(id);
        return page(request, { scanned: 1, deferred: [id] });
      }
    }
    await delay(id === '10' ? 10 : 1);
    return page(request, { scanned: 1, credited: 1, records: [record(id)] });
  }, '--frozen-through-ms', String(requestedCutoff), '--evidence', f.evidence);
  assert.equal(checked.complete, true);
  assert.equal(checked.scanned, ids.length);
  assert.equal(checked.credited, ids.length);
  assert.deepEqual(readFileSync(f.evidence, 'utf8').trim().split('\n').map(line => JSON.parse(line).tokenId), ids);
});

for (const mode of ['full', 'targeted', 'dated', 'targeted-audit'] as const) test('the artist CLI resumes a lost ' + mode +
  ' mapping switch without widening a pinned scope', async t => {
  const f = fixture(t);
  const deploymentId = 'mainnet-secondary';
  const selected = { ...deployment, deploymentId, metadataBaseUri: 'https://cdn.mons.shop/111k/' + deploymentId + '/',
    effectivePackageSha256: 'd'.repeat(64) };
  const args = ['--deployment-id', deploymentId, '--journal', f.journal];
  const targetFile = f.journal + '.targets';
  writeFileSync(targetFile, '["2"]');
  const targeted = mode === 'targeted' || mode === 'targeted-audit';
  const dated = mode === 'dated' || mode === 'targeted-audit';
  const auditCutoff = Date.now() - 1000;
  const selection = [...(targeted ? ['--targets', targetFile] : []), ...(dated ? ['--frozen-through-ms', String(auditCutoff)] : [])];
  let switchedAtMs: number | undefined;
  let starts = 0;
  let writes = 0;
  let repaired = false;
  let invalid = false;
  const calls: string[] = [];
  const send = async (request: ArtistMetadataRequest): Promise<ArtistMetadataPage> => {
    const { scope, action } = request;
    calls.push(action);
    assert.equal(scope.deploymentId, deploymentId);
    assert.equal(scope.metadataBaseUri, selected.metadataBaseUri);
    assert.equal(scope.includeSwitch, mode === 'full' ? true : undefined);
    assert.equal(scope.packageSha256, selected.effectivePackageSha256);
    const cutoff = switchedAtMs && scope.includeSwitch ? switchedAtMs : scope.frozenThroughMs;
    const base = { started: Boolean(switchedAtMs), switchedAtMs, frozenThroughMs: cutoff };
    if (action === 'inspect') return page(request, base);
    if (action === 'start') {
      starts++;
      switchedAtMs = Date.now();
      throw new Error('Lost start acknowledgement');
    }
    if (action === 'catch-up') {
      if (dated) assert.equal(scope.frozenThroughMs, auditCutoff);
      assert.equal(request.retryTokenIds, undefined);
      assert.equal(request.frozenThroughMs, undefined);
      if (request.after === null) return page(request, { ...base, frozenThroughMs: switchedAtMs,
        scanned: 1, next: '9', credited: repaired ? 1 : 0, needsCredit: repaired ? [] : ['9'] });
      assert.equal(request.after, '9');
      return page(request, { ...base, frozenThroughMs: switchedAtMs, needsCredit: [],
        scanned: invalid ? 1 : 0, conflicts: invalid ? ['99'] : [], next: invalid ? '99' : null });
    }
    if (action === 'apply') {
      assert.deepEqual(request.retryTokenIds, targeted ? ['2'] : undefined);
      writes++;
      return page(request, { ...base, scanned: 1, published: 1 });
    }
    assert.equal(action, 'verify');
    assert.equal(request.frozenThroughMs, cutoff);
    return page(request, { ...base, scanned: 1, credited: 1, records: [{ tokenId: '2', category: 'video', assetId: 1,
      assignmentRevision: 1, metadataRevision: 3, metadataSha256: hash, frozenMetadataSha256: hash, nonAttributeSha256: hash,
      nonArtistSha256: hash, collectionBlock: 'artwork', artists: ['name'] }] });
  };
  const execute = (command: string, ...extra: string[]) =>
    artistMetadataMain([command, ...args, ...extra], { deployment: async () => selected, send });
  await assert.rejects(execute('apply', '--write', ...selection), /Lost start/);
  const before = JSON.parse(readFileSync(f.journal, 'utf8'));
  assert.equal(before.switchedAtMs, undefined);
  assert.equal((await execute('inspect')).switchedAtMs, switchedAtMs);
  assert.equal(readFileSync(f.journal, 'utf8'), JSON.stringify(before, null, 2) + '\n');
  const done = await execute('apply', '--write');
  assert.equal(done.complete, true);
  assert.equal(done.switchedAtMs, switchedAtMs);
  assert.equal(done.frozenThroughMs, mode === 'full' ? switchedAtMs : before.scope.frozenThroughMs);
  const after = JSON.parse(readFileSync(f.journal, 'utf8'));
  assert.deepEqual(before.scope, after.scope);
  assert.equal(after.switchedAtMs, switchedAtMs);
  assert.equal(starts, 1);
  assert.equal((await execute('verify')).complete, true);
  assert.equal(writes, 1);
  await assert.rejects(execute('catch-up', '--write'), /Usage/);
  invalid = true;
  await assert.rejects(execute('catch-up', '--page-size', '1', '--evidence', f.evidence), /conflicted/);
  assert.throws(() => readFileSync(f.evidence), { code: 'ENOENT' });
  invalid = false;
  const audit = await execute('catch-up', '--page-size', '1', '--evidence', f.evidence);
  assert.ok('needsCredit' in audit);
  assert.equal(audit.needsCredit, 1);
  assert.equal(audit.complete, false);
  assert.deepEqual(JSON.parse(readFileSync(f.evidence, 'utf8')), ['9']);
  assert.doesNotMatch(JSON.stringify(audit), /"9"/);
  repaired = true;
  assert.equal((await execute('catch-up', '--page-size', '1')).complete, true);
  assert.equal(writes, 1);
  const beforeMismatch = calls.length;
  await assert.rejects(artistMetadataMain(['apply', '--deployment-id', 'mainnet-v1', '--journal', f.journal, '--write'],
    { send }), /pinned artist deployment/);
  assert.equal(calls.length, beforeMismatch);
  switchedAtMs = switchedAtMs! + 1;
  await assert.rejects(execute('apply', '--write'), /switch time changed/);
});

test('artist CLI rejects incorrect registry identity and mismatched metadata roots before the first write', async t => {
  const f = fixture(t);
  for (const row of [deployment, { ...deployment, deploymentId: 'second' },
    { ...deployment, deploymentId: 'second', metadataBaseUri: 'https://cdn.mons.shop/111k/another/' },
    { ...deployment, deploymentId: 'second', metadataBaseUri: 'https://cdn.mons.shop/111k/second/', chainId: 11155111 }]) {
    await assert.rejects(artistMetadataMain(['apply', '--deployment-id', 'second', '--journal', f.journal, '--write'],
      { deployment: async () => row, send: async () => { throw new Error('Unexpected write'); } }), /mainnet|scope/);
  }
  assert.throws(() => readFileSync(f.journal), { code: 'ENOENT' });
});

test('unexpanded artist operations use the registered origin only at catalog revision zero', async t => {
  const f = fixture(t);
  const id = 'secondary';
  const selected = { ...deployment, deploymentId: id, metadataBaseUri: 'https://cdn.mons.shop/111k/secondary/',
    effectiveCatalogVersion: null, effectiveCatalogSha256: null };
  const inspect = (catalogRevision: number) => artistMetadataMain(['inspect', '--deployment-id', id, '--journal', f.journal], {
    deployment: async () => ({ ...selected, catalogRevision }), send: async request => page(request, { started: false }),
  });
  const observed = await inspect(0);
  assert.equal(observed.scope.catalogVersion, selected.catalogVersion);
  assert.match(observed.scope.catalogSha256, /^[a-f0-9]{64}$/);
  await assert.rejects(inspect(1), /registry record/);
});
