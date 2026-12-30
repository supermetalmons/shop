import assert from 'node:assert/strict';
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { reviewProductionExports } from '../../../scripts/lib/productionExportExceptions.ts';

const issue = ['src/example.ts', 'exports', 'example'] as const;
const toolingException = [...issue, 'tooling', 'scripts/example.ts'] as const;

function project(t: TestContext) {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'shop-exports-'));
  t.after(() => directory.remove());
  function write(path: string, source: string) {
    const file = join(directory.path, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return { root: directory.path, write };
}

test('production export exceptions require unique entries with classified evidence', t => {
  const { root } = project(t);
  const check = (baseline: unknown) => reviewProductionExports([], baseline, root);
  assert.throws(() => check([issue]), /reason, and evidence/);
  assert.throws(() => check([toolingException, toolingException]), /Duplicate/);
  assert.throws(() => check([[...issue, 'test', 'tests/example.test.ts']]), /Unknown/);
  assert.throws(() => check([[...issue, 'tooling', 'tests/example.test.ts']]), /does not match/);
  assert.throws(() => check([[...issue, 'tooling', '../outside.ts']]), /repository-relative/);
  assert.throws(() => check([[...issue, 'compatibility', 'missing.md']]), /ENOENT/);
});

test('retained evidence must use the exact export in the recorded tool', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export function example() {}');
  write('scripts/other.ts', "import { example } from '../src/example.ts'; example();");
  const check = (update: boolean) => reviewProductionExports([issue], [toolingException], root, update);
  assert.throws(() => check(false), /no longer references/);
  write('scripts/example.ts', "const example = 1; void { example }.example;");
  assert.throws(() => check(false), /no longer references/);
  assert.throws(() => check(true), /no longer references/);
  write('scripts/adapter.ts', "export { example as renamed } from '../src/example.ts';");
  write('scripts/example.ts', "import { renamed } from './adapter.ts'; renamed();");
  assert.deepEqual(check(true).reviewed, [toolingException]);
});

test('baseline updates prune deleted findings and evidence without accepting new exports', t => {
  const { root, write } = project(t);
  const baseline = [toolingException, ['src/gone.ts', 'exports', 'gone', 'compatibility', 'gone.md']];
  assert.deepEqual(reviewProductionExports([], baseline, root, true).reviewed, []);
  write('src/example.ts', 'export const example = 1;');
  write('scripts/example.ts', "import { example } from '../src/example.ts'; void example;");
  assert.deepEqual(reviewProductionExports([issue], baseline, root, true).reviewed, [toolingException]);
  assert.throws(() => reviewProductionExports([issue], [], root, true), /explicit reason and evidence/);
  assert.equal(baseline.length, 2);
});

test('test references follow re-exports, aliases and typed Worker loaders', t => {
  const { root, write } = project(t);
  write('shared/source.ts', 'export const original = 1; export const sibling = 2;');
  write('scripts/shared.ts', "export { original as exposed } from '../shared/source.js';");
  write('tests/features/example.test.ts', "import { exposed as alias } from '../../scripts/shared.ts'; void { alias };");
  write('cloud/workers/api/src/index.ts', 'export function handler() {} export function unused() {}');
  write('cloud/workers/api/test/loader.ts', "export const load = () => import('../src/index.ts');");
  write('cloud/workers/api/runtime-test/child.ts', `
    import { load } from '../test/loader.ts';
    const { handler: request } = await load();
    request();
  `);
  const issues = [
    ['shared/source.ts', 'exports', 'original'],
    ['scripts/shared.ts', 'exports', 'exposed'],
    ['shared/source.ts', 'exports', 'sibling'],
    ['cloud/workers/api/src/index.ts', 'nsExports', 'entrypoint.handler'],
    ['cloud/workers/api/src/index.ts', 'nsExports', 'entrypoint.unused'],
  ] as const;
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, [issues[2], issues[4]]);
  assert.deepEqual(reviewProductionExports([issues[0]], [], root).actual, []);
  write('scripts/consumer.ts', "import * as api from './shared.js'; void api.exposed;");
  assert.deepEqual(reviewProductionExports([issues[0]], [], root).actual, [issues[0]]);
});

test('losing the last test reference requires review even when a namesake or unused import remains', t => {
  const { root, write } = project(t);
  const issues = [['src/example.ts', 'exports', 'example']] as const;
  write('src/example.ts', 'export const example = 1;');
  write('src/other.ts', 'export const example = 2;');
  write('tests/example.test.ts', "import * as api from '../src/example.ts'; void api.example;");
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, []);
  write('tests/example.test.ts', `
    import { example } from '../src/example.ts';
    import * as api from '../src/other.ts';
    void api.example;
    void { example: 'example' };
  `);
  const remaining = reviewProductionExports(issues, [], root).actual;
  assert.deepEqual(remaining, issues);
  assert.throws(() => reviewProductionExports(remaining, [], root, true), /explicit reason and evidence/);
});

