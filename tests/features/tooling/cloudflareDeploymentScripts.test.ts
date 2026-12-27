import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readApiWorkerConfig } from '../../../scripts/shared/workerConfig.ts';
import { createViteConfig, resolveViteClientSettings } from '../../../vite.config.ts';

const packageJson = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
};
const apiWorker = await readApiWorkerConfig();
const saleDeployment = 'releases/dmx-sale-mainnet-v2/deployment.json';
const unrelatedCatalog = 'releases/111k-catalog-v999/source.json';

function commandStages(name: string): string[] {
  return packageJson.scripts[name].split(/\s*&&\s*/);
}

function requiredChecks(name: string, required: string[]): void {
  const checks = commandStages(name).map((stage) =>
    stage === 'npm test' ? 'test' : stage.match(/^npm run ([\w:-]+)(?:\s|$)/)?.[1],
  );
  for (const check of required) assert.ok(checks.includes(check), `${name} must run ${check}`);
}

function releaseFixture(t: TestContext, overrides: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mons-worker-release-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  function write(file: string, source: string) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source, { mode: 0o755 });
  }
  for (const file of ['scripts/release-worker.mjs', 'scripts/shared/cloudflareCli.ts', 'scripts/shared/apiReleaseDatabase.mjs',
    'scripts/shared/workerReleaseSource.mjs', 'scripts/shared/checkoutGit.ts', 'scripts/shared/d1MigrationReplay.ts',
    'cloud/workers/api/resources.ts', 'cloud/workers/api/resources.json']) {
    write(file, readFileSync(new URL('../../../' + file, import.meta.url), 'utf8'));
  }
  write('scripts/shared/currentCommerceSchema.ts', "export { commerceReleaseAction } from '../../fixture.mjs';");
  const sql = 'SELECT 1;';
  for (const [role, dir] of [['data', 'migrations'], ['ops', 'ops-migrations'], ['commerce', 'commerce-migrations']]) {
    write(`cloud/workers/api/${dir}/0001_fixture.sql`, sql);
    write(`scripts/generated/${role}SchemaManifest.json`, JSON.stringify({ migrations: [
      { name: '0001_fixture.sql', checksum: createHash('sha256').update(sql).digest('hex') },
    ] }));
  }
  const scripts = { ...packageJson.scripts };
  for (const name of ['check:frontend:source', 'test:shop:history', 'check:api:build', 'check:frontend:code', 'test:unit', 'build',
    'check:pack-status-d1', 'check:ops-d1', 'check:commerce-ready', 'check:commerce-d1']) {
    scripts[name] = `node fixture.mjs ${name}`;
  }
  write('package.json', JSON.stringify({ private: true, type: 'module', scripts: { ...scripts, ...overrides } }));
  const bindings = Object.fromEntries(apiWorker.d1_databases.map(db =>
    [db.binding, { type: 'd1', name: db.database_name, id: db.database_id }]));
  write('fixture.mjs', `
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const root = process.env.FIXTURE_ROOT;
const paired = process.env.FIXTURE_TARGET === 'both';
const cache = join(root, 'cloud/workers/api/.cache');
const snapshot = paired && existsSync(cache) && readdirSync(cache).find(name => name.startsWith('worker-release-'));
const source = snapshot ? join(cache, snapshot) : root;
const frontendArtifact = [process.cwd(), ...process.argv, process.env.SHOP_HISTORY_MANIFEST]
  .some(value => value?.includes('/cloud/workers/frontend/.cloudflare/'));
const target = paired ? (frontendArtifact ? 'frontend' : 'api') : process.env.FIXTURE_TARGET;
const workspace = join(root, 'cloud/workers', target);
const originalApi = join(root, 'cloud/workers/api');
const shared = join(workspace, '.cloudflare/output/v1');
const file = target === 'frontend' ? 'assets/index.html' : 'bundle/index.js';
const frozenPath = join(root, 'frozen-path-' + target);
const audit = join(root, 'commerce-audit');
const inventory = () => JSON.parse(readFileSync(join(originalApi, 'resources.json'), 'utf8'));
function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function event(name) {
  if (paired && ['worker build', 'cf dry-run', 'cf publish'].includes(name)) name += ' ' + target;
  appendFileSync(join(root, 'events'), name + '\\n');
  if (name === 'cf dry-run api' && process.env.TRANSIENT_PUBLIC) write(join(root, 'public/transient.txt'), 'unvalidated');
  if (name === process.env.EDIT_SOURCE_AT) write(join(process.env.EDIT_COPY ? source : root, process.env.EDIT_SOURCE), 'changed');
  if (name === 'check:commerce-d1 --for-deployment') write(audit, 'pending');
  if (name === process.env.FAIL_EVENT) {
    if (name === 'commerce preflight') throw new Error('Invalid Commerce history');
    process.exit(23);
  }
  if (name === process.env.APPEND_MIGRATION_AT) {
    write(join(originalApi, 'ops-migrations/0002_concurrent.sql'), 'SELECT 2;');
    const path = join(root, 'scripts/generated/opsSchemaManifest.json');
    const schema = JSON.parse(readFileSync(path, 'utf8'));
    schema.migrations.push({ name: '0002_concurrent.sql', checksum: '${createHash('sha256').update('SELECT 2;').digest('hex')}' });
    write(path, JSON.stringify(schema));
  }
  if (name === process.env.SWITCH_TARGET_AT) {
    const resources = inventory();
    resources.databases.ops.id = '11111111-1111-4111-8111-111111111111';
    write(join(originalApi, 'resources.json'), JSON.stringify(resources));
  }
  if (name === 'db:migrate:commerce') write(audit, 'pending');
  if (name === 'check:commerce-d1 --for-deployment') write(audit, 'verified');
}
export function commerceReleaseAction(full) {
  event('commerce preflight');
  if (process.env.PENDING_COMMERCE) return 'migrate';
  return full || (existsSync(audit) && readFileSync(audit, 'utf8') === 'pending') ? 'audit' : 'ready';
}
export function workerBuild() {
  assert.deepEqual(process.argv.slice(2), ['build', '--config', join(source, 'cloud/workers', target, 'vite.config.ts')]);
  assert.equal(dirname(process.cwd()), join(workspace, '.cloudflare'));
  assert.equal(existsSync('cloudflare.config.ts'), true);
  assert.equal(process.env.FIXTURE_SCAN_TOKEN, undefined);
  const output = join(process.cwd(), '.cloudflare/output/v1');
  const env = ${JSON.stringify(bindings)};
  if (process.env.WRONG_BUILT_DB) env.OPS_DB.id = '11111111-1111-4111-8111-111111111111';
  write(join(output, 'config.json'), JSON.stringify({ producer: {name:'fixture',version:'1.0.0'},
    settings: {accountId:'${apiWorker.account_id}'}, buildContext: {isPreview:false,mode:'production'} }));
  const worker = join(output, 'workers/default');
  write(join(worker, 'worker.config.json'), JSON.stringify({ name: target === 'api' ? '${apiWorker.name}' : 'fixture-frontend',
    env: target === 'api' ? env : {}, compatibilityDate:'2026-08-08', manifest:{type:'partial',mainModule:'index.js',modules:{}} }));
  write(join(worker, 'bundle/index.js'), 'export default {};');
  if (target === 'frontend') {
    assert.ok(!existsSync(join(source, 'dist/.vite/manifest.json')));
    cpSync(join(source, 'dist'), join(worker, 'assets'), { recursive: true });
    if (process.env.EXTRA_MANIFEST) write(join(worker, 'assets/.vite/manifest.json'), 'concurrent chunk map');
    write(join(source, 'dist/index.html'), 'concurrent storefront build');
  }
  event('worker build');
}
export function scan(args) {
  const frontend = target === 'frontend';
  if (frontend) {
    assert.equal(process.cwd(), root);
    assert.equal(process.argv[1], join(source, 'scripts/validate-browser-bundle.ts'));
    assert.equal(process.env.FIXTURE_SCAN_TOKEN, 'scanner-only');
    if (!args.includes('--require-tarot-manifest')) {
      assert.equal(readFileSync(join(root, 'tested-assets'), 'utf8'), join(root, 'dist'));
      return event('scan local');
    }
  }
  const folder = frontend ? args[args.indexOf('--assets-dir') + 1] : args[0];
  if (frontend) assert.equal(folder, readFileSync(join(root, 'tested-assets'), 'utf8'));
  const worker = dirname(folder);
  assert.ok(worker.startsWith(join(workspace, '.cloudflare') + '/'));
  assert.notEqual(worker, join(shared, 'workers/default'));
  assert.equal(readFileSync(join(worker, file), 'utf8'), frontend ? 'storefront' : 'export default {};');
  write(frozenPath, worker);
  write(join(shared, 'workers/default', file), 'concurrent build');
  event('scan ' + target);
}
export function cf(args) {
  if (args[0] === 'd1') {
    const folder = args[5];
    const role = basename(folder);
    const {accountId, databases} = inventory();
    assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, accountId);
    assert.equal(dirname(folder), process.cwd());
    assert.ok(process.cwd().startsWith(join(source, 'cloud/workers/api/.cloudflare', 'cli-')));
    assert.deepEqual(args, ['d1','migrations','apply',databases[role].id,'--dir',folder]);
    assert.equal(readFileSync(join(folder, '0001_fixture.sql'), 'utf8'), 'SELECT 1;');
    return event('db:migrate:' + role);
  }
  assert.equal(process.env.FIXTURE_SCAN_TOKEN, undefined);
  const worker = join(process.cwd(), '.cloudflare/output/v1/workers/default');
  assert.equal(worker, readFileSync(frozenPath, 'utf8'));
  assert.equal(readFileSync(join(worker, file), 'utf8'), target === 'frontend' ? 'storefront' : 'export default {};');
  assert.equal(existsSync(join(process.cwd(), '.env.production.local')), false);
  if (args[0] === 'workers') {
    assert.deepEqual(args.slice(0, -1), ['workers','check','--prebuilt','--outfile']);
    assert.equal(basename(args.at(-1)), 'mons-shop-api-startup.cpuprofile');
    return event('profile');
  }
  const dry = args.includes('--dry-run');
  assert.deepEqual(args.toSorted(), ['deploy','--prebuilt', ...(target === 'api' ? ['--no-provision'] : []),
    ...(dry ? ['--dry-run'] : [])].toSorted());
  event(dry ? 'cf dry-run' : 'cf publish');
  if (dry && process.env.EDIT_DATABASE_INPUT) {
    const path = join(originalApi, process.env.EDIT_DATABASE_INPUT);
    write(path, path.endsWith('.sql') ? 'SELECT 2;' : '{}');
  }
}
if (basename(process.argv[1]) === 'fixture.mjs') {
  assert.equal(process.cwd(), source);
  if (paired) {
    assert.notEqual(source, root);
    assert.equal(existsSync(join(source, 'cloud/workers/frontend/.env.bundle-scan')), false);
    assert.equal(existsSync(join(source, '.operations')), false);
    assert.equal(readFileSync(join(source, 'shared/source.ts'), 'utf8'), 'uncommitted');
    if (process.argv[2] === 'test:unit') {
      assert.equal(readFileSync(join(source, '${saleDeployment}'), 'utf8'), 'deployment fixture');
      assert.equal(existsSync(join(root, '${unrelatedCatalog}')), true);
      assert.equal(existsSync(join(source, '${unrelatedCatalog}')), false);
    }
  }
  if (['check:pack-status-d1','check:ops-d1','check:commerce-ready','check:commerce-d1'].includes(process.argv[2])) {
    const {accountId, databases} = inventory();
    assert.deepEqual(JSON.parse(process.env.MONS_API_RELEASE_TARGETS), {accountId, databases});
  }
  if (process.argv[2] === 'build') {
    assert.deepEqual(process.argv.slice(3), ['--manifest']);
    cpSync(join(source, 'public'), join(source, 'dist'), { recursive: true });
    write(join(source, 'dist/index.html'), 'storefront');
    write(join(source, 'dist/.vite/manifest.json'), 'chunk map');
    event('build');
  } else if (process.argv[2] === 'test:shop:history') {
    const { SHOP_HISTORY_ASSETS: assets, SHOP_HISTORY_MANIFEST: manifest } = process.env;
    assert.equal(process.env.FIXTURE_SCAN_TOKEN, undefined);
    assert.equal(dirname(dirname(manifest)), join(workspace, '.cloudflare'));
    assert.equal(readFileSync(manifest, 'utf8'), 'chunk map');
    assert.equal(readFileSync(join(assets, 'index.html'), 'utf8'), 'storefront');
    assert.ok(!existsSync(join(assets, '.vite/manifest.json')));
    if (process.env.TRANSIENT_PUBLIC) {
      unlinkSync(join(root, 'public/transient.txt'));
      assert.ok(!existsSync(join(assets, 'transient.txt')));
      assert.equal(readFileSync(join(assets, 'frozen.ignored'), 'utf8'), 'original');
      assert.ok(!existsSync(join(assets, '.DS_Store')));
    }
    write(join(root, 'tested-assets'), assets);
    event('test:shop:history');
  } else event(process.argv.slice(2).join(' '));
}
`);
  for (const target of ['frontend', 'api']) {
    write(`cloud/workers/${target}/.env.production.local`, 'CLOUDFLARE_DEPENDENCIES_INSTRUMENTATION=invalid');
    write(`cloud/workers/${target}/package.json`, '{"private":true,"type":"module"}');
    write(`cloud/workers/${target}/cloudflare.config.ts`, 'export default {};');
    write(`cloud/workers/${target}/vite.config.ts`, 'export default {};');
  }
  write('cloud/workers/frontend/.env.bundle-scan', 'FIXTURE_SCAN_TOKEN=scanner-only');
  for (const file of ['validate-api-bundle.ts', 'validate-browser-bundle.ts']) {
    write('scripts/' + file, "import {scan} from '../fixture.mjs'; scan(process.argv.slice(2));");
  }
  write('node_modules/cf/package.json', '{"type":"module"}');
  write('node_modules/cf/bin/cf', "#!/usr/bin/env node\nimport {cf} from '../../../fixture.mjs'; cf(process.argv.slice(2));");
  write('node_modules/vite/package.json', '{"type":"module"}');
  write('node_modules/vite/bin/vite.js', "import {workerBuild} from '../../../fixture.mjs'; workerBuild();");
  write('.gitignore', 'node_modules/\ndist/\n.cache/\n.cloudflare/\n.npm/\n.env*\n.operations/\nevents\nfrozen-path-*\ntested-assets\ncommerce-audit\n*.ignored\n.DS_Store\n');
  write('.operations/example.txt', 'outside the release');
  write('public/.DS_Store', 'metadata');
  write('public/frozen.ignored', 'original');
  write('scripts/ops/checkPackStatusD1.ts', 'export {};');
  write('shared/source.ts', 'initial');
  write(saleDeployment, 'deployment fixture');
  write(unrelatedCatalog, 'historical evidence');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', 'shared/source.ts', saleDeployment, unrelatedCatalog], { cwd: root });
  write('shared/source.ts', 'uncommitted');
  return (name: string, args: string[] = [], environment: NodeJS.ProcessEnv = {}) => {
    write('events', '');
    if (environment.INTERRUPTED_IMPORT) write(`.cache/${environment.INTERRUPTED_IMPORT}/recovery.json`, '[]');
    const target = name.includes('both') ? 'both' : name.includes('api') ? 'api' : 'frontend';
    const result = spawnSync('npm', ['run', name, ...(args.length ? ['--', ...args] : [])], {
      cwd: root, encoding: 'utf8', timeout: 60_000, env: {
        PATH: process.env.PATH, HOME: root, CI: 'true', DO_NOT_TRACK: '1', FIXTURE_ROOT: root, FIXTURE_TARGET: target,
        npm_config_offline: 'true', npm_config_loglevel: 'error', npm_config_userconfig: join(root, '.npmrc'), ...environment,
      },
    });
    if (result.error) throw result.error;
    const cache = join(root, 'cloud/workers/api/.cache');
    if (existsSync(cache)) assert.deepEqual(readdirSync(cache).filter(file => file.startsWith('worker-release-')), [], result.stderr);
    for (const worker of ['api', 'frontend']) {
      const generated = join(root, 'cloud/workers', worker, '.cloudflare');
      if (existsSync(generated)) assert.deepEqual(readdirSync(generated).filter(name => name !== 'output'), [], result.stderr);
    }
    return { status: result.status, stderr: result.stderr, events: readFileSync(join(root, 'events'), 'utf8').trim().split('\n').filter(Boolean) };
  };
}

