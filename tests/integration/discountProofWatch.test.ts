import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { build, createServer } from 'vite';
import { discountProofAssets } from '../../scripts/shared/discountProofAssets.ts';
import { discountProofFiles } from '../../shared/discountProofs.ts';

for (const initial of ['missing', 'malformed', 'valid']) test(`dev starts with ${initial} proofs and recovers from edits`, async t => {
  using root = mkdtempDisposableSync(resolve(tmpdir(), 'discount-dev-'));
  const directory = resolve(realpathSync(root.path), 'src/drops/discountMerkles');
  const file = resolve(directory, 'sample.json');
  const read = (family: string) => readFileSync(`src/drops/discountMerkles/${family}.json`, 'utf8');
  if (initial !== 'missing') {
    mkdirSync(directory, { recursive: true });
    writeFileSync(file, initial === 'valid' ? read('clear_cards') : '{');
  }
  writeFileSync(resolve(root.path, 'entry.js'), "export { default } from 'virtual:discount-proof-checksums';");
  const server = await createServer({
    root: root.path, configFile: false, logLevel: 'silent', plugins: [discountProofAssets()],
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [], entries: [] },
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    assert.ok(address && typeof address === 'object');
    const verify = async (family: string, available = true) => {
      const hash = JSON.parse(read(family)).root;
      const path = discountProofFiles.path('sample', hash, 0);
      const response = await fetch(`http://127.0.0.1:${address.port}/${path}`);
      const { default: checksums } = await server.ssrLoadModule('/entry.js');
      assert.equal(response.status, available ? 200 : 404);
      if (!available) return assert.deepEqual(checksums, {});
      assert.equal(checksums[hash][0], createHash('sha256').update(await response.text()).digest('hex'));
    };
    const edit = (contents: string, event = 'change') => {
      writeFileSync(file, contents);
      server.watcher.emit('all', event, file);
    };
    if (initial !== 'valid') {
      await verify('clear_cards', false);
      mkdirSync(directory, { recursive: true });
      edit(read('clear_cards'), initial === 'missing' ? 'add' : 'change');
    }
    await verify('clear_cards');
    const error = t.mock.method(server.config.logger, 'error', () => {});
    edit('{');
    assert.equal(error.mock.callCount(), 1);
    await verify('clear_cards');
    edit(read('drifella_shirt'));
    await verify('drifella_shirt');
  } finally {
    await server.close();
  }
});

test('watch builds refresh the discount files and embedded checksums together', { timeout: 20_000 }, async () => {
  using root = mkdtempDisposableSync(resolve(tmpdir(), 'discount-watch-'));
  const directory = resolve(root.path, 'src/drops/discountMerkles');
  mkdirSync(directory, { recursive: true });
  const entry = resolve(root.path, 'entry.js');
  writeFileSync(entry, "export { default } from 'virtual:discount-proof-checksums';");
  const install = (family: string, name = 'sample') => {
    const data = readFileSync(`src/drops/discountMerkles/${family}.json`, 'utf8');
    writeFileSync(resolve(directory, name + '.json'), data);
    return JSON.parse(data).root as string;
  };
  const first = install('clear_cards');
  const watcher = await build({
    root: root.path, configFile: false, logLevel: 'silent', plugins: [discountProofAssets()],
    build: { watch: {}, lib: { entry, formats: ['es'], fileName: () => 'entry.mjs' } },
  });
  assert.ok('on' in watcher);
  let built = Promise.withResolvers<void>();
  watcher.on('event', event => {
    if (event.code === 'ERROR') built.reject(event.error);
    if (event.code === 'END') built.resolve();
  });
  const verify = async (hash: string, name = 'sample') => {
    await built.promise;
    const code = readFileSync(resolve(root.path, 'dist/entry.mjs'), 'utf8');
    const body = readFileSync(resolve(root.path, 'dist', discountProofFiles.path(name, hash, 0)));
    assert.ok(code.includes(hash));
    assert.ok(code.includes(createHash('sha256').update(body).digest('hex')));
    built = Promise.withResolvers<void>();
    return code;
  };
  try {
    await verify(first);
    const replacement = install('drifella_shirt');
    assert.ok(!(await verify(replacement)).includes(first));
    const added = install('clear_cards', 'second');
    await verify(added, 'second');
    unlinkSync(resolve(directory, 'second.json'));
    assert.ok(!(await verify(replacement)).includes(added));
  } finally {
    await watcher.close();
  }
});
