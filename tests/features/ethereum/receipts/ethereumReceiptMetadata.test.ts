import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { bundledRevealOrigin } from '../../../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import { applyReceiptMetadata, observeReceiptMetadata, patchReceiptMetadata, preflightPreparedReceiptMetadata,
  readReceiptMetadataJournal, receiptMetadataPaths, requireStableReceiptRegistration, verifyReceiptImage,
  verifyReceiptMetadata } from '../../../../scripts/ethereum-receipts/metadata.ts';
import { readReceiptJson } from '../../../../scripts/ethereum-receipts/files.ts';
import { createReceiptMetadataStorage, readReceiptResource, receiptEtag, receiptReadWithRetry, receiptSha256, S3ReceiptMetadataStorage,
  TransientReceiptReadError, type ReceiptMetadataWrite } from '../../../../scripts/ethereum-receipts/metadataStorage.ts';
import { receiptFixtureObject, receiptFixtureRecipient, receiptMetadataFixture } from '../../../helpers/ethereumReceiptMetadataFixture.ts';

test('receipt storage validates the selected checkout account without loading the full Worker config', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'receipt-storage-target-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const api = join(directory, 'cloud/workers/api');
  await mkdir(api, { recursive: true });
  const account = 'b'.repeat(32);
  await writeFile(join(api, 'resources.ts'), 'throw new Error("Executable resources must not be loaded");');
  await writeFile(join(api, 'resources.json'), JSON.stringify({ accountId: account, apiWorkerName: 'fixture-api' }));
  const environment = { CLOUDFLARE_ACCOUNT_ID: account, R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture' };
  const storage = await createReceiptMetadataStorage({ directory, environment });
  storage.close();
  await assert.rejects(createReceiptMetadataStorage({ directory, environment: { ...environment, CLOUDFLARE_ACCOUNT_ID: 'c'.repeat(32) } }),
    /Receipt R2 account differs/);
});

test('receipt preparation freezes exact source bytes, preserves metadata, and performs no remote writes', async t => {
  const fixture = await receiptMetadataFixture(t);
  assert.equal(fixture.storage.writes.length, 0);
  const journal = await readReceiptMetadataJournal(fixture.directory);
  assert.equal(journal.objects.length, 2);
  const patch = journal.objects[0];
  const before = JSON.parse(patch.before.body);
  assert.deepEqual(JSON.parse(patch.afterJson), { ...before, image: fixture.images[0].imageUrl, aspectRatio: { width: 1, height: 1 } });
  assert.deepEqual(patch.afterCustomMetadata, { ...patch.before.customMetadata, sha256: patch.afterSha256 });
  assert.equal(patch.before.etag, receiptEtag(patch.before.body));
  assert.equal(patch.afterSha256, receiptSha256(patch.afterJson));
  const raw = await readFile(receiptMetadataPaths(fixture.directory).journal, 'utf8');
  await preflightPreparedReceiptMetadata(fixture.directory, fixture.dependencies);
  assert.equal(await readFile(receiptMetadataPaths(fixture.directory).journal, 'utf8'), raw);
  assert.equal(fixture.storage.writes.length, 0);
  assert.deepEqual((await readdir(join(fixture.directory, 'metadata'))).sort(), ['journal.json']);
});

test('metadata patch rejects ambiguous fields and keeps all unrelated receipt content', async t => {
  const fixture = await receiptMetadataFixture(t);
  const original = fixture.journal.objects[0].before.body;
  const custom = original.replace('"description":""', '"description":"keep my description"');
  const patched = patchReceiptMetadata(custom, fixture.images[0]);
  assert.equal(JSON.parse(patched).description, 'keep my description');
  assert.deepEqual(JSON.parse(patched).attributes, JSON.parse(custom).attributes);
  assert.throws(() => patchReceiptMetadata(original.replace('"image":', '"image":"duplicate","image":'), fixture.images[0]), /unambiguous/);
  assert.throws(() => patchReceiptMetadata(original.replace('Receipt #1', 'Receipt #9'), fixture.images[0]), /identity/);
});

