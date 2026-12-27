import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { accountId, databases as configuredDatabases } from '../../../cloud/workers/api/resources.ts';
import { apiDirectory, operatorEnvironment } from '../../../scripts/shared/cloudflareCli.ts';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createD1MaintenanceRunner, loadD1Credentials } from '../../../scripts/shared/d1MaintenanceRunner.ts';
import { unstable_readConfig } from 'wrangler';

function envelope(results: Record<string, unknown>[][]): string {
  return JSON.stringify(results.map((rows) => ({ success: true, results: rows })));
}

const databases = [
  { name: 'data', label: 'D1', maxBuffer: 32 * 1024 * 1024 },
  { name: 'ops', label: 'Ops D1', maxBuffer: 32 * 1024 * 1024 },
  { name: 'commerce', label: 'Commerce D1', maxBuffer: 64 * 1024 * 1024 },
] as const;

test('a release check refuses a fresh process targeting a different database or account', () => {
  const previous = process.env;
  try {
    const resources = { accountId, databases: configuredDatabases };
    process.env = { ...previous, MONS_API_RELEASE_TARGETS: JSON.stringify(resources) };
    assert.doesNotThrow(() => createD1MaintenanceRunner('ops'));
    for (const changed of [
      { ...resources, accountId: 'b'.repeat(32) },
      { ...resources, databases: { ...configuredDatabases, ops: configuredDatabases.data } },
    ]) {
      process.env.MONS_API_RELEASE_TARGETS = JSON.stringify(changed);
      assert.throws(() => createD1MaintenanceRunner('ops'), /targets differ/);
    }
  } finally { process.env = previous; }
});

