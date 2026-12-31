import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withMetadataLock } from '../../../scripts/ethereum-metadata/lock.ts';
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
    'scripts/shared/workerRelease.ts', 'scripts/shared/workerDeployment.ts', 'scripts/shared/localArtifacts.ts',
    'scripts/shared/durableJsonJournal.ts', 'scripts/shared/durableFile.ts', 'scripts/shared/ownershipFile.ts',
    'scripts/ethereum-metadata/lock.ts', 'scripts/shared/workerPublication.ts',
    'scripts/shared/workerReleaseSource.mjs', 'scripts/shared/workerReleaseInputs.ts',
    'scripts/shared/checkoutGit.ts', 'scripts/shared/d1MigrationReplay.ts',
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
    'check:pack-status-d1', 'check:ops-d1', 'check:commerce-ready']) {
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
const command = process.env.FIXTURE_COMMAND;
const resume = command === 'deploy:both:resume';
const cache = join(root, 'cloud/workers/api/.cache');
const snapshot = existsSync(cache) && readdirSync(cache).find(name => name.startsWith('worker-release-') &&
  [import.meta.dirname, process.cwd(), ...process.argv].some(path => path.startsWith(join(cache, name))));
if (resume) assert.ok(!snapshot);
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
const names = { api: '${apiWorker.name}', frontend: 'mons-shop' };
const deploymentPath = role => join(root, '.cache/fixture-' + role + '.json');
const live = role => JSON.parse(readFileSync(deploymentPath(role), 'utf8'));
const inventory = () => JSON.parse(readFileSync(join(originalApi, 'resources.json'), 'utf8'));
function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function deploy(role, tag, version_id = crypto.randomUUID()) {
  const { history, id, created_on, versions, tag: priorTag, priorTags } = live(role);
  const timestamp = new Date(Math.max(Date.now(), Date.parse(created_on) + 1)).toISOString();
  write(deploymentPath(role), JSON.stringify({ id: crypto.randomUUID(), created_on: timestamp,
    versions: [{ version_id, percentage: 100 }], tag, history: [{ id, created_on, versions }, ...history],
    priorTags: { ...priorTags, [versions[0].version_id]: priorTag } }));
  return version_id;
}
function receipt(output, role, version_id) {
  mkdirSync(dirname(output), { recursive: true });
  appendFileSync(output, JSON.stringify({ type: 'deploy', version: 1, worker_name: names[role],
    worker_name_overridden: false, version_id, timestamp: new Date().toISOString() }) + '\\n');
}
function event(name) {
  if (paired && ['worker build', 'cf dry-run', 'cf publish'].includes(name)) name += ' ' + target;
  appendFileSync(join(root, 'events'), name + '\\n');
  if (name === 'check:commerce-ready' && process.env.REPLACE_FRONTEND) deploy('frontend', 'other');
  if (name === 'cf dry-run frontend' && process.env.LATE_RECEIPT) {
    receipt(process.env.LATE_RECEIPT, 'frontend', deploy('frontend', live('api').tag));
  }
  if (name === 'cf dry-run api' && process.env.TRANSIENT_PUBLIC) write(join(root, 'public/transient.txt'), 'unvalidated');
  if (name === process.env.EDIT_SOURCE_AT) {
    if (process.env.EDIT_COPY) assert.notEqual(source, root);
    write(join(process.env.EDIT_COPY ? source : root, process.env.EDIT_SOURCE), 'changed');
  }
  if (name === process.env.EDIT_PACKAGE_AT) write(join(readFileSync(frozenPath, 'utf8'), file), 'changed');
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
export async function runAudit() {
  assert.equal(process.cwd(), source);
  assert.equal(process.argv[1], join(source, 'scripts/ops/checkCommerceD1.ts'));
  assert.deepEqual(process.argv.slice(2), ['--for-deployment']);
  const {accountId, databases} = inventory();
  assert.deepEqual(JSON.parse(process.env.MONS_API_RELEASE_TARGETS), {accountId, databases});
  const lock = join(root, '.operations/worker-publisher.lock');
  assert.equal(JSON.parse(readFileSync(join(lock, readdirSync(lock)[0]), 'utf8')).pid, process.pid);
  if (process.env.HOLD_AUDIT) {
    write(join(root, '.cache/audit-started'), String(process.ppid));
    const until = Date.now() + 15_000;
    while (!existsSync(join(root, '.cache/release-audit')) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
  }
  event('check:commerce-d1 --for-deployment');
}
export function workerBuild() {
  assert.notEqual(source, root);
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
  write(join(worker, 'worker.config.json'), JSON.stringify({ name: names[target],
    env: target === 'api' ? env : { MONS_API: {type:'worker',worker:process.env.WRONG_SERVICE ? 'other' : names.api} },
    compatibilityDate:'2026-08-08', manifest:{type:'partial',mainModule:'index.js',modules:{}} }));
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
  if (resume) {
    assert.ok(frontend && folder.startsWith(join(workspace, '.cloudflare/release-')));
    assert.notEqual(folder, readFileSync(join(root, 'tested-assets'), 'utf8'));
  } else if (frontend) assert.equal(folder, readFileSync(join(root, 'tested-assets'), 'utf8'));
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
  if (args[0] === 'workers' && args[1] !== 'check') {
    assert.ok(!command?.startsWith('dry-run:'));
    assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, inventory().accountId);
    const name = args[args.indexOf('--worker') + 1];
    const role = Object.keys(names).find(key => names[key] === name);
    assert.ok(role);
    if (!paired) assert.equal(role, target);
    assert.equal(dirname(process.cwd()), join(root, 'cloud/workers', role, '.cloudflare'));
    if (process.env.FAIL_READ === role) process.exit(23);
    if (process.env.ROLLBACK === role && live(role).history.length === 1) {
      const original = live(role);
      deploy(role, 'other');
      deploy(role, original.tag, original.versions[0].version_id);
    }
    const { tag, history, priorTags, ...deployment } = live(role);
    if (args[1] === 'deployments') {
      const paged = args.includes('--page');
      const page = paged ? Number(args[4]) : 1;
      assert.ok(Number.isSafeInteger(page) && page > 0);
      assert.deepEqual(args, ['workers', 'deployments', 'list',
        ...(paged ? ['--page', String(page), '--per-page', '10'] : []), '--worker', name]);
      const rows = process.env.DELAY_UPDATE === role ? history : [deployment, ...history];
      return console.log(JSON.stringify({ deployments: rows.slice((page - 1) * 10, page * 10) }));
    }
    const id = args[3];
    assert.deepEqual(args, ['workers', 'versions', 'get', id, '--worker', name]);
    const versionTag = id === deployment.versions[0].version_id ? tag : priorTags?.[id];
    assert.ok(versionTag !== undefined);
    return console.log(JSON.stringify({ id, annotations: { 'workers/tag': versionTag } }));
  }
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
  const tag = args.includes('--tag') ? args[args.indexOf('--tag') + 1] : '';
  assert.deepEqual(args.toSorted(), ['deploy','--prebuilt', ...(target === 'api' ? ['--no-provision'] : []),
    ...(dry ? ['--dry-run'] : ['--tag', tag])].toSorted());
  event(dry ? 'cf dry-run' : 'cf publish');
  if (!dry) {
    const output = process.env.WRANGLER_OUTPUT_FILE_PATH;
    assert.equal(dirname(dirname(output)), join(root, '.operations/worker-releases'));
    assert.match(tag, /^shop-[a-f0-9]{64}$/);
    if (process.env.DECLINE === target) {
      receipt(output, target, null);
      process.exit(23);
    }
    if (process.env.EDIT_JOURNAL) write(join(dirname(output), 'release.json'), '{}');
    const version = deploy(target, process.env.WRONG_TAG ? 'other' : tag);
    if (process.env.PARTIAL_PUBLISH === target) process.exit(23);
    receipt(output, target, process.env.WRONG_RECEIPT ? crypto.randomUUID() : version);
    if (process.env.LOST_ACK === target) process.exit(23);
  }
  if (dry && process.env.EDIT_DATABASE_INPUT) {
    const path = join(originalApi, process.env.EDIT_DATABASE_INPUT);
    write(path, path.endsWith('.sql') ? 'SELECT 2;' : '{}');
  }
}
if (basename(process.argv[1]) === 'fixture.mjs') {
  assert.equal(process.cwd(), source);
  if (command !== 'check:frontend') {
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
  if (['check:pack-status-d1','check:ops-d1','check:commerce-ready'].includes(process.argv[2])) {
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
    if (process.env.SHOP_HEADLESS_CHROMIUM) assert.equal(process.env.SHOP_HEADLESS_CHROMIUM, join(root, '.cache/chromium'));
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
    write(`.cache/fixture-${target}.json`, JSON.stringify({ id: crypto.randomUUID(), created_on: new Date().toISOString(),
      versions: [{ version_id: crypto.randomUUID(), percentage: 100 }], tag: 'initial', history: [] }));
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
  symlinkSync(new URL('../../../node_modules/tsx', import.meta.url), join(root, 'node_modules/tsx'), 'dir');
  write('scripts/ops/checkCommerceD1.ts', `
    import { pathToFileURL } from 'node:url';
    import { runAudit } from '../../fixture.mjs';
    if (import.meta.url === pathToFileURL(process.argv[1]).href) await runAudit();
  `);
  write('node_modules/cf/bin/cf', "#!/usr/bin/env node\nimport {cf} from '../../../fixture.mjs'; cf(process.argv.slice(2));");
  write('node_modules/vite/package.json', '{"type":"module"}');
  write('node_modules/vite/bin/vite.js', "import {workerBuild} from '../../../fixture.mjs'; workerBuild();");
  write('.gitignore', 'node_modules/\ndist/\n.cache/\n.cloudflare/\n.npm/\n.env*\n.operations/\nevents\nfrozen-path-*\ntested-assets\ncommerce-audit\n*.ignored\n.DS_Store\n');
  mkdirSync(join(root, '.operations'), { mode: 0o700 });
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
  const run = (name: string, args: string[] = [], environment: NodeJS.ProcessEnv = {}) => {
    write('events', '');
    if (environment.INTERRUPTED_IMPORT) write(`.cache/${environment.INTERRUPTED_IMPORT}/recovery.json`, '[]');
    const target = name.includes('both') ? 'both' : name.includes('api') ? 'api' : 'frontend';
    const result = spawnSync('npm', ['run', name, ...(args.length ? ['--', ...args] : [])], {
      cwd: root, encoding: 'utf8', timeout: 60_000, env: {
        PATH: process.env.PATH, HOME: root, CI: 'true', DO_NOT_TRACK: '1', FIXTURE_ROOT: root, FIXTURE_TARGET: target,
        FIXTURE_COMMAND: name,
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
  return Object.assign(run, { root });
}

function standaloneRelease(root: string, role: 'frontend' | 'api') {
  const releases = join(root, '.operations/worker-releases');
  const ids = readdirSync(releases);
  assert.equal(ids.length, 1);
  const completed = JSON.parse(readFileSync(join(releases, ids[0], 'complete.json'), 'utf8'));
  const live = JSON.parse(readFileSync(join(root, '.cache/fixture-' + role + '.json'), 'utf8'));
  assert.deepEqual(completed, { [role]: { deploymentId: live.id, versionId: live.versions[0].version_id } });
  return ids[0];
}

test('frontend checks build once and releases test, scan and publish the same private output', t => {
  const run = releaseFixture(t, { postbuild: 'node fixture.mjs postbuild' });
  for (const [name, final] of [['check:frontend', ['test:shop:history', 'scan local']],
    ['dry-run:frontend', ['worker build', 'test:shop:history', 'scan frontend', 'cf dry-run']],
    ['deploy', ['worker build', 'test:shop:history', 'scan frontend', 'cf dry-run', 'cf publish']]] as const) {
    const result = run(name, [], name === 'dry-run:frontend'
      ? { CLOUDFLARE_API_KEY: 'unused-by-dry-run', SHOP_HEADLESS_CHROMIUM: '.cache/chromium' } : {});
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.events, ['check:frontend:source', 'build', 'postbuild', ...final]);
    assert.equal(readFileSync(join(run.root, 'dist/index.html'), 'utf8'), 'storefront');
  }
  standaloneRelease(run.root, 'frontend');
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

test('standalone publishes respect the paired release lock before changing D1 or deploying', async t => {
  const run = releaseFixture(t);
  const releases = join(run.root, '.operations/worker-releases');
  mkdirSync(releases, { mode: 0o700 });
  await withMetadataLock(join(releases, 'publish.lock'), async () => {
    for (const command of ['deploy', 'deploy:api', 'deploy:api:full']) {
      const result = run(command);
      assert.notEqual(result.status, 0, command);
      assert.match(result.stderr, /publish\.lock/);
      assert.ok(!result.events.some(event => event.startsWith('db:migrate:') || event.startsWith('cf publish')), command);
    }
  });
});

test('a surviving CLI holds publication until it finishes after its runner exits', async t => {
  const run = releaseFixture(t);
  const cli = join(run.root, 'node_modules/cf/bin/cf');
  const release = join(run.root, '.cache/release-cli');
  const lock = join(run.root, '.operations/worker-publisher.lock');
  const original = readFileSync(cli);
  writeFileSync(cli, `
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    process.send('ready');
    const until = Date.now() + 15_000;
    while (!existsSync('.cache/release-cli') && Date.now() < until) await delay(25);
  `);
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      import { publicationArgs, withWorkerPublication } from './scripts/shared/workerPublication.ts';
      await withWorkerPublication(async () => {
        const child = spawn(process.execPath, publicationArgs(['deploy', '--prebuilt']), {
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        });
        await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw Error('CLI exited early'); })]);
        process.exit(0);
      });
    `], { cwd: run.root, timeout: 10_000, stdio: 'inherit' });
    for (const result of [run('deploy:api'), run('deploy:both:resume', [crypto.randomUUID()])]) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /worker-publisher\.lock/);
      assert.deepEqual(result.events, []);
    }
  } finally {
    writeFileSync(release, '');
    writeFileSync(cli, original);
  }
  for (let i = 0; i < 100 && existsSync(lock); i++) await delay(25);
  assert.equal(existsSync(lock), false);
  const recovered = run('deploy');
  assert.equal(recovered.status, 0, recovered.stderr);
});

test('a frontend change during readiness stops the paired release before API publication', t => {
  const result = releaseFixture(t)('deploy:both', [], { REPLACE_FRONTEND: 'yes' });
  assert.notEqual(result.status, 0);
  assert.equal(result.events.at(-1), 'check:commerce-ready', result.stderr);
  assert.doesNotMatch(result.stderr, /deploy:both:resume/);
});

test('each release checks the selected Worker traffic before migrating or publishing', t => {
  for (const [name, role] of [['deploy:both', 'api'], ['deploy:api', 'api'], ['deploy', 'frontend']]) {
    const run = releaseFixture(t);
    const path = join(run.root, '.cache/fixture-' + role + '.json');
    const live = JSON.parse(readFileSync(path, 'utf8'));
    live.versions = [live.versions[0].version_id, crypto.randomUUID()].map(version_id => ({ version_id, percentage: 50 }));
    writeFileSync(path, JSON.stringify(live));
    const result = run(name);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /100 percent/);
    assert.ok(!result.events.some(event => event.startsWith('db:migrate:') || event.startsWith('cf publish')));
  }
});

test('standalone publication requires a receipt matching the live version and release tag', t => {
  for (const [name, fault] of [['deploy', 'WRONG_TAG'], ['deploy:api', 'WRONG_RECEIPT'], ['deploy', 'EDIT_JOURNAL']]) {
    const run = releaseFixture(t);
    const result = run(name, [], { [fault]: 'yes' });
    assert.notEqual(result.status, 0);
    assert.equal(result.events.at(-1), 'cf publish', result.stderr);
    assert.match(result.stderr, fault === 'EDIT_JOURNAL' ? /journal changed during publication/ : /does not match this release/);
    const releases = join(run.root, '.operations/worker-releases');
    const [id] = readdirSync(releases);
    assert.ok(!existsSync(join(releases, id, 'complete.json')));
  }
});

test('releases reject a wrong service binding and discard changed packages before publication', t => {
  const wrong = releaseFixture(t)('dry-run:frontend', [], { WRONG_SERVICE: 'yes' });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /frontend package does not target/);
  for (const [name, stage] of [['deploy', 'cf dry-run'], ['deploy:api', 'check:commerce-ready'], ['deploy:both', 'check:commerce-ready']]) {
    const run = releaseFixture(t);
    const result = run(name, [], { EDIT_PACKAGE_AT: stage });
    assert.notEqual(result.status, 0);
    assert.equal(result.events.at(-1), stage, result.stderr);
    assert.match(result.stderr, /changed/i);
    assert.doesNotMatch(result.stderr, /publication .*unconfirmed/i);
    assert.deepEqual(readdirSync(join(run.root, '.operations/worker-releases')), []);
  }
});

function interruptedPair(t: TestContext, environment: NodeJS.ProcessEnv, command = 'deploy:both') {
  const run = releaseFixture(t);
  const result = run(command, [], environment);
  assert.equal(result.status, 23, result.stderr);
  const id = result.stderr.match(/deploy:both:resume -- ([a-f0-9-]{36})/)?.[1];
  assert.ok(id, result.stderr);
  const directory = join(run.root, '.operations/worker-releases', id);
  const resume = (env: NodeJS.ProcessEnv = {}) => run('deploy:both:resume', [id], env);
  return { run, resume, directory, id, result };
}

test('resume publishes the tested storefront without rebuilding, migrating or repeating a full audit', t => {
  const { run, resume, directory, id, result } = interruptedPair(t, { FAIL_EVENT: 'cf publish frontend' }, 'deploy:both:full');
  assert.ok(result.events.includes('check:commerce-d1 --for-deployment'));
  const saved = join(directory, 'frontend');
  const assets = join(saved, 'workers/default/assets');
  assert.equal(readFileSync(join(assets, 'index.html'), 'utf8'), 'storefront');
  assert.equal(existsSync(join(assets, '.vite/manifest.json')), false);
  assert.deepEqual(readdirSync(saved).sort(), ['config.json', 'workers']);
  const journal = JSON.parse(readFileSync(join(directory, 'release.json'), 'utf8'));
  assert.equal(journal.id, id);
  assert.equal(journal.apiWorkerName, apiWorker.name);
  assert.equal(journal.accountId, apiWorker.account_id);
  assert.match(journal.frontendDigest, /^[0-9a-f]{64}$/);
  writeFileSync(join(run.root, 'shared/source.ts'), 'subsequent checkout changes');
  writeFileSync(join(run.root, 'public/frozen.ignored'), 'newer local asset');
  const failure = resume({ FAIL_EVENT: 'scan frontend' });
  assert.equal(failure.status, 23, failure.stderr);
  assert.deepEqual(failure.events, ['scan frontend']);
  const retry = resume();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.events, ['scan frontend', 'cf dry-run frontend', 'cf publish frontend']);
  assert.equal(existsSync(saved), false);
  const completed = JSON.parse(readFileSync(join(directory, 'complete.json'), 'utf8'));
  for (const role of ['api', 'frontend']) {
    const path = join(run.root, '.cache/fixture-' + role + '.json');
    const live = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(completed[role], { deploymentId: live.id, versionId: live.versions[0].version_id });
    writeFileSync(path, JSON.stringify({ ...live, history: [] }));
  }
  const repeated = resume();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(repeated.events, []);
});

test('resume rejects changed package contents, linked assets, edited journals and a different account', t => {
  const { resume, directory } = interruptedPair(t, { FAIL_EVENT: 'cf publish frontend' });
  const output = join(directory, 'frontend');
  for (const file of ['workers/default/assets/index.html', 'workers/default/bundle/index.js', 'config.json']) {
    const path = join(output, file);
    const original = readFileSync(path);
    writeFileSync(path, 'tampered');
    const retry = resume();
    assert.match(retry.stderr, /Saved frontend package changed/);
    assert.doesNotMatch(retry.stderr, /deploy:both:resume/);
    assert.deepEqual(retry.events, []);
    writeFileSync(path, original);
  }
  const link = join(output, 'workers/default/assets/link');
  symlinkSync(join(output, 'config.json'), link);
  const linked = resume();
  assert.match(linked.stderr, /regular Worker output/);
  assert.doesNotMatch(linked.stderr, /deploy:both:resume/);
  assert.deepEqual(linked.events, []);
  rmSync(link);
  const wrongAccount = resume({ CLOUDFLARE_ACCOUNT_ID: 'another-account' });
  assert.match(wrongAccount.stderr, /account differs/);
  assert.deepEqual(wrongAccount.events, []);
  const file = join(directory, 'release.json');
  const journal = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...journal, frontendDigest: 'a'.repeat(64) }));
  const changed = resume();
  assert.match(changed.stderr, /does not match this release/);
  assert.doesNotMatch(changed.stderr, /deploy:both:resume/);
  assert.deepEqual(changed.events, []);
});

test('resume refuses intervening deployments, split traffic and a replacement during dry run', t => {
  const { run, resume, directory } = interruptedPair(t, { FAIL_EVENT: 'cf publish frontend' });
  for (const role of ['api', 'frontend']) {
    const path = join(run.root, '.cache/fixture-' + role + '.json');
    const live = JSON.parse(readFileSync(path, 'utf8'));
    for (const replacement of [
      { ...live, versions: [{ version_id: crypto.randomUUID(), percentage: 100 }], tag: 'other' },
      { ...live, versions: [{ ...live.versions[0], percentage: 50 }] },
      { ...live, id: crypto.randomUUID() },
    ]) {
      writeFileSync(path, JSON.stringify(replacement));
      const retry = resume();
      assert.notEqual(retry.status, 0);
      assert.doesNotMatch(retry.stderr, /deploy:both:resume/);
      assert.ok(!retry.events.some(event => event.startsWith('cf publish')), retry.stderr);
      assert.equal(existsSync(join(directory, 'frontend')), true);
    }
    writeFileSync(path, JSON.stringify(live));
  }
  const raced = resume({ EDIT_SOURCE_AT: 'cf dry-run frontend', EDIT_SOURCE: '.cache/fixture-api.json' });
  assert.notEqual(raced.status, 0);
  assert.deepEqual(raced.events, ['scan frontend', 'cf dry-run frontend']);
});

test('a lost acknowledgment after a completed CLI deployment never publishes the same Worker twice', t => {
  for (const role of ['api', 'frontend']) {
    const { resume, directory, id } = interruptedPair(t, { LOST_ACK: role });
    const pending = resume({ DELAY_UPDATE: role });
    assert.notEqual(pending.status, 0);
    assert.ok(pending.stderr.includes(`deploy:both:resume -- ${id}`), pending.stderr);
    assert.deepEqual(pending.events, []);
    assert.ok(!existsSync(join(directory, 'complete.json')));
    assert.ok(existsSync(join(directory, 'frontend')));
    const retry = resume();
    assert.equal(retry.status, 0, retry.stderr);
    assert.deepEqual(retry.events, role === 'api' ? ['scan frontend', 'cf dry-run frontend', 'cf publish frontend'] : []);
    assert.ok(existsSync(join(directory, 'complete.json')));
    assert.ok(!existsSync(join(directory, 'frontend')));
  }
});

for (const [failure, role] of [['LOST_ACK', 'api'], ['LOST_ACK', 'frontend'], ['PARTIAL_PUBLISH', 'frontend']]) {
  test(`a rollback to the same ${role} version after ${failure} blocks recovery and preserves the package`, t => {
    const { run, resume, directory } = interruptedPair(t, { [failure]: role });
    const retry = resume({ ROLLBACK: role });
    const state = JSON.parse(readFileSync(join(run.root, '.cache/fixture-' + role + '.json'), 'utf8'));
    assert.notEqual(state.id, state.history[1].id);
    assert.deepEqual(state.versions, state.history[1].versions);
    assert.notDeepEqual(state.versions, state.history[0].versions);
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /Recovery blocked/);
    assert.doesNotMatch(retry.stderr, /deploy:both:resume/);
    if (role === 'api') assert.deepEqual(retry.events, [], retry.stderr);
    assert.ok(!retry.events.includes('cf publish frontend'));
    assert.ok(existsSync(join(directory, 'frontend')));
    assert.ok(!existsSync(join(directory, 'complete.json')));
  });
}

test('a transient deployment read failure recommends the same release and a retry succeeds', t => {
  const { resume, id, directory } = interruptedPair(t, { FAIL_EVENT: 'cf publish frontend' });
  const failed = resume({ FAIL_READ: 'api' });
  assert.notEqual(failed.status, 0);
  assert.ok(failed.stderr.includes(`deploy:both:resume -- ${id}`), failed.stderr);
  assert.deepEqual(failed.events, []);
  assert.ok(existsSync(join(directory, 'frontend')));
  const retry = resume();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.events, ['scan frontend', 'cf dry-run frontend', 'cf publish frontend']);
  assert.ok(existsSync(join(directory, 'complete.json')));
  assert.ok(!existsSync(join(directory, 'frontend')));
});

test('declined frontend attempts leave the saved package available until a successful retry', t => {
  const decline = { DECLINE: 'frontend' };
  const { run, resume, directory } = interruptedPair(t, decline);
  const retry = resume(decline);
  assert.equal(retry.status, 23, retry.stderr);
  assert.match(retry.stderr, /deploy:both:resume/);
  const live = () => JSON.parse(readFileSync(join(run.root, '.cache/fixture-frontend.json'), 'utf8'));
  assert.equal(live().history.length, 0);
  const success = resume();
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(success.events, ['scan frontend', 'cf dry-run frontend', 'cf publish frontend']);
  assert.equal(live().history.length, 1);
  const receipts = readdirSync(directory).filter(file => /^frontend\..+\.jsonl$/.test(file));
  assert.equal(receipts.length, 3);
  for (const file of receipts) assert.doesNotThrow(() => JSON.parse(readFileSync(join(directory, file), 'utf8')));
  assert.ok(!existsSync(join(directory, 'frontend')));
});

test('recovery rejects malformed aborts and contradictory frontend receipts', t => {
  const { resume, directory } = interruptedPair(t, { FAIL_EVENT: 'cf publish frontend' });
  const { previousFrontend } = JSON.parse(readFileSync(join(directory, 'release.json'), 'utf8'));
  const receipt = { type: 'deploy', version: 1, worker_name: 'mons-shop', worker_name_overridden: false, version_id: null };
  for (const rows of [
    [{ ...receipt, worker_name: 'another-worker' }], [{ ...receipt, worker_name_overridden: true }],
    [{ ...receipt, version_id: previousFrontend.versionId }],
    [{ ...receipt, version_id: 'invalid' }], [1, 2].map(() => ({ ...receipt, version_id: crypto.randomUUID() })),
  ]) {
    writeFileSync(join(directory, 'frontend.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    const result = resume();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /deployment receipt|receipt refers to the version from before/);
    assert.doesNotMatch(result.stderr, /deploy:both:resume/);
    assert.deepEqual(result.events, []);
  }
});

test('a completed frontend receipt arriving during the resume dry run avoids a second publish', t => {
  const { resume, directory } = interruptedPair(t, { FAIL_EVENT: 'cf publish frontend' });
  const retry = resume({ LATE_RECEIPT: join(directory, 'frontend.jsonl') });
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.events, ['scan frontend', 'cf dry-run frontend']);
  assert.ok(existsSync(join(directory, 'complete.json')));
  assert.ok(!existsSync(join(directory, 'frontend')));
});

test('a frontend receipt arriving during the final package hash prevents a duplicate upload', t => {
  const { run, directory, id } = interruptedPair(t, { PARTIAL_PUBLISH: 'frontend' });
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { publishWorkers } from './scripts/shared/workerRelease.ts';
    const [root, id] = process.argv.slice(1);
    const live = JSON.parse(readFileSync('.cache/fixture-frontend.json', 'utf8'));
    publishWorkers(root, id, (saved, digest) => ({
      digest,
      get output() {
        writeFileSync(root + '/' + id + '/frontend.jsonl', JSON.stringify({
          type: 'deploy', version: 1, worker_name: 'mons-shop', worker_name_overridden: false, version_id: live.versions[0].version_id,
        }));
        return saved;
      },
      publish() { throw new Error('Duplicate storefront upload'); },
    }));
  `, dirname(directory), id], {
    cwd: run.root, stdio: 'pipe', env: { PATH: process.env.PATH, HOME: run.root, FIXTURE_ROOT: run.root, FIXTURE_TARGET: 'both' },
  });
  assert.ok(existsSync(join(directory, 'complete.json')));
  assert.ok(!existsSync(join(directory, 'frontend')));
});

test('two partial frontend switches with the release tag can finish from the saved package', t => {
  const partial = { PARTIAL_PUBLISH: 'frontend' };
  const { run, resume, directory } = interruptedPair(t, partial);
  const retry = resume(partial);
  assert.equal(retry.status, 23, retry.stderr);
  assert.match(retry.stderr, /deploy:both:resume/);
  const path = join(run.root, '.cache/fixture-frontend.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(state.history.length, 2);
  const prior = state.history[0].versions[0].version_id;
  assert.equal(state.priorTags[prior], state.tag);
  writeFileSync(path, JSON.stringify({ ...state, priorTags: { ...state.priorTags, [prior]: 'other' } }));
  const unrelated = resume();
  assert.notEqual(unrelated.status, 0);
  assert.doesNotMatch(unrelated.stderr, /deploy:both:resume/);
  assert.ok(!unrelated.events.includes('cf publish frontend'));
  assert.ok(existsSync(join(directory, 'frontend')));
  writeFileSync(path, JSON.stringify(state));
  const result = resume();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.events, ['scan frontend', 'cf dry-run frontend', 'cf publish frontend']);
  assert.ok(existsSync(join(directory, 'complete.json')));
  assert.ok(!existsSync(join(directory, 'frontend')));
});

test('the tenth frontend switch verifies against the previous page and remains complete on resume', t => {
  const partial = { PARTIAL_PUBLISH: 'frontend' };
  const { run, resume, directory } = interruptedPair(t, partial);
  for (let attempt = 2; attempt <= 9; attempt++) {
    const retry = resume(partial);
    assert.equal(retry.status, 23, retry.stderr);
    assert.equal(retry.events.at(-1), 'cf publish frontend');
  }
  const success = resume();
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(success.events, ['scan frontend', 'cf dry-run frontend', 'cf publish frontend']);
  const live = JSON.parse(readFileSync(join(run.root, '.cache/fixture-frontend.json'), 'utf8'));
  assert.equal(live.history.length, 10);
  const completed = JSON.parse(readFileSync(join(directory, 'complete.json'), 'utf8'));
  assert.equal(completed.frontend.deploymentId, live.id);
  assert.ok(!existsSync(join(directory, 'frontend')));
  const repeated = resume();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(repeated.events, []);
});

test('frontend verification rejects rollbacks and other releases spanning deployment pages', t => {
  const { run, resume, directory } = interruptedPair(t, { PARTIAL_PUBLISH: 'frontend' });
  const path = join(run.root, '.cache/fixture-frontend.json');
  const { history, tag, priorTags, ...first } = JSON.parse(readFileSync(path, 'utf8'));
  const newer = Array.from({ length: 10 }, (_, i) => ({
    id: crypto.randomUUID(), created_on: new Date(Date.parse(first.created_on) + 10 - i).toISOString(),
    versions: [{ version_id: crypto.randomUUID(), percentage: 100 }],
  }));
  for (const rollback of [true, false]) {
    writeFileSync(path, JSON.stringify({
      ...newer[0], tag, versions: rollback ? first.versions : newer[0].versions,
      history: [...newer.slice(1), first, ...history],
      priorTags: { ...priorTags, ...Object.fromEntries(newer.map(row => [row.versions[0].version_id, tag])),
        [first.versions[0].version_id]: rollback ? tag : 'unrelated' },
    }));
    const blocked = resume();
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, rollback ? /rollback/ : /Another release intervened/);
    assert.ok(!blocked.events.includes('cf publish frontend'));
    assert.ok(existsSync(join(directory, 'frontend')));
    assert.ok(!existsSync(join(directory, 'complete.json')));
  }
});

test('neither a null version receipt nor a live API tag alone permits resuming the frontend', t => {
  for (const failure of ['DECLINE', 'PARTIAL_PUBLISH']) {
    const run = releaseFixture(t);
    const failed = run('deploy:both', [], { [failure]: 'api' });
    assert.equal(failed.status, 23, failed.stderr);
    assert.equal(failed.events.at(-1), 'cf publish api');
    assert.doesNotMatch(failed.stderr, /deploy:both:resume/);
    const [id] = readdirSync(join(run.root, '.operations/worker-releases'));
    const retry = run('deploy:both:resume', [id]);
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /Missing completed deployment receipt/);
    assert.doesNotMatch(retry.stderr, /deploy:both:resume/);
    assert.deepEqual(retry.events, []);
  }
});

test('resume requires one release ID and rejects a Worker name override before touching Cloudflare', t => {
  const run = releaseFixture(t);
  for (const args of [[], ['../escape'], [crypto.randomUUID(), '--force'], [crypto.randomUUID()]]) {
    const result = run('deploy:both:resume', args);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.events, []);
  }
  for (const name of ['deploy:both', 'deploy:api', 'deploy']) {
    const overridden = run(name, [], { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'other' });
    assert.match(overridden.stderr, /Worker name override/);
    assert.deepEqual(overridden.events, []);
  }
});

