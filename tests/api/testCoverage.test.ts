import assert from 'node:assert/strict';
import { globSync, mkdirSync, mkdtempDisposableSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { shopTestCommand, shopTestSuites } from '../../scripts/test-shop.ts';

test('API release suites bound parallel files and accept explicit Node test concurrency', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-test-concurrency-'));
  for (const [suite, directory, limit] of [['api', 'test', 4], ['runtime', 'runtime-test', 3]] as const) {
    const path = `cloud/workers/api/${directory}`;
    mkdirSync(join(root.path, path), { recursive: true });
    const files = ['one.test.ts', 'two.test.ts'].map(file => `${path}/${file}`);
    for (const file of [...files, `${path}/fixture.ts`]) writeFileSync(join(root.path, file), '');
    for (const override of [[], ['--test-concurrency=1'], ['--test-concurrency', '2']]) {
      const { args, count } = shopTestCommand(suite, override, root.path);
      assert.equal(count, 2);
      const flags = override.length ? override : [`--test-concurrency=${limit}`];
      assert.deepEqual(args.slice(0, -2), ['--import', 'tsx', '--test', ...flags]);
      assert.deepEqual(args.slice(-2).sort(), files);
    }
  }
});

test('API and unit checks run every routine test file once', () => {
  const { api, unit } = shopTestSuites();
  const shared = globSync(['cloud/workers/api/test/*.test.ts', 'tests/api/*.test.ts', 'tests/integration/*.test.ts']);
  assert.deepEqual([...api, ...unit].sort(), [...shared, ...globSync('tests/*.test.ts')].sort());
  const selected = new Set(api);
  assert.ok(selected.has('tests/api/checkCommerceReadiness.test.ts'), 'API releases must test bounded Commerce readiness');
  for (const file of [...shared, 'tests/ethereumLocalReveal.test.ts', 'tests/ethereum111kReplacementCleanup.test.ts']) {
    assert.ok(selected.has(file), file);
  }
});

test('API checks follow static and dynamic Worker imports through nested and cyclic modules', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-test-selection-'));
  function write(path: string, code: string) {
    const file = join(root.path, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, code);
  }
  write('cloud/workers/api/src/example.ts', 'export default 1');
  write('tests/direct.test.ts', "import '../cloud/workers/api/src/example.ts'");
  write('tests/indirect.test.ts', "import('./helpers/fixture.js')");
  write('tests/helpers/fixture.ts', "export { default } from '../../cloud/workers/api/src/example.ts'");
  write('tests/deep.test.ts', "import './helpers/first.js'");
  write('tests/shared.test.ts', "import './helpers/second.js'");
  write('tests/helpers/first.ts', "import './second.js'; import('./bridge.ts')");
  write('tests/helpers/second.ts', "import './first.js'");
  write('tests/helpers/bridge.ts', "const url = new URL('./fixture.js?fresh', import.meta.url); await import(url.href)");
  write('tests/url.test.ts', "import(new URL('../cloud/workers/api/src/example.ts', import.meta.url).href)");
  write('tests/variable.test.ts', "const url = new URL('../cloud/workers/api/src/example.ts', import.meta.url); await import(url.href)");
  write('tests/fresh.test.ts', "import('./helpers/fixture.ts?fresh=1')");
  write('tests/cached.test.ts', "const href = new URL('./helpers/fixture.ts', import.meta.url).href; await import(`${href}?t=${Date.now()}`)");
  write('tests/unrelated.test.ts', "const url = new URL('../cloud/workers/api/src/example.ts', import.meta.url); import('./other.test.ts')");
  write('tests/other.test.ts', "import './unrelated.test.ts'; const message = '../cloud/workers/api/src/example.ts'");
  const { api, unit } = shopTestSuites(root.path);
  assert.deepEqual(api.sort(), [
    'tests/cached.test.ts', 'tests/deep.test.ts', 'tests/direct.test.ts', 'tests/fresh.test.ts',
    'tests/indirect.test.ts', 'tests/shared.test.ts', 'tests/url.test.ts', 'tests/variable.test.ts',
  ]);
  assert.deepEqual(unit.sort(), ['tests/other.test.ts', 'tests/unrelated.test.ts']);
  unlinkSync(join(root.path, 'cloud/workers/api/src/example.ts'));
  assert.deepEqual(shopTestSuites(root.path).api.sort(), api, 'Missing Worker imports must still run in the API checks');
});