test('a default import follows a named export through an adapter', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export function example() {}');
  write('src/adapter.ts', "export { example as default } from './example.ts';");
  const issues = [['src/example.ts', 'exports', 'example']] as const;
  const consumer = "import run from '../src/adapter.ts'; run();";
  write('tests/example.test.ts', consumer);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, []);
  write('tests/example.test.ts', "import { example } from '../src/example.ts'; example();");
  write('scripts/run.ts', consumer);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, issues);
});

test('existing reviews, mixed tool usage and duplicate findings stay visible even with test coverage', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export const example = 1; export const legacy = 2; export const tested = 3;');
  write('scripts/example.ts', "import { example } from '../src/example.ts'; void example;");
  write('scripts/example.test.mjs', "import { example, legacy, tested } from '../src/example.ts'; void [example, legacy, tested];");
  const issues = [
    ['src/example.ts', 'exports', 'example'],
    ['src/example.ts', 'exports', 'legacy'],
    ['src/example.ts', 'exports', 'tested'],
    ['src/example.ts', 'duplicates', 'tested = other'],
  ] as const;
  write('README.md', 'Keep legacy compatibility.');
  const baseline = [[...issues[1], 'compatibility', 'README.md']];
  assert.deepEqual(reviewProductionExports(issues, baseline, root).actual, [issues[0], issues[1], issues[3]]);
});

test('new Worker registrations require review for both the implementation and the entry module', t => {
  const { root, write } = project(t);
  const worker = 'cloud/workers/api';
  write(`${worker}/src/service.ts`, 'export class ExampleObject {} export class ExampleWorkflow {} export class Maintenance {}');
  write(`${worker}/src/other.ts`, 'export class ExampleObject {}');
  write(`${worker}/src/index.ts`, `
    export { ExampleObject, ExampleWorkflow, Maintenance } from './service.js';
    export function handleRequest() {}
  `);
  write(`${worker}/test/service.test.ts`, `
    import { ExampleObject, ExampleWorkflow, Maintenance, handleRequest } from '../src/index.ts';
    import { ExampleObject as DirectObject } from '../src/service.ts';
    import { ExampleObject as OtherObject } from '../src/other.ts';
    void [ExampleObject, ExampleWorkflow, Maintenance, handleRequest];
    void [DirectObject, OtherObject];
  `);
  write(`${worker}/cloudflare.config.ts`, `
    import { defineWorker, exports } from 'cf/config';
    import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
    const api = defineWorker({ name: 'mons-shop-api', entrypoint, exports: {
      ExampleObject: exports.durableObject({ storage: 'sqlite' }),
      ExampleWorkflow: exports.workflow({ name: 'example' }),
    } });
  `);
  write('scripts/ops/example.wrangler.jsonc', `{
    "services": [{ "binding": "ADMIN", "service": "mons-shop-api", "entrypoint": "Maintenance", "remote": true }]
  }`);
  const platform = ['index', 'service'].flatMap(file => ['ExampleObject', 'ExampleWorkflow', 'Maintenance'].map(
    name => [`${worker}/src/${file}.ts`, 'nsExports', `entrypoint.${name}`] as const,
  ));
  const issues = [
    ...platform,
    [`${worker}/src/index.ts`, 'nsExports', 'entrypoint.handleRequest'],
    [`${worker}/src/other.ts`, 'exports', 'ExampleObject'],
  ] as const;
  const remaining = reviewProductionExports(issues, [], root).actual;
  assert.deepEqual(remaining, platform);
  assert.throws(() => reviewProductionExports(remaining, [], root, true), /explicit reason and evidence/);
});

test('Vite config counts as tooling evidence even when a test also uses the export', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export function example() {}');
  const config = "import { example } from './src/example.ts'; example();";
  write('vite.config.ts', config);
  const issue = ['src/example.ts', 'exports', 'example'] as const;
  assert.deepEqual(reviewProductionExports([issue], [], root).actual, [issue]);
  write('tests/example.test.ts', "import { example } from '../src/example.ts'; example();");
  assert.deepEqual(reviewProductionExports([issue], [], root).actual, [issue]);
  const baseline = [[...issue, 'tooling', 'vite.config.ts']];
  assert.deepEqual(reviewProductionExports([issue], baseline, root).reviewed, baseline);
});

