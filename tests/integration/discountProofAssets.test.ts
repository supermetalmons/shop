import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { build, createServer } from 'vite';
import { PublicKey } from '@solana/web3.js';
import { discountProofFiles } from '../../shared/discountProofs.ts';
import { FRONTEND_DROPS } from '../../src/config/deployment.ts';
import { createViteConfig } from '../../vite.config.ts';

type Lookup = typeof import('../../src/lib/discounts.ts');

async function buildLookup() {
  const built = await build({
    ...createViteConfig('production'), configFile: false, publicDir: false, logLevel: 'silent',
    build: { write: false, lib: { entry: resolve('src/lib/discounts.ts'), formats: ['es'] } },
  });
  const files = new Map<string, string>();
  let entry = '';
  for (const output of Array.isArray(built) ? built : [built]) {
    assert.ok('output' in output);
    for (const item of output.output) {
      if (item.type === 'chunk') {
        assert.ok(!item.moduleIds.some(id => id.includes('/drops/discountMerkles/')));
        if (item.isEntry) entry = item.code;
      } else if (item.fileName.startsWith(discountProofFiles.directory + '/')) {
        files.set('/' + item.fileName, String(item.source));
      }
    }
  }
  assert.ok(entry);
  const url = 'data:text/javascript;base64,' + Buffer.from(entry).toString('base64');
  return { files, load: (name: string): Promise<Lookup> => import(url + '#' + name) };
}

test('a build rejects missing wallets and incorrect proof hashes', async () => {
  using root = mkdtempDisposableSync(resolve(tmpdir(), 'discount-source-'));
  const dir = resolve(root.path, 'src/drops/discountMerkles');
  mkdirSync(dir, { recursive: true });
  const data = JSON.parse(readFileSync('src/drops/discountMerkles/clear_cards.json', 'utf8'));
  const compile = () => {
    writeFileSync(resolve(dir, 'clear_cards.json'), JSON.stringify(data));
    return build({ ...createViteConfig('production'), root: root.path, configFile: false,
      logLevel: 'silent', build: { write: false } });
  };
  const address = Object.keys(data.proofs)[0];
  data.proofs[address][0] = '0'.repeat(64);
  await assert.rejects(compile(), /Invalid discount proof/);
  delete data.proofs[address];
  await assert.rejects(compile(), /Incomplete or incorrect wallet list/);
});

test('production serves the exact canonical proofs in separate wallet buckets', async t => {
  const { files, load } = await buildLookup();
  const { getDiscountProof } = await load('production');
  const requested = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(!requested.has(url), 'a bucket should load once across all lookups and drops in a family');
    requested.add(url);
    const body = files.get(url);
    assert.ok(body, 'each URL must point to a built asset');
    return new Response(body, { headers: { 'Content-Type': 'application/json' } });
  });
  const families = new Set<string>();
  for (const { dropId, dropFamily, discountMerkleRoot } of Object.values(FRONTEND_DROPS)) {
    const { proofs } = JSON.parse(readFileSync(`src/drops/discountMerkles/${dropFamily}.json`, 'utf8')) as { proofs: Record<string, string[]> };
    if (!families.has(dropFamily)) {
      families.add(dropFamily);
      const restored: Record<string, string[]> = {};
      for (let bucket = 0; bucket < discountProofFiles.count; bucket++) {
        const url = '/' + discountProofFiles.path(dropFamily, discountMerkleRoot, bucket);
        const asset = JSON.parse(files.get(url)!);
        assert.equal(asset.root, discountMerkleRoot);
        assert.equal(asset.bucket, bucket);
        for (const [address, proof] of Object.entries(asset.proofs)) {
          assert.equal(new PublicKey(address).toBytes()[0] >>> 3, bucket);
          assert.ok(!Object.hasOwn(restored, address));
          restored[address] = proof as string[];
        }
      }
      assert.deepEqual(restored, proofs);
    }
    for (const [address, proof] of Object.entries(proofs)) {
      const actual = await getDiscountProof(dropId, address);
      assert.deepEqual(actual?.map(node => Buffer.from(node).toString('hex')), proof);
    }
  }
  assert.equal(files.size, families.size * discountProofFiles.count);
  assert.ok(requested.size > 0);
});