test('pre-burn validation tolerates only registry heartbeat drift and rejects changed publication prerequisites', async t => {
  const fixture = await receiptMetadataFixture(t);
  fixture.state.registration.updated_at_ms = 300_010;
  await preflightPreparedReceiptMetadata(fixture.directory, fixture.dependencies);
  requireStableReceiptRegistration(fixture.state.registration, fixture.journal.registration);
  fixture.state.registration.revision = 19;
  await assert.rejects(preflightPreparedReceiptMetadata(fixture.directory, fixture.dependencies), /revision changed/);
  fixture.state.registration.revision = 18;
  fixture.state.registration.new_registry_field = true;
  await assert.rejects(preflightPreparedReceiptMetadata(fixture.directory, fixture.dependencies), /revision changed/);
  delete fixture.state.registration.new_registry_field;
  fixture.state.image = Buffer.from(fixture.state.image);
  fixture.state.image[40] ^= 1;
  await assert.rejects(preflightPreparedReceiptMetadata(fixture.directory, fixture.dependencies), /rendered image/);
  assert.equal(fixture.storage.writes.length, 0);
});

test('a pre-0041 receipt journal resumes only with the expected catalog backfill and stays byte-identical', async t => {
  const { directory, journal, state, dependencies, advance } = await receiptMetadataFixture(t);
  const path = receiptMetadataPaths(directory).journal;
  const original = await readFile(path);
  const origin = bundledRevealOrigin('111k-v8')!;
  const current = Object.assign(state.registration, {
    effective_package_sha256: null, origin_manifest_sha256: origin.manifestSha256,
    origin_collection_blocks_sha256: origin.collectionBlocksSha256, updated_at_ms: 300_010,
  });
  await preflightPreparedReceiptMetadata(directory, dependencies);
  await applyReceiptMetadata(directory, dependencies);
  advance();
  assert.ok((await observeReceiptMetadata(directory, dependencies)).complete);
  assert.deepEqual(await readFile(path), original);

  const different = 'b'.repeat(64);
  for (const change of [{ effective_package_sha256: different }, { origin_manifest_sha256: different },
    { origin_collection_blocks_sha256: different }, { revision: 19 }, { new_registry_field: true }]) {
    assert.throws(() => requireStableReceiptRegistration({ ...current, ...change }, journal.registration), /revision changed/);
  }
  assert.throws(() => requireStableReceiptRegistration(current, { ...journal.registration, effective_package_sha256: null }), /revision changed/);
});

test('pre-burn validation rejects a receipt object changed since preparation, including a premature target', async t => {
  const fixture = await receiptMetadataFixture(t);
  const patch = fixture.journal.objects[0];
  fixture.storage.values.set(patch.before.key, { ...patch.before, body: patch.afterJson,
    etag: patch.afterEtag, sha256: patch.afterSha256, customMetadata: patch.afterCustomMetadata });
  await assert.rejects(preflightPreparedReceiptMetadata(fixture.directory, fixture.dependencies), /changed before redemption/);
  assert.equal(fixture.storage.writes.length, 0);
});

test('metadata application resumes a partial batch without rewriting completed targets', async t => {
  const fixture = await receiptMetadataFixture(t);
  const second = fixture.journal.objects[1].before.key;
  fixture.storage.beforePut = async write => { if (write.key === second) throw new Error('synthetic interrupted write'); };
  await assert.rejects(applyReceiptMetadata(fixture.directory, fixture.dependencies), /interrupted write/);
  assert.equal(fixture.storage.values.get(fixture.journal.objects[0].before.key)!.body, fixture.journal.objects[0].afterJson);
  assert.equal(await readReceiptJson(receiptMetadataPaths(fixture.directory).application), null);
  fixture.storage.beforePut = undefined;
  fixture.state.registration.updated_at_ms = 600_010;
  const application = await applyReceiptMetadata(fixture.directory, fixture.dependencies);
  assert.equal(application.complete, true);
  assert.equal(fixture.storage.writes.filter(write => write.key === fixture.journal.objects[0].before.key).length, 1);
  assert.equal(fixture.storage.writes.filter(write => write.key === second).length, 2);
  const appliedAt = application.appliedAt;
  fixture.advance(10_000);
  assert.equal((await applyReceiptMetadata(fixture.directory, fixture.dependencies)).appliedAt, appliedAt);
  assert.equal(fixture.storage.writes.length, 3);
});