test('releases reject changed checkout or snapshot inputs before any migrations or publication', t => {
  for (const [name, stage, file, copy] of [
    ['deploy:both', 'check:api:build', 'shared/source.ts'],
    ['deploy:both', 'worker build api', 'src/new.ts'],
    ['deploy:both', 'scan frontend', 'public/asset.ignored'],
    ['deploy', 'scan frontend', 'public/asset.ignored'],
    ['dry-run:frontend', 'cf dry-run', 'shared/source.ts'],
    ['deploy:api', 'scan api', 'shared/source.ts', 'yes'],
  ]) {
    const result = releaseFixture(t)(name, [], { EDIT_SOURCE_AT: stage, EDIT_SOURCE: file, EDIT_COPY: copy });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Source changed during Worker validation/);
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
    assert.match(result.stderr, /Source changed during Worker validation/);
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

test('an active or interrupted import blocks resume and leaves the verified package available', async t => {
  const { run, resume, directory } = interruptedPair(t, { FAIL_EVENT: 'cf publish frontend' });
  await withMetadataLock(join(run.root, '.111k-assets.lock'), async () => {
    const busy = resume();
    assert.notEqual(busy.status, 0);
    assert.match(busy.stderr, /111k-assets\.lock/);
    assert.deepEqual(busy.events, []);
  });
  for (const operation of ['111k-assets', '111k-collection-blocks']) {
    const journal = `.cache/${operation}/recovery.json`;
    const result = resume({ EDIT_SOURCE_AT: 'cf dry-run frontend', EDIT_SOURCE: journal });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Resume the interrupted/);
    assert.deepEqual(result.events, ['scan frontend', 'cf dry-run frontend']);
    assert.ok(existsSync(join(directory, 'frontend')));
    assert.ok(!existsSync(join(directory, 'complete.json')));
    assert.equal(readFileSync(join(run.root, journal), 'utf8'), 'changed');
    rmSync(join(run.root, journal));
  }
  const retry = resume();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(retry.events, ['scan frontend', 'cf dry-run frontend', 'cf publish frontend']);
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
    assert.match(result.stderr, /Source changed during Worker validation/);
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
    if (name === 'deploy:api') {
      const id = standaloneRelease(run.root, 'api');
      const resume = run('deploy:both:resume', [id]);
      assert.notEqual(resume.status, 0);
      assert.deepEqual(resume.events, []);
    }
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

for (const [target, action] of [['api', 'publish-full'], ['both', 'publish']]) {
  test(`a surviving Commerce audit blocks publication after the ${target === 'api' ? 'API' : 'paired'} release runner exits`, async t => {
    const { root } = releaseFixture(t);
    const started = join(root, '.cache/audit-started');
    const lock = join(root, '.operations/worker-publisher.lock');
    const env = {
      PATH: process.env.PATH, HOME: root, CI: 'true', npm_config_offline: 'true', FIXTURE_ROOT: root,
      FIXTURE_TARGET: target, HOLD_AUDIT: 'yes', PENDING_COMMERCE: target === 'both' ? 'yes' : '',
    };
    const runner = spawn(process.execPath, ['scripts/release-worker.mjs', target, action], {
      cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'],
    });
    try {
      for (let i = 0; i < 2400 && !existsSync(started) && runner.exitCode === null && !runner.signalCode; i++) await delay(25);
      assert.equal(readFileSync(started, 'utf8'), String(runner.pid));
      const exited = once(runner, 'exit');
      runner.kill('SIGKILL');
      await exited;
      const retry = spawnSync(process.execPath, ['scripts/release-worker.mjs', 'both', 'resume', crypto.randomUUID()], {
        cwd: root, env, encoding: 'utf8',
      });
      assert.notEqual(retry.status, 0);
      assert.match(retry.stderr, /worker-publisher\.lock/);
    } finally {
      if (runner.exitCode === null && !runner.signalCode) runner.kill('SIGKILL');
      writeFileSync(join(root, '.cache/release-audit'), '');
    }
    for (let i = 0; i < 100 && existsSync(lock); i++) await delay(25);
    assert.equal(existsSync(lock), false);
    assert.equal(readFileSync(join(root, 'commerce-audit'), 'utf8'), 'verified');
  });
}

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
    assert.equal(result.events.at(-1), step);
    assert.match(result.stderr, step === 'check:api:build' ? /Source changed during Worker validation/ : /Database inputs changed/);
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