test('frontend checks build once and releases test, scan and publish the same private output', t => {
  const run = releaseFixture(t, { postbuild: 'node fixture.mjs postbuild' });
  for (const [name, final] of [['check:frontend', ['test:shop:history', 'scan local']],
    ['dry-run:frontend', ['worker build', 'test:shop:history', 'scan frontend', 'cf dry-run']],
    ['deploy', ['worker build', 'test:shop:history', 'scan frontend', 'cf publish']]] as const) {
    const result = run(name, [], name === 'dry-run:frontend' ? { CLOUDFLARE_API_KEY: 'unused-by-dry-run' } : {});
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.events, ['check:frontend:source', 'build', 'postbuild', ...final]);
  }
});

test('paired releases validate once and stage both private artifacts before database changes and API-first publication', t => {
  const run = releaseFixture(t);
  const local = [
    'check:frontend:code', 'check:api:build', 'test:unit',
    'worker build api', 'scan api', 'profile', 'cf dry-run api',
    'build', 'worker build frontend', 'test:shop:history', 'scan frontend', 'cf dry-run frontend',
  ];
  const dry = run('dry-run:both', [], { CLOUDFLARE_API_KEY: 'unused-by-dry-run' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.events, local);
  for (const name of ['deploy:both', 'deploy:both:full']) {
    const result = run(name);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.events, [...local, 'db:migrate:data', 'db:migrate:ops', 'check:pack-status-d1',
      'check:ops-d1', 'commerce preflight', ...(name.endsWith(':full') ? ['check:commerce-d1 --for-deployment'] : []),
      'check:commerce-ready', 'cf publish api', 'cf publish frontend']);
  }
});

