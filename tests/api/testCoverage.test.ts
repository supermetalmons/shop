import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { shopTestCommand, shopTestCommands, shopTestSuites } from '../../scripts/test-shop.ts';

test('the test runner leaves stdout exclusively to the JUnit reporter', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-test-reporter-'));
  symlinkSync(join(import.meta.dirname, '../../node_modules'), join(root.path, 'node_modules'), 'dir');
  mkdirSync(join(root.path, 'tests'));
  writeFileSync(join(root.path, 'tests/example.test.ts'), "import test from 'node:test'; test('example', () => {});");
  const runner = join(import.meta.dirname, '../../scripts/test-shop.ts');
  const result = spawnSync(process.execPath, [runner, 'all', '--test-reporter=junit'], {
    cwd: root.path, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: undefined },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^<\?xml\b/);
  assert.match(result.stdout, /<testcase name="example"/);
});

function runtimeFixture(root: string) {
  symlinkSync(join(import.meta.dirname, '../../node_modules'), join(root, 'node_modules'), 'dir');
  const directory = join(root, 'cloud/workers/api/runtime-test');
  mkdirSync(directory, { recursive: true });
  for (const name of ['ethereum-reveal-runtime', 'ordinary']) {
    writeFileSync(join(directory, name + '.test.ts'), `import test from 'node:test'; test('${name}', () => {});`);
  }
  const runner = join(import.meta.dirname, '../../scripts/test-shop.ts');
  return (options: string) => {
    const result = spawnSync(process.execPath, [runner, 'runtime'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: options },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
}

test('inherited JUnit settings produce one complete runtime report on stdout or disk', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-runtime-reporter-'));
  const run = runtimeFixture(root.path);
  for (const options of ['--test-reporter=junit', '--no-warnings --test-reporter junit --test-reporter-destination="report file.xml"']) {
    const stdout = run(options);
    const xml = options.includes('destination') ? readFileSync(join(root.path, 'report file.xml'), 'utf8') : stdout;
    assert.equal(xml.match(/<\?xml\b/g)?.length, 1);
    assert.equal(xml.match(/<testcase name="ethereum-reveal-runtime"/g)?.length, 1);
    assert.equal(xml.match(/<testcase name="ordinary"/g)?.length, 1);
  }
});

test('inherited sharding selects from the full runtime suite', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-runtime-shard-'));
  const run = runtimeFixture(root.path);
  const stdout = run('--test-shard=2/2');
  assert.match(stdout, /ordinary/);
  assert.doesNotMatch(stdout, /ethereum-reveal-runtime/);
});

test('inherited global setup runs once for the runtime suite', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-runtime-setup-'));
  const run = runtimeFixture(root.path);
  writeFileSync(join(root.path, 'setup.mjs'), "export function globalSetup() { console.log('setup started'); }");
  const stdout = run('--no-warnings --test-global-setup ./setup.mjs');
  assert.equal(stdout.match(/setup started/g)?.length, 1);
});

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

test('the default runtime gate runs the 200-request reveal test alone and every runtime file once', () => {
  const [stress, rest, ...extra] = shopTestCommands('runtime', [], process.cwd(), '--no-warnings');
  const reveal = join('cloud', 'workers', 'api', 'runtime-test', 'ethereum-reveal-runtime.test.ts');
  assert.deepEqual(extra, []);
  assert.deepEqual(stress, { args: ['--import', 'tsx', '--test', reveal], count: 1 });
  assert.ok(rest.args.includes('--test-concurrency=3'));
  assert.deepEqual([reveal, ...rest.args.slice(-rest.count)].sort(), globSync('cloud/workers/api/runtime-test/**/*.test.ts').sort());
  for (const options of [['--test-reporter=junit'], ['--test-concurrency=1'], ['--test-name-pattern=reveal']]) {
    assert.deepEqual(shopTestCommands('runtime', options), [shopTestCommand('runtime', options)]);
  }
  for (const options of ['"--test_reporter=junit"', '--test-reporter-destination=report.xml', '--test-rerun-failures=rerun.json',
    '--no-test-randomize', '--experimental-test-isolation=none']) {
    assert.deepEqual(shopTestCommands('runtime', [], process.cwd(), options), [shopTestCommand('runtime', [])]);
  }
});

test('routine and split checks cover the same test tree, with Worker tests only in the split checks', () => {
  const { api, unit } = shopTestSuites();
  const shared = globSync(['tests/api/**/*.test.ts', 'tests/integration/**/*.test.ts']);
  const routine = globSync('tests/**/*.test.ts').filter(file => !file.startsWith('tests/ethereum/')).sort();
  assert.deepEqual(shopTestCommand('all', []).args.slice(3), routine);
  assert.deepEqual([...api, ...unit].sort(), [...globSync('cloud/workers/api/test/**/*.test.ts'), ...routine].sort());
  const selected = new Set(api);
  assert.ok(selected.has('tests/api/checkCommerceReadiness.test.ts'), 'API releases must test bounded Commerce readiness');
  for (const file of [...shared, 'tests/features/ethereum/reveal/ethereumLocalReveal.test.ts', 'tests/features/ethereum/reveal/ethereum111kReplacementCleanup.test.ts']) {
    assert.ok(selected.has(file), file);
  }
});