test('claim audit credentials reach cf without importing unrelated dotenv settings', t => {
  const directory = mkdtempSync(join(tmpdir(), 'd1-credentials-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, '.env'), 'CLOUDFLARE_API_TOKEN=fixture-token\nHELIUS_API_KEY=private\nVITE_API_ORIGIN=wrong\n');
  const previous = process.env;
  try {
    process.env = {};
    loadD1Credentials(directory);
    const runner = createD1MaintenanceRunner('commerce', (_file, args, options) => {
      assert.equal(options.env?.CLOUDFLARE_API_TOKEN, 'fixture-token');
      assert.equal(options.env?.HELIUS_API_KEY, undefined);
      assert.equal(options.env?.VITE_API_ORIGIN, undefined);
      assert.equal(dirname(String(options.cwd)), join(apiDirectory, '.cloudflare'));
      assert.deepEqual(readdirSync(String(options.cwd)), []);
      assert.ok(!args.includes('--env-file'));
      return envelope([[]]);
    });
    assert.deepEqual(runner.query('SELECT 1'), []);
  } finally { process.env = previous; }
});

test('D1 credentials preserve process precedence, local overrides, legacy auth and OAuth fallback', t => {
  const directory = mkdtempSync(join(tmpdir(), 'd1-credentials-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const environment: NodeJS.ProcessEnv = {};
  loadD1Credentials(directory, environment);
  assert.deepEqual(environment, {});
  writeFileSync(join(directory, '.env'), 'CLOUDFLARE_API_TOKEN=base\nCLOUDFLARE_EMAIL=base@example.test\nCF_API_KEY=legacy\n');
  writeFileSync(join(directory, '.env.local'), 'CLOUDFLARE_API_TOKEN=local\nCLOUDFLARE_EMAIL=local@example.test\n');
  loadD1Credentials(directory, environment);
  assert.deepEqual(environment, { CLOUDFLARE_API_TOKEN: 'local', CLOUDFLARE_EMAIL: 'local@example.test', CF_API_KEY: 'legacy' });
  const exported = { CLOUDFLARE_API_TOKEN: 'exported', CLOUDFLARE_EMAIL: 'exported@example.test' };
  loadD1Credentials(directory, exported);
  assert.equal(exported.CLOUDFLARE_API_TOKEN, 'exported');
  assert.equal(exported.CLOUDFLARE_EMAIL, 'exported@example.test');
});

test('cf rejects a global key before starting a query while Wrangler file imports still accept it', () => {
  const previous = process.env;
  try {
    for (const credentials of [
      { CLOUDFLARE_API_KEY: 'private-global-key', CLOUDFLARE_EMAIL: 'operator@example.test' },
      { CF_API_KEY: 'private-global-key', CF_EMAIL: 'operator@example.test' },
    ]) {
      process.env = { ...credentials };
      let imports = 0;
      const runner = createD1MaintenanceRunner('commerce', (_file, args, options) => {
        assert.ok(args.includes('--file'));
        assert.deepEqual(options.env, operatorEnvironment(process.env, 'wrangler'));
        imports++;
        return envelope([[]]);
      });
      assert.throws(() => runner.query('SELECT 1'), (error: Error) => {
        assert.match(error.message, /set a scoped CLOUDFLARE_API_TOKEN.*npm run cf:api -- login/);
        assert.doesNotMatch(error.message, /private-global-key|operator@example/);
        return true;
      });
      assert.deepEqual(runner.executeFile('/tmp/fixture.sql'), [[]]);
      assert.equal(imports, 1);
    }
  } finally { process.env = previous; }
});

test('cf accepts either explicit token spelling and permits OAuth when legacy keys are absent', () => {
  const key = { CLOUDFLARE_API_KEY: 'fixture-key' };
  assert.equal(operatorEnvironment({ ...key, CLOUDFLARE_API_TOKEN: 'primary', CF_API_TOKEN: 'alias' }).CLOUDFLARE_API_TOKEN, 'primary');
  assert.equal(operatorEnvironment({ ...key, CF_API_TOKEN: 'alias' }).CLOUDFLARE_API_TOKEN, 'alias');
  const mixed = { ...key, CF_API_KEY: 'legacy-alias', CLOUDFLARE_EMAIL: 'operator@example.test', CF_API_TOKEN: 'scoped' };
  for (const cli of ['cf', 'wrangler'] as const) {
    const env = operatorEnvironment(mixed, cli);
    assert.equal(env.CLOUDFLARE_API_TOKEN, 'scoped');
    assert.equal(env.CLOUDFLARE_API_KEY, undefined);
    assert.equal(env.CF_API_KEY, undefined);
  }
  assert.equal(operatorEnvironment({}).CLOUDFLARE_API_TOKEN, undefined);
});

for (const database of databases) {
  test(`${database.label} targets the configured database and sends SQL through stdin`, () => {
    let calls = 0;
    let workingDirectory = '';
    const sql = "SELECT 'literal; value' AS value";
    const runner = createD1MaintenanceRunner(database.name, (file, args, options) => {
      calls += 1;
      assert.equal(file, process.execPath);
      assert.deepEqual(args, [
        '--no-warnings', '--require', resolve('scripts/shared/operatorParent.cjs'), resolve('scripts/shared/d1Query.mjs'),
        configuredDatabases[database.name].id,
      ]);
      workingDirectory = String(options.cwd);
      assert.equal(dirname(workingDirectory), join(apiDirectory, '.cloudflare'));
      assert.deepEqual(options, {
        cwd: workingDirectory, encoding: 'utf8', env: operatorEnvironment(),
        maxBuffer: database.maxBuffer, input: sql, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: 10 * 60_000,
      });
      return `\n${envelope([[{ value: 'literal; value' }]])}\n`;
    });
    assert.deepEqual(runner.query(sql), [{ value: 'literal; value' }]);
    assert.equal(calls, 1);
    assert.equal(existsSync(workingDirectory), false);
  });

  test(`${database.label} preserves malformed output errors`, () => {
    const commerce = database.name === 'commerce';
    const cases = [
      ['{', 'returned invalid JSON.'],
      ['{}', `returned an invalid ${commerce ? 'result' : 'query'} envelope.`],
      ['[]', `returned an invalid ${commerce ? 'result' : 'query'} envelope.`],
      ['[null]', `returned an invalid ${commerce ? '' : 'query '}result.`],
      ['[[]]', `returned an invalid ${commerce ? '' : 'query '}result.`],
      ['[{"success":false,"results":[]}]', 'query failed.'],
      ['[{"success":true,"results":{}}]', 'query failed.'],
    ];
    for (const [output, message] of cases) {
      const runner = createD1MaintenanceRunner(database.name, () => output);
      assert.throws(() => runner.query('SELECT 1'), { message: `${database.label} ${message}` });
    }
    const multiple = createD1MaintenanceRunner(database.name, () => envelope([[], []]));
    assert.throws(() => multiple.query('SELECT 1; SELECT 2'), {
      message: `Expected exactly one ${database.label} statement result.`,
    });
  });

  test(`${database.label} preserves command failure output and fallback`, () => {
    const detailed = createD1MaintenanceRunner(database.name, () => {
      throw { stdout: '\u001b[31mfirst detail\u001b[0m\n', stderr: '\nsecond detail\n' };
    });
    assert.throws(() => detailed.query('SELECT 1'), { message: 'first detail\nsecond detail' });
    const fallback = createD1MaintenanceRunner(database.name, () => { throw new Error('spawn failed'); });
    assert.throws(() => fallback.query('SELECT 1'), { message: `${database.label} command failed.` });
  });

  test(`${database.label} rejects a preamble on structured cf stdout`, () => {
    const runner = createD1MaintenanceRunner(database.name, () => `Wrangler output\n${envelope([[]])}`);
    assert.throws(() => runner.query('SELECT 1'), { message: `${database.label} returned invalid JSON.` });
  });
}

test('named query batches use one command and preserve empty result positions', () => {
  let calls = 0;
  const runner = createD1MaintenanceRunner('ops', (_file, args, options) => {
    calls += 1;
    assert.equal(options.input, 'SELECT 1 AS value;\nSELECT 2 WHERE 0;\nSELECT 3 AS value');
    assert.equal(args.includes('--file'), false);
    return envelope([[{ value: 1 }], [], [{ value: 3 }]]);
  });
  assert.deepEqual(runner.queryBatch({ first: 'SELECT 1 AS value;', empty: 'SELECT 2 WHERE 0', last: 'SELECT 3 AS value' }), {
    first: [{ value: 1 }], empty: [], last: [{ value: 3 }],
  });
  assert.equal(calls, 1);
});

test('named query batches reject missing, extra, or failed statement results', () => {
  for (const count of [1, 3]) {
    const runner = createD1MaintenanceRunner('data', () => envelope(Array.from({ length: count }, () => [])));
    assert.throws(() => runner.queryBatch({ first: 'SELECT 1', second: 'SELECT 2' }), {
      message: 'Expected exactly 2 D1 statement results.',
    });
  }
  const failed = createD1MaintenanceRunner('data', () => JSON.stringify([
    { success: true, results: [] }, { success: false, results: [] },
  ]));
  assert.throws(() => failed.queryBatch({ first: 'SELECT 1', second: 'SELECT 2' }), { message: 'D1 query failed.' });
});

test('empty query batches fail before running cf', () => {
  const runner = createD1MaintenanceRunner('ops', () => assert.fail('must not execute'));
  const cases: Array<Record<string, string>> = [{}, { blank: ' ' }];
  for (const queries of cases) {
    assert.throws(() => runner.queryBatch(queries), {
      message: 'Ops D1 query batch must contain non-empty statements.',
    });
  }
});

test('Commerce named batches preserve empty positions and reject malformed statement envelopes', () => {
  const queries = { first: 'SELECT 1', empty: 'SELECT 2 WHERE 0', last: 'SELECT 3' };
  const valid = createD1MaintenanceRunner('commerce', () => envelope([[{ value: 1 }], [], [{ value: 3 }]]));
  assert.deepEqual(valid.queryBatch(queries), { first: [{ value: 1 }], empty: [], last: [{ value: 3 }] });
  for (const output of [
    envelope([[], []]), envelope([[], [], [], []]),
    JSON.stringify([{ success: true, results: [] }, { success: false, results: [] }, { success: true, results: [] }]),
    JSON.stringify([{ success: true, results: [] }, { success: true, results: null }, { success: true, results: [] }]),
  ]) {
    const runner = createD1MaintenanceRunner('commerce', () => output);
    assert.throws(() => runner.queryBatch(queries), /(?:Expected exactly 3 Commerce D1 statement results|Commerce D1 query failed)/);
  }
});

test('Commerce file execution ignores parent Wrangler config and preserves import summaries', t => {
  const parent = mkdtempSync(join(tmpdir(), 'shop-parent-wrangler-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const script = join(parent, 'checkout', 'script.js');
  mkdirSync(dirname(script));
  const otherAccount = '1'.repeat(32);
  writeFileSync(join(parent, 'wrangler.jsonc'), JSON.stringify({ account_id: otherAccount }));
  assert.equal(unstable_readConfig({ script }).account_id, otherAccount);
  const summary = [{ 'Total queries executed': 2, 'Rows read': 0, 'Rows written': 2 }];
  const runner = createD1MaintenanceRunner('commerce', (_file, args, options) => {
    assert.equal(options.env?.CLOUDFLARE_ACCOUNT_ID, accountId);
    const config = args[args.indexOf('--config') + 1];
    assert.equal(config, resolve('scripts/ops/cli.wrangler.jsonc'));
    assert.equal(unstable_readConfig({ script, config }).account_id ?? options.env?.CLOUDFLARE_ACCOUNT_ID, accountId);
    assert.deepEqual(args.slice(4, 8), ['d1', 'execute', configuredDatabases.commerce.id, '--remote']);
    assert.deepEqual(args.slice(0, 3), ['--no-warnings', '--require', resolve('scripts/shared/operatorParent.cjs')]);
    assert.equal(args[args.indexOf('--file') + 1], '/tmp/maintenance.sql');
    assert.equal(args.includes('--sql'), false);
    return 'Import complete\n' + envelope([summary]);
  });
  assert.deepEqual(runner.executeFile('/tmp/maintenance.sql'), [summary]);
});

test('raw query execution preserves multi-statement writes verbatim', () => {
  const sql = 'UPDATE pack_status SET unsealed_online = 1;\nUPDATE pack_status_metadata SET cache_generation = 2;';
  const runner = createD1MaintenanceRunner('data', (_file, _args, options) => {
    assert.equal(options.input, sql);
    return envelope([[], []]);
  });
  assert.deepEqual(runner.executeCommand(sql), [[], []]);
});

test('large named batches retain one cf query and result mapping without SQL in process arguments', () => {
  const sql = `SELECT '${'界'.repeat(12000)}' AS value`;
  let calls = 0;
  const runner = createD1MaintenanceRunner('commerce', (file, args, options) => {
    calls++;
    assert.equal(file, process.execPath);
    assert.equal(args.at(-2), resolve('scripts/shared/d1Query.mjs'));
    assert.equal(args.at(-1), configuredDatabases.commerce.id);
    assert.equal(args.includes('--file'), false);
    assert.ok(!args.some(value => value.includes('界')));
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe', 'pipe']);
    assert.equal(options.input, `${sql};\nSELECT 2 WHERE 0`);
    return envelope([[{ value: 1 }], []]);
  });
  assert.deepEqual(runner.queryBatch({ large: sql, empty: 'SELECT 2 WHERE 0' }), { large: [{ value: 1 }], empty: [] });
  assert.equal(calls, 1);
});

test('captured D1 commands stop when their caller dies and clean up on either side of the pipe', async t => {
  const root = mkdtempSync(join(tmpdir(), 'd1-operator-exit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['cloud/workers/api/resources.ts', 'cloud/workers/api/resources.json', 'scripts/shared/cloudflareCli.ts',
    'scripts/shared/d1MaintenanceRunner.ts', 'scripts/shared/asyncD1MaintenanceQuery.ts',
    'scripts/shared/operatorParent.cjs', 'scripts/shared/d1Query.mjs']) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(resolve(path), join(root, path));
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const mock = join(root, 'node_modules/cf');
  mkdirSync(mock, { recursive: true });
  writeFileSync(join(mock, 'package.json'), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(mock, 'index.js'), `
import { CliExit } from ${JSON.stringify(import.meta.resolve('cf'))};
import { writeFileSync } from 'node:fs';
export { CliExit };
export async function runMain(args) {
  if (process.env.EXIT_CODE) throw new CliExit(Number(process.env.EXIT_CODE));
  if (process.env.HASH) {
    const { createHash } = await import('node:crypto');
    if (!args[3].startsWith('--sql=')) throw new Error('Expected SQL argument');
    process.stdout.write(createHash('sha256').update(args[3].slice('--sql='.length)).digest('hex'));
    return;
  }
  writeFileSync(new URL('../../last-working-directory', import.meta.url), process.cwd());
  if (process.env.READY) {
    process.on('exit', () => writeFileSync(process.env.STOPPED, 'yes'));
    writeFileSync(process.env.READY, String(process.pid));
    await new Promise(done => setTimeout(done, 10_000));
    writeFileSync(process.env.COMPLETED, 'yes');
    return;
  }
  if (process.env.SUCCESS) {
    process.stdout.write(JSON.stringify([{success:true, results:[{count:1}]}]));
    return;
  }
  if (process.env.OVERFLOW) {
    process[process.env.OVERFLOW].write(Buffer.alloc(33 * 1024 * 1024, 32));
    process.stdout.write('[{"success":true,"results":[]}]');
    return;
  }
  process.kill(process.pid, 'SIGKILL');
}`);
  const options = { cwd: root, env: { PATH: process.env.PATH, HOME: root }, encoding: 'utf8' as const };
  const query = ['scripts/shared/d1Query.mjs', configuredDatabases.ops.id];
  const largeInput = `-- operator query\nSELECT '${'界\n"; literal'.repeat(100000)}'`;
  assert.equal(execFileSync(process.execPath, query, { ...options, input: largeInput, env: { ...options.env, HASH: '1' } }),
    createHash('sha256').update(largeInput).digest('hex'));
  for (const code of [1, 130]) {
    const result = spawnSync(process.execPath, query, { ...options, env: { ...options.env, EXIT_CODE: String(code) } });
    assert.equal(result.status, code, result.stderr);
  }
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
import assert from 'node:assert/strict';
import { createAsyncD1MaintenanceQuery } from './scripts/shared/asyncD1MaintenanceQuery.ts';
await assert.rejects(createAsyncD1MaintenanceQuery('ops')('SELECT 1'), /failed or timed out/);
`], options);
  assert.equal(result.status, 0, result.stderr);
  const directory = readFileSync(join(root, 'last-working-directory'), 'utf8');
  assert.match(directory, /[/\\]\.cloudflare[/\\]cli-[^/\\]+$/);
  assert.equal(existsSync(directory), false);
  for (const stream of ['stdout', 'stderr']) {
    const bounded = spawnSync(process.execPath, ['--input-type=module', '-e', `
import assert from 'node:assert/strict';
import { createAsyncD1MaintenanceQuery } from './scripts/shared/asyncD1MaintenanceQuery.ts';
await assert.rejects(createAsyncD1MaintenanceQuery('ops')('SELECT 1'), /failed or timed out/);
`], { ...options, env: { ...options.env, OVERFLOW: stream } });
    assert.equal(bounded.status, 0, bounded.stderr);
    assert.equal(existsSync(readFileSync(join(root, 'last-working-directory'), 'utf8')), false);
  }

  const imports = {
    sync: "import { createD1MaintenanceRunner as make } from './scripts/shared/d1MaintenanceRunner.ts'; const query = make('ops').query;",
    async: "import { createAsyncD1MaintenanceQuery as make } from './scripts/shared/asyncD1MaintenanceQuery.ts'; const query = make('ops');",
  };
  for (const [mode, load] of Object.entries(imports)) {
    const args = ['--input-type=module', '-e', load + "console.log(JSON.stringify(await query('SELECT 1')))"];
    const normal = spawnSync(process.execPath, args, { ...options, env: { ...options.env, SUCCESS: '1' } });
    assert.equal(normal.status, 0, normal.stderr);
    assert.deepEqual(JSON.parse(normal.stdout), [{ count: 1 }]);
    assert.equal(existsSync(readFileSync(join(root, 'last-working-directory'), 'utf8')), false);

    for (const [group, signal] of [[false, 'SIGTERM'], [false, 'SIGKILL'], [true, 'SIGINT']] as const) {
      const prefix = join(root, `${mode}-${signal}`);
      const env = { ...options.env, READY: prefix + '-ready', STOPPED: prefix + '-stopped', COMPLETED: prefix + '-completed' };
      const caller = spawn(process.execPath, args, { cwd: root, env, detached: true, stdio: 'ignore' });
      const closed = once(caller, 'close');
      try {
        const deadline = Date.now() + 10_000;
        while (!existsSync(env.READY) && caller.exitCode === null && Date.now() < deadline) await delay(10);
        assert.ok(existsSync(env.READY), 'D1 command did not start');
        const cwd = readFileSync(join(root, 'last-working-directory'), 'utf8');
        process.kill(group ? -caller.pid! : caller.pid!, signal);
        await closed;
        while (!existsSync(env.STOPPED) && Date.now() < deadline) await delay(10);
        assert.ok(existsSync(env.STOPPED), 'D1 command survived cancellation');
        assert.equal(existsSync(env.COMPLETED), false);
        assert.equal(existsSync(cwd), false);
      } finally {
        if (!existsSync(env.STOPPED)) {
          try { process.kill(-caller.pid!, 'SIGKILL'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        }
      }
    }
  }
});