test('metadata repairs invalidate prior evidence before writing and restart observation after interrupted repairs', async t => {
  for (const interruption of ['none', 'before-write', 'after-write'] as const) {
    await t.test(interruption, async child => {
      const fixture = await receiptMetadataFixture(child, { applied: true });
      const paths = receiptMetadataPaths(fixture.directory);
      const journal = await readFile(paths.journal, 'utf8');
      await verifyReceiptMetadata(fixture.directory, fixture.dependencies);
      fixture.advance();
      await observeReceiptMetadata(fixture.directory, fixture.dependencies);
      const patch = fixture.journal.objects[0];
      fixture.storage.values.set(patch.before.key, structuredClone(patch.before));
      fixture.storage.beforePut = async () => {
        for (const path of [paths.application, paths.verification, paths.observation]) assert.equal(await readReceiptJson(path), null);
        if (interruption === 'before-write') throw new Error('interrupted before repair');
      };
      const dependencies = { ...fixture.dependencies, onProgress: () => {
        if (interruption === 'after-write') throw new Error('interrupted after repair');
      } };
      if (interruption !== 'none') {
        await assert.rejects(applyReceiptMetadata(fixture.directory, dependencies), /interrupted/);
        await assert.rejects(observeReceiptMetadata(fixture.directory, fixture.dependencies), /incomplete/);
        fixture.storage.beforePut = undefined;
        fixture.advance(10_000);
      }
      const repaired = await applyReceiptMetadata(fixture.directory, fixture.dependencies);
      assert.equal(repaired.appliedAt, new Date(fixture.state.now).toISOString());
      assert.equal(await readFile(paths.journal, 'utf8'), journal);
      await assert.rejects(observeReceiptMetadata(fixture.directory, fixture.dependencies), /scheduler interval/);
      fixture.advance(305_000 - 1);
      await assert.rejects(observeReceiptMetadata(fixture.directory, fixture.dependencies), /scheduler interval/);
      fixture.advance(1);
      const observed = await observeReceiptMetadata(fixture.directory, fixture.dependencies);
      const writes = fixture.storage.writes.length;
      fixture.advance(10_000);
      assert.equal((await applyReceiptMetadata(fixture.directory, fixture.dependencies)).appliedAt, repaired.appliedAt);
      assert.equal(fixture.storage.writes.length, writes);
      assert.deepEqual(await readReceiptJson(paths.observation), observed);
    });
  }
});

test('a lost write response is reconciled by exact target bytes without another PUT', async t => {
  const fixture = await receiptMetadataFixture(t);
  fixture.storage.afterPut = async () => { throw new Error('synthetic lost response'); };
  const application = await applyReceiptMetadata(fixture.directory, fixture.dependencies);
  assert.equal(application.complete, true);
  assert.equal(fixture.storage.writes.length, 2);
  assert.ok(fixture.storage.writes.every(write => write.expectedEtag === fixture.journal.objects.find(object => object.before.key === write.key)!.before.etag));
});

test('conditional conflicts reject third-state metadata without overwriting it', async t => {
  const fixture = await receiptMetadataFixture(t);
  const first = fixture.journal.objects[0];
  const third = receiptFixtureObject(first.before.key, first.before.body.replace('"description":""', '"description":"concurrent edit"'));
  fixture.storage.beforePut = async write => { fixture.storage.values.set(write.key, third); };
  await assert.rejects(applyReceiptMetadata(fixture.directory, fixture.dependencies), /conflicts with the frozen/);
  assert.deepEqual(fixture.storage.values.get(first.before.key), third);
  assert.equal(fixture.storage.writes.length, 1);
  fixture.storage.beforePut = undefined;
  await assert.rejects(applyReceiptMetadata(fixture.directory, fixture.dependencies), /conflicts with the frozen/);
  assert.equal(fixture.storage.writes.length, 1);
});