test('paired releases stop at a failed gate and never publish the frontend after an API failure', t => {
  const run = releaseFixture(t);
  for (const failed of ['test:unit', 'scan frontend', 'cf dry-run frontend', 'check:commerce-ready', 'cf publish api']) {
    const result = run('deploy:both', [], { FAIL_EVENT: failed });
    assert.equal(result.status, 23, result.stderr);
    assert.equal(result.events.at(-1), failed);
    if (!['check:commerce-ready', 'cf publish api'].includes(failed)) {
      assert.ok(!result.events.some(event => event.startsWith('db:migrate:')));
    }
  }
});

test('paired releases reject changes to working-tree inputs before any migrations or publication', t => {
  for (const [stage, file] of [['check:api:build', 'shared/source.ts'], ['worker build api', 'src/new.ts'],
    ['scan frontend', 'public/asset.ignored']]) {
    const result = releaseFixture(t)('deploy:both', [], { EDIT_SOURCE_AT: stage, EDIT_SOURCE: file });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Source changed during paired Worker validation/);
    assert.ok(!result.events.some(event => event.startsWith('db:migrate:') || event.startsWith('cf publish')));
  }
});

test('paired builds use frozen public assets and ignore Finder metadata changes', t => {
  const result = releaseFixture(t)('dry-run:both', [], {
    TRANSIENT_PUBLIC: '1', EDIT_SOURCE_AT: 'scan frontend', EDIT_SOURCE: 'public/.DS_Store',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.events.at(-1), 'cf dry-run frontend');
});

test('paired builds exclude unrelated release history and reject changes to the selected inputs or build copy', t => {
  const run = releaseFixture(t);
  const edit = { EDIT_SOURCE_AT: 'scan frontend', EDIT_SOURCE: unrelatedCatalog };
  const history = run('dry-run:both', [], edit);
  assert.equal(history.status, 0, history.stderr);
  for (const change of [{ EDIT_COPY: 'yes' }, { EDIT_SOURCE: saleDeployment }]) {
    const result = run('deploy:both', [], { ...edit, ...change });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Source changed during paired Worker validation/);
    assert.ok(!result.events.some(event => event.startsWith('db:migrate:') || event.startsWith('cf publish')));
  }
});

