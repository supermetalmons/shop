import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { databases } from '../../../cloud/workers/api/resources.ts';

test('migration commands preserve flags and stop on the first failed or interrupted database', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shop-d1-migrations-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of ['scripts/ops/migrateD1.ts', 'scripts/shared/cloudflareCli.ts', 'cloud/workers/api/resources.ts', 'cloud/workers/api/resources.json']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(resolve(file), join(root, file));
  }
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts }));
  const mock = join(root, 'node_modules/cf/bin');
  mkdirSync(mock, { recursive: true });
  writeFileSync(join(mock, 'cf'), `
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.EVENTS, JSON.stringify(args) + '\\n');
if (args[3] === process.env.FAIL_DB) {
  if (process.env.SIGNAL) process.kill(process.pid, 'SIGTERM');
  else process.exitCode = 130;
}`);
  const events = join(root, 'events');
  const api = join(root, 'cloud/workers/api');
  function run(command: string, args: string[], environment: NodeJS.ProcessEnv = {}) {
    writeFileSync(events, '');
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, EVENTS: events, npm_config_offline: 'true', ...environment } });
    const calls = readFileSync(events, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
    return { ...result, calls };
  }
  const targets = Object.values(databases);
  const preview = run('npm', ['run', 'db:migrate:api', '--', '--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(preview.calls, targets.map(({ id, migrationsDir }) =>
    ['d1', 'migrations', 'apply', id, '--dir', join(api, migrationsDir), '--dry-run']));
  const local = run('npm', ['run', 'db:migrate:ops', '--', '--local']);
  assert.equal(local.status, 0, local.stderr);
  assert.deepEqual(local.calls, [['d1', 'migrations', 'apply', databases.ops.id, '--dir', join(api, 'ops-migrations'),
    '--local', '--persist-to', join(api, '.cloudflare/state')]]);
  const invalid = run('npm', ['run', 'db:migrate:api', '--', '--unknown']);
  assert.notEqual(invalid.status, 0);
  assert.deepEqual(invalid.calls, []);
  const failed = run('npm', ['run', 'db:migrate:api'], { FAIL_DB: databases.ops.id });
  assert.equal(failed.status, 130, failed.stderr);
  assert.deepEqual(failed.calls.map(call => call[3]), [databases.data.id, databases.ops.id]);
  const interrupted = run(process.execPath, ['scripts/ops/migrateD1.ts', 'all'], { FAIL_DB: databases.data.id, SIGNAL: '1' });
  assert.equal(interrupted.status, 143, interrupted.stderr);
  assert.equal(interrupted.calls.length, 1);

  assert.deepEqual(readdirSync(join(api, '.cloudflare')), []);
});