test('canonical chain failure or too few confirmations prevents every metadata write', async t => {
  const fixture = await receiptMetadataFixture(t);
  fixture.state.chainError = new Error('canonical receipt reorganized');
  await assert.rejects(applyReceiptMetadata(fixture.directory, fixture.dependencies), /reorganized/);
  assert.equal(fixture.storage.writes.length, 0);
  fixture.state.chainError = null;
  fixture.state.chain!.observation.confirmations = 2;
  await assert.rejects(applyReceiptMetadata(fixture.directory, fixture.dependencies), /canonically confirmed/);
  assert.equal(fixture.storage.writes.length, 0);
});

test('receipt verification follows transferred owners and ignores unrelated holdings and pagination', async t => {
  const fixture = await receiptMetadataFixture(t, { applied: true });
  fixture.state.chain!.observation.currentOwners[0].owner = receiptFixtureRecipient;
  const report = await verifyReceiptMetadata(fixture.directory, fixture.dependencies);
  assert.equal(report.inventoryVerified, 2);
  const inventoryCalls = fixture.state.fetchCalls.filter(url => url.includes('/inventory?'));
  assert.ok(inventoryCalls.some(url => new URL(url).searchParams.get('owner') === receiptFixtureRecipient));
  assert.ok(inventoryCalls.every(url => new URL(url).searchParams.has('expectedTokenIds')));
  await assert.rejects(observeReceiptMetadata(fixture.directory, fixture.dependencies), /scheduler interval/);
  fixture.advance();
  const observed = await observeReceiptMetadata(fixture.directory, fixture.dependencies);
  assert.equal(observed.elapsedSinceApplyMs, 305_000);
  assert.equal(observed.storageVerified, 2);
  assert.equal(observed.sentinelCount, fixture.journal.sentinels.length);
});

test('receipt verification preserves additional stored fields while checking the normalized public API projection', async t => {
  for (const optional of [
    { readyToHatch: true, category: 'painting', revealStatus: 'revealed', animation_url: 'https://cdn.lil.org/example.mp4' },
    { readyToHatch: false, category: 'other', revealStatus: 'pending', animation_url: 'ipfs://example' },
  ]) {
    await t.test(JSON.stringify(optional), async child => {
      const extra = { external_url: 'https://mons.shop/receipt', properties: { artist: 'Example', edition: 1 }, metadataRevision: 7, ...optional };
      const fixture = await receiptMetadataFixture(child, { applied: true, receiptMetadata: extra });
      assert.equal((await verifyReceiptMetadata(fixture.directory, fixture.dependencies)).inventoryVerified, fixture.plan.tokenIds.length);
      fixture.advance();
      assert.equal((await observeReceiptMetadata(fixture.directory, fixture.dependencies)).complete, true);
      for (const patch of fixture.journal.objects) {
        const stored = await fixture.storage.get(patch.before.key);
        assert.equal(stored.body, patch.afterJson);
        for (const [key, value] of Object.entries(extra)) assert.deepEqual(JSON.parse(stored.body)[key], value);
      }
    });
  }
});

test('receipt metadata and inventory verification still reject changed API-supported fields', async t => {
  const fixture = await receiptMetadataFixture(t, { applied: true });
  for (const endpoint of ['/metadata', '/inventory']) {
    const fetcher = (async (...args: Parameters<typeof fetch>) => {
      const response = await fixture.dependencies.fetch!(...args);
      if (!new URL(String(args[0])).pathname.endsWith(endpoint)) return response;
      const value = await response.json() as Record<string, unknown>;
      if (endpoint === '/metadata') value.name = 'Changed receipt';
      else (value.items as Record<string, unknown>[]).find(item => item.tokenId === fixture.plan.receiptIds[0])!.name = 'Changed receipt';
      return new Response(JSON.stringify(value), { headers: response.headers });
    }) as typeof fetch;
    await assert.rejects(verifyReceiptMetadata(fixture.directory, { ...fixture.dependencies, fetch: fetcher }), /metadata differs from the journal/);
  }
});