test('paired validation still blocks interrupted 111k imports in the checkout', t => {
  for (const operation of ['111k-assets', '111k-collection-blocks']) {
    const result = releaseFixture(t)('dry-run:both', [], { INTERRUPTED_IMPORT: operation });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Resume the interrupted/);
    assert.deepEqual(result.events, []);
  }
});

test('paired releases recheck database targets and the source snapshot through readiness', t => {
  const changed = releaseFixture(t)('deploy:both', [], { SWITCH_TARGET_AT: 'db:migrate:data' });
  assert.match(changed.stderr, /bindings differ/);
  assert.equal(changed.events.at(-1), 'db:migrate:data');
  for (const [stage, file, copy] of [
    ['db:migrate:data', 'scripts/ops/checkPackStatusD1.ts'],
    ['db:migrate:ops', 'scripts/ops/checkPackStatusD1.ts', 'yes'],
    ['check:ops-d1', 'package.json'],
    ['commerce preflight', 'shared/source.ts'],
    ['check:commerce-ready', 'shared/source.ts'],
  ]) {
    const result = releaseFixture(t)('deploy:both', [], {
      PENDING_COMMERCE: '1', EDIT_SOURCE_AT: stage, EDIT_SOURCE: file, EDIT_COPY: copy,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Source changed during paired Worker validation/);
    assert.equal(result.events.at(-1), stage);
  }
});

test('both API release modes validate the checkpoint, audit when needed and verify readiness before publishing', t => {
  const run = releaseFixture(t);
  const local = ['worker build', 'scan api', 'profile', 'cf dry-run'];
  const dryRun = run('dry-run:api', [], { CLOUDFLARE_API_KEY: 'unused-by-dry-run' });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(dryRun.events, local);

  const gates = ['check:api:build', ...local, 'db:migrate:data', 'db:migrate:ops',
    'check:pack-status-d1', 'check:ops-d1', 'commerce preflight'];
  const publish = ['check:commerce-ready', 'cf publish'];
  for (const name of ['deploy:api', 'deploy:api:full']) {
    const current = run(name);
    assert.equal(current.status, 0, current.stderr);
    const audit = 'check:commerce-d1 --for-deployment';
    assert.deepEqual(current.events, [...gates, ...(name === 'deploy:api' ? [] : [audit]), ...publish]);
    const pending = run(name, [], { PENDING_COMMERCE: '1' });
    assert.equal(pending.status, 0, pending.stderr);
    assert.deepEqual(pending.events, [...gates, 'db:migrate:commerce', audit, ...publish]);
    for (const failed of ['commerce preflight', 'db:migrate:commerce', audit]) {
      const result = run(name, [], { PENDING_COMMERCE: '1', FAIL_EVENT: failed });
      assert.equal(result.status, failed === 'commerce preflight' ? 1 : 23, result.stderr);
      assert.equal(result.events.at(-1), failed);
      if (failed === 'commerce preflight') assert.ok(!result.events.includes('db:migrate:commerce'));
      assert.ok(!result.events.includes('cf publish'));
    }
    const retry = run('deploy:api');
    assert.equal(retry.status, 0, retry.stderr);
    assert.deepEqual(retry.events, [...gates, audit, ...publish]);
  }
});

test('a routine retry reuses a completed audit only if publication alone failed', t => {
  const run = releaseFixture(t);
  const full = 'check:commerce-d1 --for-deployment';
  const failure = run('deploy:api:full', [], { FAIL_EVENT: full });
  assert.equal(failure.status, 23, failure.stderr);
  const audited = run('deploy:api', [], { FAIL_EVENT: 'cf publish' });
  assert.equal(audited.status, 23, audited.stderr);
  assert.deepEqual(audited.events.slice(-3), [full, 'check:commerce-ready', 'cf publish']);
  const retry = run('deploy:api');
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.events.slice(-2), ['check:commerce-ready', 'cf publish']);
  assert.ok(!retry.events.includes(full));
});