test('Worker registration follows spread options and later overrides', t => {
  const { root, write } = project(t);
  const dir = 'cloud/workers/api';
  write(`${dir}/src/index.ts`, 'export class First {} export class Second {}');
  write(`${dir}/test/worker.test.ts`, "import { First, Second } from '../src/index.ts'; void [First, Second];");
  const issues = ['First', 'Second'].map(name => [`${dir}/src/index.ts`, 'nsExports', `entrypoint.${name}`] as const);
  const config = `
    import { defineWorker, exports } from 'cf/config';
    import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
    const options = { exports: { First: exports.durableObject({ storage: 'sqlite' }) } };
    const replacement = { Second: exports.durableObject({ storage: 'sqlite' }) };
  `;
  write(`${dir}/cloudflare.config.ts`, config + "defineWorker({ name: 'api', entrypoint, ...options });");
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, [issues[0]]);
  write(`${dir}/cloudflare.config.ts`, config + "defineWorker({ name: 'api', entrypoint, ...options, exports: replacement });");
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, [issues[1]]);
});

test('destructuring defaults and literal namespace keys count in tests and tools', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export function fallback() {} export function lookup() {}');
  const issues = [['src/example.ts', 'exports', 'fallback'], ['src/example.ts', 'exports', 'lookup']] as const;
  const consumer = `
    import { fallback } from '../src/example.ts';
    import * as api from '../src/example.ts';
    function run({ handler = fallback } = {}) { handler(); }
    run();
    api['lookup']();
  `;
  write('tests/example.test.ts', consumer);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, []);
  write('scripts/example.ts', consumer);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, issues);
});

test('a changed Knip namespace or issue kind cannot silently prune a compatibility review', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export function legacy() {}');
  write('tests/example.test.ts', "import { legacy } from '../src/example.ts'; legacy();");
  write('README.md', 'Keep legacy compatibility.');
  const baseline = [['src/example.ts', 'exports', 'legacy', 'compatibility', 'README.md']];
  for (const kind of ['exports', 'nsExports']) {
    const issues = [['src/example.ts', kind, 'checkout.legacy']] as const;
    const remaining = reviewProductionExports(issues, baseline, root).actual;
    assert.deepEqual(remaining, issues);
    assert.throws(() => reviewProductionExports(remaining, baseline, root, true), /explicit reason and evidence/);
  }
});

test('URL imports and cache suffixes resolve the exact test and tooling exports', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export function direct() {} export function viaUrl() {} export function cached() {}');
  write('src/other.ts', 'export function direct() {}');
  const issues = ['direct', 'viaUrl', 'cached'].map(name => ['src/example.ts', 'exports', name] as const);
  const namesake = ['src/other.ts', 'exports', 'direct'] as const;
  const consumer = `
    const { direct: call } = await import(new URL('../src/example.ts', import.meta.url).href);
    const base = import.meta.url;
    const url = new URL('../src/example.ts?fresh', base);
    const { viaUrl } = await import(url.href);
    const href = new URL('../src/example.ts', import.meta.url).href;
    const { cached } = await import(\`\${href}?t=\${Date.now()}\`);
    call(); viaUrl(); cached();
  `;
  write('tests/example.test.ts', consumer);
  assert.deepEqual(reviewProductionExports([...issues, namesake], [], root).actual, [namesake]);
  write('tests/example.test.ts', "import { direct, viaUrl, cached } from '../src/example.ts'; direct(); viaUrl(); cached();");
  write('scripts/check.ts', consumer);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, issues);
});

test('using an export in a tool import cache key still requires review', t => {
  const { root, write } = project(t);
  write('src/version.ts', 'export const VERSION = 1;');
  write('src/asset.ts', 'export const asset = 1;');
  write('tests/example.test.ts', "import { VERSION } from '../src/version.ts'; void VERSION;");
  write('scripts/tool.ts', "import { VERSION } from '../src/version.ts'; await import(`../src/asset.ts?v=${VERSION}`);");
  const issues = [['src/version.ts', 'exports', 'VERSION']] as const;
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, issues);
});

test('reassigned import paths credit only the module selected at the import', t => {
  const { root, write } = project(t);
  const issues = ['stale', 'actual'].map(name => [`src/${name}.ts`, 'exports', 'read'] as const);
  for (const [file] of issues) write(file, 'export function read() {}');
  write('tests/example.test.ts', `
    let path = '../src/stale.ts';
    path = '../src/actual.ts';
    const { read } = await import(path);
    read();
  `);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, [issues[0]]);
  write('tests/example.test.ts', `
    let href = new URL('../src/stale.ts', import.meta.url).href;
    href = new URL('../src/actual.ts', import.meta.url).href;
    const { read } = await import(href);
    read();
  `);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, [issues[0]]);
  write('tests/example.test.ts', `
    let path = '../src/stale.ts';
    if (Math.random() < 0.5) path = '../src/actual.ts';
    const { read } = await import(path);
    read();
  `);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, issues);
});

