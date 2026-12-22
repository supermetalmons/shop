import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempDisposableSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { cfBinary, createOperatorDirectory, operatorEnvironment } from './shared/cloudflareCli.ts';
import { commerceReleaseAction } from './shared/currentCommerceSchema.ts';
import { snapshotApiReleaseDatabase, verifyApiReleaseDatabase } from './shared/apiReleaseDatabase.mjs';

const [project, action, ...extra] = process.argv.slice(2);
const actions = { api: ['dry-run', 'publish', 'publish-full'], frontend: ['build', 'dry-run', 'publish'] };
if (!Object.hasOwn(actions, project) || !actions[project].includes(action) || extra.length) {
  throw new Error('Expected a Worker and a single supported build or release action.');
}
const root = fileURLToPath(new URL('../', import.meta.url));
const workspace = join(root, 'cloud/workers', project);

function run(file, args, cwd = root, env = process.env) {
  const { status, signal, error } = spawnSync(file, args, { cwd, env, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) {
    process.exitCode = signal ? 128 + constants.signals[signal] : status ?? 1;
    throw new Error(`Release stopped during ${args.join(' ')}.`);
  }
}

function npm(script, env = process.env, ...args) {
  const [file, ...prefix] = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : ['npm'];
  run(file, [...prefix, 'run', script, ...args], root, env);
}

function prepareDatabases(output, cfEnv, snapshot) {
  const { accountId, databases, migrations } = snapshot;
  const full = action === 'publish-full';
  const env = { ...cfEnv, MONS_API_RELEASE_TARGETS: JSON.stringify({ accountId, databases }) };
  const verify = () => {
    if (!isDeepStrictEqual(snapshot, verifyApiReleaseDatabase(root, output))) {
      throw new Error('Database inputs changed during the API release.');
    }
  };
  function migrate(role) {
    verify();
    using directory = createOperatorDirectory();
    const folder = join(directory.path, role);
    mkdirSync(folder);
    for (const { name, sql } of migrations[role]) writeFileSync(join(folder, name), sql, { flag: 'wx' });
    run(process.execPath, [cfBinary, 'd1', 'migrations', 'apply', databases[role].id, '--dir', folder], directory.path, cfEnv);
  }
  function check(script, ...args) {
    verify();
    return npm(script, env, ...args);
  }
  if (action === 'dry-run') return verify();
  if (cfEnv.CLOUDFLARE_ACCOUNT_ID !== accountId) throw new Error('API release account changed during the build.');
  migrate('data');
  migrate('ops');
  check('check:pack-status-d1');
  check('check:ops-d1');
  verify();
  const commerce = commerceReleaseAction(full);
  if (commerce === 'migrate') migrate('commerce');
  if (commerce !== 'ready') check('check:commerce-d1', '--', '--for-deployment');
  check('check:commerce-ready');
  verify();
}

function release() {
  const api = project === 'api';
  const dryRun = action === 'dry-run';
  const snapshot = api ? snapshotApiReleaseDatabase(root) : null;
  if (!api && action !== 'build') npm('check:frontend:source');
  if (api && !dryRun) npm('check:api:build');

  const generated = join(workspace, '.cloudflare');
  mkdirSync(generated, { recursive: true });
  using artifact = mkdtempDisposableSync(join(generated, 'release-'));
  const historyManifest = join(artifact.path, 'storefront-manifest.json');
  function testStorefront(assets) {
    if (existsSync(join(assets, '.vite/manifest.json'))) throw new Error('Vite manifest found in public storefront assets.');
    npm('test:shop:history', { ...process.env, SHOP_HISTORY_ASSETS: assets, SHOP_HISTORY_MANIFEST: historyManifest });
  }
  if (!api) {
    npm('build', process.env, '--', '--manifest');
    const dist = join(root, 'dist');
    renameSync(join(dist, '.vite/manifest.json'), historyManifest);
    if (action === 'build') return testStorefront(dist);
  }
  symlinkSync(join(workspace, 'cloudflare.config.ts'), join(artifact.path, 'cloudflare.config.ts'));
  run(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', join(workspace, 'vite.config.ts')], artifact.path);
  const output = join(artifact.path, '.cloudflare/output/v1');
  const worker = join(output, 'workers/default');
  const cfEnv = dryRun ? { ...process.env, CF_SEND_TELEMETRY: 'false' } : operatorEnvironment();
  const cf = (...args) => run(process.execPath, [cfBinary, ...args], artifact.path, cfEnv);
  const deploy = ['deploy', '--prebuilt'];
  if (api) {
    deploy.push('--no-provision');
    run(process.execPath, ['scripts/validate-api-bundle.ts', join(worker, 'bundle')]);
    mkdirSync(join(root, '.cache'), { recursive: true });
    cf('workers', 'check', '--prebuilt', '--outfile', join(root, '.cache/mons-shop-api-startup.cpuprofile'));
    cf(...deploy, '--dry-run');
    prepareDatabases(output, cfEnv, snapshot);
    if (dryRun) return;
  } else {
    const assets = join(worker, 'assets');
    testStorefront(assets);
    run(process.execPath, ['--env-file-if-exists=cloud/workers/frontend/.env.bundle-scan',
      'scripts/validate-browser-bundle.ts', '--require-tarot-manifest', '--assets-dir', assets]);
    if (dryRun) deploy.push('--dry-run');
  }
  cf(...deploy);
}

try {
  release();
} catch (error) {
  console.error(error.message);
  process.exitCode ||= 1;
}