test('target changes during migrations or checks stop the next database operation and publication', t => {
  for (const step of ['db:migrate:data', 'check:ops-d1', 'commerce preflight', 'check:commerce-ready', 'check:commerce-d1 --for-deployment']) {
    const command = step.startsWith('check:commerce-d1') ? 'deploy:api:full' : 'deploy:api';
    const result = releaseFixture(t)(command, [], { SWITCH_TARGET_AT: step });
    assert.notEqual(result.status, 0);
    assert.equal(result.events.at(-1), step);
    assert.match(result.stderr, /bindings differ/);
  }
});

test('a matching migration and manifest added after the release starts cannot change the built release', t => {
  for (const step of ['check:api:build', 'cf dry-run', 'db:migrate:data']) {
    const result = releaseFixture(t)('deploy:api', [], { APPEND_MIGRATION_AT: step });
    assert.notEqual(result.status, 0);
    assert.equal(result.events.at(-1), step === 'db:migrate:data' ? step : 'cf dry-run');
    assert.match(result.stderr, /Database inputs changed/);
  }
});

test('API publication stops before migration when the packaged database binding or working-tree inputs differ', t => {
  for (const env of [{ WRONG_BUILT_DB: '1' }, { EDIT_DATABASE_INPUT: 'resources.json' },
    { EDIT_DATABASE_INPUT: 'ops-migrations/0001_fixture.sql' }]) {
    const result = releaseFixture(t)('deploy:api', [], env);
    assert.notEqual(result.status, 0);
    assert.ok(!result.events.some(event => event.startsWith('db:migrate:')));
    assert.ok(!result.events.includes('cf publish'));
    if (env.EDIT_DATABASE_INPUT) assert.equal(result.events.at(-1), 'cf dry-run');
  }
});