test('nested tests stay in their release suites and local Ethereum tests stay opt-in', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-test-tree-'));
  const feature = 'tests/features/ethereum/reveal/reader.test.ts';
  const api = 'tests/api/checkout/orders.test.ts';
  const integration = 'tests/integration/metadata/ethereumRemote.test.ts';
  const worker = 'cloud/workers/api/test/delivery/recovery.test.ts';
  const runtime = 'cloud/workers/api/runtime-test/delivery/recovery.test.ts';
  const frontend = 'cloud/workers/frontend/test/routes/wallet.test.ts';
  const foundry = 'tests/ethereum/local/receipt.test.ts';
  for (const file of [feature, api, integration, worker, runtime, frontend, foundry, 'tests/features/ethereum/helper.ts']) {
    mkdirSync(dirname(join(root.path, file)), { recursive: true });
    writeFileSync(join(root.path, file), '');
  }
  for (const [suite, expected] of Object.entries({
    all: [feature, api, integration], api: [worker, api, integration], unit: [feature],
    runtime: [runtime], frontend: [frontend], ethereum: [foundry, feature, integration],
  })) {
    const { args, count } = shopTestCommand(suite, ['--test-concurrency=1'], root.path);
    assert.equal(count, expected.length, suite);
    assert.deepEqual(args, ['--import', 'tsx', '--test', '--test-concurrency=1', ...expected.sort()], suite);
  }
  for (const scope of ['ethereum', 'ethereum/reveal']) {
    const command = shopTestCommand('feature', [scope, '--test-name-pattern=reader'], root.path);
    assert.deepEqual(command.args, ['--import', 'tsx', '--test', '--test-name-pattern=reader', feature]);
  }
  assert.throws(() => shopTestCommand('feature', ['../ethereum'], root.path), /Expected a directory/);
  assert.throws(() => shopTestCommand('feature', ['missing'], root.path), /No missing tests/);
  unlinkSync(join(root.path, feature));
  assert.throws(() => shopTestCommand('unit', [], root.path), /No unit tests/);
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
  write('tests/features/orders/nested.test.ts', "import '../../helpers/fixture.ts'");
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
  write('tests/base.test.ts', "const base = import.meta.url; await import(new URL('../cloud/workers/api/src/example.ts', base).href)");
  write('tests/conditional.test.ts', "let path = './other.test.ts'; if (flag) path = '../cloud/workers/api/src/example.ts'; await import(path)");
  write('tests/deferred.test.ts', "let path = './other.test.ts'; const load = () => import(path); path = '../cloud/workers/api/src/example.ts'; await load()");
  write('tests/reassigned.test.ts', "let path = '../cloud/workers/api/src/example.ts'; path = './other.test.ts'; await import(path)");
  write('tests/suffix.test.ts', "await import(`./other.test.ts?version=${(await import('../cloud/workers/api/src/example.ts')).default}`)");
  write('tests/unrelated.test.ts', "const url = new URL('../cloud/workers/api/src/example.ts', import.meta.url); import('./other.test.ts')");
  write('tests/other.test.ts', "import './unrelated.test.ts'; const message = '../cloud/workers/api/src/example.ts'");
  const { api, unit } = shopTestSuites(root.path);
  assert.deepEqual(api.sort(), [
    'tests/base.test.ts', 'tests/cached.test.ts', 'tests/conditional.test.ts', 'tests/deep.test.ts', 'tests/deferred.test.ts',
    'tests/direct.test.ts', 'tests/features/orders/nested.test.ts',
    'tests/fresh.test.ts', 'tests/indirect.test.ts', 'tests/shared.test.ts', 'tests/suffix.test.ts', 'tests/url.test.ts', 'tests/variable.test.ts',
  ]);
  assert.deepEqual(unit.sort(), ['tests/other.test.ts', 'tests/reassigned.test.ts', 'tests/unrelated.test.ts']);
  unlinkSync(join(root.path, 'cloud/workers/api/src/example.ts'));
  assert.deepEqual(shopTestSuites(root.path).api.sort(), api, 'Missing Worker imports must still run in the API checks');
});

test('Worker import paths survive local scopes and equivalent URL bases', () => {
  using root = mkdtempDisposableSync(join(tmpdir(), 'shop-import-selection-'));
  const worker = '../cloud/workers/api/src/example.ts';
  const outer = `const path = '${worker}';`;
  const cases = {
    api: {
      loop: `${outer} for (const path of paths) {} await import(path);`,
      keys: `${outer} for (const path in paths) {} await import(path);`,
      counter: `${outer} for (let path = 0; path < 1; path++) {} await import(path);`,
      caught: `${outer} try {} catch (path) {} await import(path);`,
      functionScoped: `{ var path = '${worker}'; } await import(path);`,
      writer: `let path = './other.ts'; change(); await import(path); function change() { path = '${worker}'; }`,
      iterations: `let path = './other.ts'; for (let i = 0; i < 2; i++) { await import(path); path = '${worker}'; }`,
      copied: `const base = new URL(import.meta.url); await import(new URL('${worker}', base).href);`,
      directory: `const dir = new URL('.', import.meta.url); await import(new URL('${worker}', dir).href);`,
      cached: `const url = new URL('${worker}', import.meta.url); await import(url.href + '?v=1');`,
    },
    unit: {
      parameter: `${outer} function load({ file: path }) { return import(path); }`,
      destructured: `${outer} function load() { const [path] = paths; return import(path); }`,
      remote: `const dir = new URL('.', 'https://example.com/'); await import(new URL('${worker}', dir).href);`,
    },
  };
  mkdirSync(join(root.path, 'tests'));
  for (const group of Object.values(cases)) {
    for (const [name, code] of Object.entries(group)) writeFileSync(join(root.path, 'tests', name + '.test.ts'), code);
  }
  const suites = shopTestSuites(root.path);
  for (const suite of ['api', 'unit'] as const) {
    assert.deepEqual(suites[suite], Object.keys(cases[suite]).sort().map(name => `tests/${name}.test.ts`));
  }
});