test('PNG verification checks encoding, dimensions, completeness, and the renderer hash', async t => {
  const fixture = await receiptMetadataFixture(t);
  const original = Buffer.from(fixture.state.image);
  fixture.state.image = Buffer.from(original);
  fixture.state.image.writeUInt32BE(1999, 16);
  await assert.rejects(verifyReceiptImage({ ...fixture.images[0], outputSha256: receiptSha256(fixture.state.image) }, fixture.dependencies), /width/);
  fixture.state.image = original.subarray(0, original.length - 1);
  await assert.rejects(verifyReceiptImage({ ...fixture.images[0], outputSha256: receiptSha256(fixture.state.image) }, fixture.dependencies), /incomplete/);
  fixture.state.image = Buffer.from(original);
  fixture.state.image[0] = 0;
  await assert.rejects(verifyReceiptImage(fixture.images[0], fixture.dependencies), /signature/);
  await assert.rejects(verifyReceiptImage(fixture.images[0], { ...fixture.dependencies,
    fetch: (async () => new Response(new Uint8Array(original), { headers: { 'content-type': 'image/jpeg' } })) as typeof fetch }), /must be a PNG/);
});

test('bounded read retries preserve requests and never retry permanent failures', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const urls: string[] = [];
  const response = await readReceiptResource('https://cdn.example.invalid/receipt.png', { maximumBytes: 100,
    sleep: async ms => { sleeps.push(ms); }, fetch: (async input => {
      urls.push(String(input)); calls++;
      return calls < 3 ? new Response('', { status: 503 }) : new Response('ok');
    }) as typeof fetch });
  assert.equal(response.bytes.toString(), 'ok');
  assert.deepEqual(sleeps, [500, 1000]);
  assert.equal(new Set(urls).size, 1);
  calls = 0;
  await assert.rejects(readReceiptResource('https://cdn.example.invalid/missing', { maximumBytes: 100,
    sleep: async () => undefined, fetch: (async () => { calls++; return new Response('', { status: 404 }); }) as typeof fetch }), /404/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(receiptReadWithRetry(async () => { calls++; throw new TransientReceiptReadError('still unavailable'); },
    { sleep: async () => undefined }), /still unavailable/);
  assert.equal(calls, 3);
});

test('S3 receipt maintenance preserves every HTTP/custom header and uses a single conditional PUT', async () => {
  const original = receiptFixtureObject('111k/1000001.json', '{"name":"Receipt #1"}');
  const writes: Record<string, unknown>[] = [];
  let reads = 0;
  const client = { send: async (command: GetObjectCommand | PutObjectCommand) => {
    if (command instanceof GetObjectCommand) {
      reads++;
      if (reads === 1) throw new TransientReceiptReadError('temporary read failure');
      return { Body: { transformToByteArray: async () => Buffer.from(original.body) }, ContentLength: Buffer.byteLength(original.body),
        ETag: original.etag, ContentType: original.httpMetadata.contentType, CacheControl: original.httpMetadata.cacheControl,
        ContentEncoding: 'identity', ContentDisposition: 'inline; filename="receipt.json"', ContentLanguage: 'en',
        Expires: new Date('2030-01-01T00:00:00.000Z'), WebsiteRedirectLocation: '/preserved', Metadata: original.customMetadata };
    }
    writes.push(command.input as unknown as Record<string, unknown>);
    return { ETag: receiptEtag(command.input.Body as Buffer) };
  }, destroy() {} } as unknown as S3Client;
  const storage = new S3ReceiptMetadataStorage(client, { sleep: async () => undefined });
  const loaded = await storage.get(original.key);
  const body = '{"name":"Receipt #1","image":"https://example.invalid/image.png"}';
  const write: ReceiptMetadataWrite = { key: loaded.key, body, expectedEtag: loaded.etag, httpMetadata: loaded.httpMetadata,
    customMetadata: { ...loaded.customMetadata, sha256: receiptSha256(body) } };
  await storage.put(write);
  assert.equal(reads, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].IfMatch, original.etag);
  assert.equal(writes[0].ContentEncoding, 'identity');
  assert.equal(writes[0].ContentDisposition, 'inline; filename="receipt.json"');
  assert.equal(writes[0].ContentLanguage, 'en');
  assert.equal((writes[0].Expires as Date).toISOString(), '2030-01-01T00:00:00.000Z');
  assert.equal(writes[0].WebsiteRedirectLocation, '/preserved');
  assert.deepEqual(writes[0].Metadata, write.customMetadata);
  await assert.rejects(storage.put({ ...write, key: '111k/1.json' }), /Only digital artwork receipt/);
  assert.equal(writes.length, 1);
});