test('release commands reject extra flags and stop on the first failed check', t => {
  const run = releaseFixture(t);
  for (const [name, flag] of [['dry-run:frontend', '--no-dry-run'], ['dry-run:api', '--dry-run=false'],
    ['deploy', '--no-prebuilt'], ['deploy:api', '--provision'], ['deploy:api:full', '--force'],
    ['dry-run:both', '--no-dry-run'], ['deploy:both', '--skip-checks'], ['deploy:both:full', '--force']]) {
    const result = run(name, [flag]);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.events, []);
  }
  const browserFailure = run('deploy', [], { FAIL_EVENT: 'test:shop:history' });
  assert.equal(browserFailure.status, 23, browserFailure.stderr);
  assert.deepEqual(browserFailure.events, ['check:frontend:source', 'build', 'worker build', 'test:shop:history']);
  const manifest = run('deploy', [], { EXTRA_MANIFEST: '1' });
  assert.equal(manifest.status, 1);
  assert.match(manifest.stderr, /Vite manifest found/);
  assert.deepEqual(manifest.events, ['check:frontend:source', 'build', 'worker build']);
  for (const failed of ['scan api', 'profile', 'cf dry-run', 'check:ops-d1', 'cf publish']) {
    const result = run('deploy:api', [], { FAIL_EVENT: failed });
    assert.equal(result.status, 23, result.stderr);
    assert.equal(result.events.at(-1), failed);
  }
});