for (const [kind, consumer] of Object.entries({
  identicalModules: `
    (await (process.env.SECOND ? import('../src/first.ts') : import('../src/second.ts'))).read();
  `,
  conditional: `
    let path = '../src/first.ts';
    if (process.env.SECOND) path = '../src/second.ts';
    const { read } = await import(path);
    read();
  `,
  deferred: `
    let path = '../src/first.ts';
    const load = () => import(path);
    path = '../src/second.ts';
    const { read } = await load();
    read();
  `,
  hoisted: `
    function load() { return import(path); }
    let path = '../src/first.ts';
    path = '../src/second.ts';
    (await load()).read();
  `,
  writer: `
    let path = '../src/first.ts';
    change();
    (await import(path)).read();
    function change() { path = '../src/second.ts'; }
  `,
  iterations: `
    let path = '../src/first.ts';
    for (let i = 0; i < 2; i++) {
      (await import(path)).read();
      path = '../src/second.ts';
    }
  `,
})) {
  test(`${kind} imports keep both possible targets under review in tests and tools`, t => {
    const { root, write } = project(t);
    const issues = ['first', 'second', 'unrelated'].map(name => [`src/${name}.ts`, 'exports', 'read'] as const);
    for (const [file] of issues) write(file, 'export function read() {} export function other() {}');
    const sibling = ['src/first.ts', 'exports', 'other'] as const;
    write('tests/static.test.ts', `
      import { other } from '../src/first.ts';
      other();
      const path = '../src/unrelated.ts';
      const load = () => import(path);
      (await load()).read();
    `);
    write('tests/consumer.test.ts', consumer);
    const expected = issues.slice(0, 2);
    assert.deepEqual(reviewProductionExports([...issues, sibling], [], root).actual, expected);
    write('tests/consumer.test.ts', `
      import { read as first } from '../src/first.ts';
      import { read as second } from '../src/second.ts';
      first(); second();
    `);
    write('scripts/consumer.ts', consumer);
    assert.deepEqual(reviewProductionExports([...issues, sibling], [], root).actual, expected);
  });
}

test('operator entry points belong to the Worker targeted by the service binding', t => {
  const { root, write } = project(t);
  const issues = [['api', 'mons-shop-api'], ['frontend', 'mons-shop']].flatMap(([worker, service]) => {
    const dir = `cloud/workers/${worker}`;
    write(`${dir}/src/index.ts`, 'export class Maintenance {} export class External {}');
    write(`${dir}/test/example.test.ts`, "import { Maintenance, External } from '../src/index.ts'; void [Maintenance, External];");
    write(`${dir}/cloudflare.config.ts`, `
      import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
      export default { worker: { name: '${service}', entrypoint } };
    `);
    return ['Maintenance', 'External'].map(name => [`${dir}/src/index.ts`, 'nsExports', `entrypoint.${name}`] as const);
  });
  write('scripts/ops/operator.wrangler.jsonc', `{
    "services": [
      { "binding": "SHOP", "service": "mons-shop", "entrypoint": "Maintenance" },
      { "binding": "OTHER", "service": "other", "entrypoint": "External" }
    ]
  }`);
  assert.deepEqual(reviewProductionExports(issues, [], root).actual, [issues[2]]);
  const evidence = 'scripts/ops/operator.wrangler.jsonc';
  const baseline = [[...issues[2], 'platform', evidence]];
  assert.deepEqual(reviewProductionExports(issues, baseline, root).reviewed, baseline);
  write(evidence, JSON.stringify({ services: [{ service: 'mons-shop-api', entrypoint: 'Maintenance' }] }));
  assert.throws(() => reviewProductionExports(issues, baseline, root), /no longer references/);
  assert.throws(() => reviewProductionExports(issues, baseline, root, true), /no longer references/);
});

test('aliases, computed keys and cache-only URL changes retain the original consumer', t => {
  const { root, write } = project(t);
  write('src/example.ts', 'export function example() {}');
  for (const consumer of [
    "function run() { call(); } const { example: call } = await import('../src/example.ts'); run();",
    "function run() { call(); } import { example as call } from '../src/example.ts'; run();",
    "import * as api from '../src/example.ts'; const key = 'example'; api[key]();",
    "(await import('../src/example.ts' + '?fresh')).example();",
    "const url = new URL('../src/example.ts', import.meta.url); (await import(url.href + '?v=1')).example();",
    "const url = new URL('../src/example.ts', import.meta.url); url.search = '?v=1'; url.hash = '#x'; (await import(url.href)).example();",
  ]) {
    write('scripts/example.ts', '');
    write('tests/example.test.ts', consumer);
    assert.deepEqual(reviewProductionExports([issue], [], root).actual, [], consumer);
    write('scripts/example.ts', consumer);
    assert.deepEqual(reviewProductionExports([issue], [], root).actual, [issue], consumer);
    assert.deepEqual(reviewProductionExports([issue], [toolingException], root).reviewed, [toolingException], consumer);
  }
});
