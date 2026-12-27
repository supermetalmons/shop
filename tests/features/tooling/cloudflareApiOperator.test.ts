import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { accountId, adminFinalizationWorkflowName, apiWorkerName } from '../../../cloud/workers/api/resources.ts';

function operatorFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'shop-cf-operator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = 'scripts/ops/cloudflareApi.mjs';
  for (const file of [script, 'scripts/ops/migrateD1.ts', 'scripts/shared/cloudflareCli.ts', 'cloud/workers/api/resources.ts', 'cloud/workers/api/resources.json']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(resolve(file), join(root, file));
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const workspace = join(root, 'cloud/workers/api');
  return { root, script, workspace };
}

test('manual production commands pin the account, preserve the Workflow payload and keep secret input private', t => {
  const { root, script, workspace } = operatorFixture(t);
  writeFileSync(join(workspace, '.env.local'), 'CLOUDFLARE_ACCOUNT_ID=11111111111111111111111111111111\nCLOUDFLARE_DEPENDENCIES_INSTRUMENTATION=invalid\n');
  const exec = (args: string[], input = '', env = {}) => spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: 'utf8', input, timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: root, CI: 'true', DO_NOT_TRACK: '1', ...env },
  });
  const preview = (args: string[], input = '') => {
    const result = exec([...args, '--dry-run'], input);
    assert.equal(result.status, 0, result.stderr);
    if (input) assert.ok(!(result.stdout + result.stderr).includes(input));
    const data = JSON.parse(result.stdout);
    assert.ok(data.url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${accountId}/`));
    return data;
  };
  const secret = preview(['set-secret', 'FIXTURE_KEY'], 'synthetic-stdin-value');
  assert.equal(secret.pathParams.worker, apiWorkerName);
  assert.deepEqual(secret.body, { type: 'secret_text', name: 'FIXTURE_KEY', text: '<redacted>' });
  const restart = preview(['restart-finalization', 'fixture-instance']);
  assert.deepEqual(restart.pathParams, { 'workflow-name': adminFinalizationWorkflowName, 'instance-id': 'fixture-instance' });
  assert.deepEqual(restart.body, { status: 'restart' });
  const create = preview(['create-finalization', 'fixture-instance', 'fixture-drop', 'fixture-request']);
  assert.equal(create.pathParams['workflow-name'], adminFinalizationWorkflowName);
  assert.deepEqual(create.body, { instance_id: 'fixture-instance', params: { version: 1, dropId: 'fixture-drop', requestId: 'fixture-request' } });

  const mismatch = exec(['set-secret', 'FIXTURE_KEY', '--dry-run'], '', { CLOUDFLARE_ACCOUNT_ID: '22222222222222222222222222222222' });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /account differs/);
  const extra = exec(['set-secret', 'FIXTURE_KEY', 'synthetic-argv-value', '--dry-run']);
  assert.notEqual(extra.status, 0);
  assert.doesNotMatch(extra.stderr, /synthetic-argv-value/);
  assert.deepEqual(readdirSync(join(workspace, '.cloudflare')), []);
});

test('local migrations apply to the API workspace database without Cloudflare credentials', t => {
  const { root, workspace } = operatorFixture(t);
  mkdirSync(join(workspace, 'ops-migrations'));
  writeFileSync(join(workspace, 'ops-migrations/0001_local.sql'), 'CREATE TABLE local_only(id INTEGER);');
  const result = spawnSync(process.execPath, ['scripts/ops/migrateD1.ts', 'ops', '--local'], {
    cwd: root, encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: root, CI: 'true', DO_NOT_TRACK: '1', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:1' },
  });
  assert.equal(result.status, 0, result.stderr);
  const state = join(workspace, '.cloudflare/state');
  const file = readdirSync(state, { recursive: true, encoding: 'utf8' }).find(name => name.endsWith('.sqlite'));
  assert.ok(file);
  using db = new DatabaseSync(join(state, file), { readOnly: true });
  assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE name='local_only'").get());
});