test('release gates retain required validation without fixing command formatting or patch versions', () => {
  assert.match(packageJson.devDependencies.cf, /^\d+\.\d+\.\d+$/);
  requiredChecks('check:frontend', ['check:frontend:build']);
  requiredChecks('check:frontend:build', ['check:frontend:source', 'build:shop:tested']);
  requiredChecks('check:frontend:source', ['check:db-generated', 'check:ethereum-assets', 'check:frontend:code', 'test']);
  requiredChecks('check:frontend:code', ['types:frontend-worker:check', 'typecheck:frontend-worker', 'test:frontend-worker', 'typecheck']);
  assert.deepEqual(commandStages('check:both:source'), [
    'npm run check:frontend:code', 'npm run check:api:build', 'npm run test:unit',
  ]);
  requiredChecks('check:api', ['check:api:build', 'dry-run:api']);
  requiredChecks('check:api:build', ['check:db-generated', 'check:ethereum-assets', 'types:api:check', 'typecheck:api', 'test:api', 'test:api:runtime']);
  assert.deepEqual(commandStages('check:commerce-ready'), ['node --import tsx scripts/ops/checkCommerceReadiness.ts']);
  requiredChecks('check', [
    'check:frontend:code', 'check:api', 'typecheck:tools', 'typecheck:tests', 'check:dead-code', 'test:renderers', 'test:unit', 'test:onchain',
    'build:shop:tested', 'validate:browser-bundle',
  ]);
  const stages = commandStages('check');
  const build = stages.indexOf('npm run build:shop:tested');
  assert.ok(build >= 0 && stages.indexOf('npm run validate:browser-bundle') > build,
    'check must build before validating its browser bundle');
  for (const suite of ['api', 'unit']) {
    assert.deepEqual(commandStages('test:' + suite), ['node scripts/test-shop.ts ' + suite]);
  }
  assert.deepEqual(commandStages('test'), ['node scripts/test-shop.ts all']);
  assert.deepEqual(commandStages('test:api:runtime'), ['node scripts/test-shop.ts runtime']);
  assert.deepEqual(commandStages('test:frontend-worker'), ['node scripts/test-shop.ts frontend']);
  assert.deepEqual(commandStages('test:ethereum'), ['npm run test:ethereum:contracts', 'node scripts/test-shop.ts ethereum']);
  for (const [name, testFiles] of [
    ['test:shop-api', ['tests/api/shopApiClient.test.ts']],
    ['test:shop:history', ['scripts/test-shop-history.ts']],
    ['test:card-nft-2-common-ids', ['tests/api/cardNft2CommonIds.test.ts']],
  ] as const) {
    const tokens = packageJson.scripts[name].split(/\s+/);
    assert.ok(tokens.includes('--test'), `${name} must execute tests`);
    for (const file of testFiles) assert.ok(tokens.includes(file), `${name} must cover ${file}`);
  }
});