test('the dev server supports listed and unlisted wallets without requesting individual addresses', async t => {
  const server = await createServer({
    ...createViteConfig('test'), configFile: false, envDir: false, logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [], entries: [] },
  });
  t.after(() => server.close());
  await server.listen();
  const listening = server.httpServer?.address();
  assert.ok(listening && typeof listening === 'object');
  const origin = `http://127.0.0.1:${listening.port}`;
  const read = globalThis.fetch;
  const timeout = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout')!;
  Object.defineProperty(AbortSignal, 'timeout', { value: undefined });
  t.after(() => { Object.defineProperty(AbortSignal, 'timeout', timeout); });
  const load = t.mock.method(globalThis, 'fetch', (path: string, init: RequestInit) => read(origin + path, init));
  const { isDiscountListed: listed, getDiscountProof: proof } = await server.ssrLoadModule('/src/lib/discounts.ts') as Lookup;
  const sentinel = PublicKey.default.toBase58();
  const absent = new PublicKey(new Uint8Array(32).fill(255)).toBase58();
  assert.deepEqual(await Promise.all([listed('mi_note_cards', sentinel), proof('mi_note_cards_devnet', sentinel)]), [true, []]);
  assert.equal(load.mock.callCount(), 1);
  assert.equal(await listed('mi_note_cards', absent), false);
  assert.equal(await proof('mi_note_cards', absent), null);
  const root = FRONTEND_DROPS.mi_note_cards.discountMerkleRoot;
  assert.deepEqual(load.mock.calls.map(call => call.arguments[0]), [
    `/assets/discount-proofs/v1/mi_note_cards/${root}/0.json`,
    `/assets/discount-proofs/v1/mi_note_cards/${root}/31.json`,
  ]);
});

test('failed, stale or invalid proof buckets reject lookups and allow a corrected retry', async t => {
  const { files, load } = await buildLookup();
  const { isDiscountListed: listed, getDiscountProof: proof } = await load('retry');
  const drop = FRONTEND_DROPS.card_nft_2;
  const { root, proofs } = JSON.parse(readFileSync('src/drops/discountMerkles/card_nft_2.json', 'utf8'));
  const address = Object.keys(proofs)[0];
  const bucket = discountProofFiles.bucketFor(address);
  const valid = JSON.parse(files.get('/' + discountProofFiles.path(drop.dropFamily, root, bucket))!);
  const incomplete = { ...valid.proofs };
  delete incomplete[address];
  assert.ok(Object.keys(incomplete).length);
  const responses = [
    new TypeError('Network unavailable'),
    new DOMException('Request timed out', 'TimeoutError'),
    new Response(null, { status: 503 }),
    Response.json({ ...valid, root: '0'.repeat(64) }),
    Response.json({ ...valid, bucket: bucket + 1 }),
    Response.json({ ...valid, proofs: {} }),
    Response.json({ ...valid, proofs: incomplete }),
    Response.json({ ...valid, proofs: { [address]: ['invalid'] } }),
    Response.json({ ...valid, proofs: { [address]: [] } }),
    Response.json({ ...valid, proofs: { [address]: ['0'.repeat(64), ...proofs[address].slice(1)] } }),
    Response.json(valid),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const next = responses.shift();
    if (!(next instanceof Response)) throw next;
    return next;
  });
  const total = responses.length;
  for (let attempt = 1; attempt < total; attempt++) {
    await Promise.all([assert.rejects(listed(drop.dropId, address)), assert.rejects(proof(drop.dropId, address))]);
    assert.equal(fetch.mock.callCount(), attempt);
  }
  assert.equal(await listed(drop.dropId, address), true);
  const actual = await proof(drop.dropId, address);
  assert.deepEqual(actual?.map(node => Buffer.from(node).toString('hex')), proofs[address]);
  assert.equal(fetch.mock.callCount(), total);
});

test('stalled proof requests and body reads release the bucket even if they ignore abort', { timeout: 10_000 }, async t => {
  const { files, load } = await buildLookup();
  const { isDiscountListed } = await load('timeout');
  const lookup = () => isDiscountListed('mi_note_cards', PublicKey.default.toBase58());
  let deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const headers = Promise.withResolvers<Response>();
  const body = Promise.withResolvers<string>();
  const reading = Promise.withResolvers<void>();
  const response = new Response();
  t.mock.method(response, 'text', () => { reading.resolve(); return body.promise; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (++calls === 1) return headers.promise;
    if (calls === 2) return response;
    return new Response(files.get(url));
  });

  const first = lookup();
  deadline.abort();
  await assert.rejects(first, { name: 'AbortError' });
  deadline = new AbortController();
  const second = lookup();
  await reading.promise;
  deadline.abort();
  await assert.rejects(second, { name: 'AbortError' });
  deadline = new AbortController();
  assert.equal(await lookup(), true);
  headers.reject(new Error('Late fetch error'));
  body.resolve('Stale data');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await lookup(), true);
  assert.equal(calls, 3);
});