test('database migrations retain separate production targets before API publication', () => {
  assert.deepEqual(commandStages('db:migrate:api'), ['node scripts/ops/migrateD1.ts all']);
  for (const database of ['data', 'ops', 'commerce']) {
    const stages = commandStages(`db:migrate:${database}`);
    assert.equal(stages.length, 1);
    assert.equal(stages[0], `node scripts/ops/migrateD1.ts ${database}`);
  }
});

test('API Worker binds separate data, ops, and commerce D1 baselines', () => {
  assert.deepEqual(apiWorker.d1_databases, [
    {
      binding: 'DATA_DB',
      database_name: 'mons-shop-data',
      database_id: '4b09f942-b0c6-4a1e-81df-cb802fbf7099',
    },
    {
      binding: 'OPS_DB',
      database_name: 'mons-shop-ops',
      database_id: '6f8f6e7e-e6b1-4e1d-bd68-ece26fd918d5',
    },
    {
      binding: 'COMMERCE_DB',
      database_name: 'mons-shop-commerce',
      database_id: 'b9ff0689-3433-47f2-84c1-64677fe85db1',
    },
  ]);
});

test('production Vite builds ignore local client overrides and keep build time out of JS defines', () => {
  const environmentDirectory = mkdtempSync(join(tmpdir(), 'mons-shop-vite-production-'));
  const previousApiOrigin = process.env.VITE_MONS_API_ORIGIN;
  writeFileSync(
    join(environmentDirectory, '.env.production.local'),
    'VITE_MONS_API_ORIGIN=https://dotenv-override.example\n',
  );
  process.env.VITE_MONS_API_ORIGIN = 'https://process-override.example';

  try {
    const settings = resolveViteClientSettings('production', environmentDirectory, 1_700_000_000_999);
    const config = createViteConfig('production', environmentDirectory, 1_700_000_000_999);

    assert.equal(settings.apiOrigin, 'https://api.mons.shop');
    assert.equal(settings.envDir, false);
    assert.deepEqual(settings.envPrefix, []);
    assert.equal(settings.buildDatetime, '1700000000');
    assert.equal(config.envDir, false);
    assert.deepEqual(config.envPrefix, []);
    assert.equal(config.define?.['import.meta.env.VITE_BUILD_DATETIME'], undefined);
  } finally {
    if (previousApiOrigin === undefined) delete process.env.VITE_MONS_API_ORIGIN;
    else process.env.VITE_MONS_API_ORIGIN = previousApiOrigin;
    rmSync(environmentDirectory, { force: true, recursive: true });
  }
});

test('development Vite builds keep local client overrides', () => {
  const environmentDirectory = mkdtempSync(join(tmpdir(), 'mons-shop-vite-development-'));
  const previousApiOrigin = process.env.VITE_MONS_API_ORIGIN;
  delete process.env.VITE_MONS_API_ORIGIN;
  writeFileSync(
    join(environmentDirectory, '.env.development.local'),
    'VITE_MONS_API_ORIGIN=https://development-override.example\n',
  );

  try {
    const settings = resolveViteClientSettings('development', environmentDirectory);
    const config = createViteConfig('development', environmentDirectory);

    assert.equal(settings.apiOrigin, 'https://development-override.example');
    assert.equal(settings.envDir, environmentDirectory);
    assert.deepEqual(settings.envPrefix, ['VITE_', 'STRIPE_TEST_UNIT_AMOUNT_CENTS']);
    assert.equal(settings.buildDatetime, undefined);
    assert.equal(config.define?.['import.meta.env.VITE_BUILD_DATETIME'], undefined);
  } finally {
    if (previousApiOrigin === undefined) delete process.env.VITE_MONS_API_ORIGIN;
    else process.env.VITE_MONS_API_ORIGIN = previousApiOrigin;
    rmSync(environmentDirectory, { force: true, recursive: true });
  }
});
