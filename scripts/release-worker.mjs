import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempDisposableSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { withMetadataLock } from './ethereum-metadata/lock.ts';
import { snapshotApiReleaseDatabase, verifyApiReleaseDatabase } from './shared/apiReleaseDatabase.mjs';
import { checkReleaseImports, snapshotReleaseSource } from './shared/workerReleaseSource.mjs';
import { publishWorkers, verifyWorkerTarget, WorkerCommandFailed, workerOutputDigest } from './shared/workerRelease.ts';
import { publicationArgs, withWorkerPublication } from './shared/workerPublication.ts';

const [project, action, ...extra] = process.argv.slice(2);
const apiActions = ['dry-run', 'publish', 'publish-full'];
const actions = { api: apiActions, frontend: ['build', 'dry-run', 'publish'], both: [...apiActions, 'resume'] };
const resume = action === 'resume';
if (!Object.hasOwn(actions, project) || !actions[project].includes(action) || extra.length !== (resume ? 1 : 0)) {
  throw new Error('Expected a Worker and a single supported build or release action.');
}
const buildOnly = action === 'build';
const dryRun = action === 'dry-run';
if (!buildOnly && process.env.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME) {
  throw new Error('Remove the Worker name override before a Worker release.');
}
const checkout = fileURLToPath(new URL('../', import.meta.url));
using source = buildOnly || resume ? null : snapshotReleaseSource(checkout);
const root = source?.path ?? checkout;
const { cfBinary, createOperatorDirectory, operatorEnvironment } = await import(pathToFileURL(join(root, 'scripts/shared/cloudflareCli.ts')));
const { commerceReleaseAction } = source && project !== 'frontend'
  ? await import(pathToFileURL(join(root, 'scripts/shared/currentCommerceSchema.ts')))
  : {};

function run(file, args, cwd = root, env = process.env) {
  const { status, signal, error } = spawnSync(file, args, { cwd, env, stdio: 'inherit' });
  if (error) throw new WorkerCommandFailed(error.message, { cause: error });
  if (status !== 0) {
    process.exitCode = signal ? 128 + constants.signals[signal] : status ?? 1;
    throw new WorkerCommandFailed(`Release stopped during ${args.join(' ')}.`);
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
    if (!isDeepStrictEqual(snapshot, verifyApiReleaseDatabase(checkout, output))) {
      throw new Error('Database inputs changed during the API release.');
    }
    source.verify();
  };
  function migrate(role) {
    verify();
    using directory = createOperatorDirectory();
    const folder = join(directory.path, role);
    mkdirSync(folder);
    for (const { name, sql } of migrations[role]) writeFileSync(join(folder, name), sql, { flag: 'wx' });
    run(process.execPath, publicationArgs(['d1', 'migrations', 'apply', databases[role].id, '--dir', folder]), directory.path, cfEnv);
  }
  function check(script) {
    verify();
    if (script === 'check:commerce-d1') {
      return run(process.execPath, ['--import', 'tsx', ...publicationArgs([script, '--for-deployment'])], root, env);
    }
    return npm(script, env);
  }
  if (dryRun) return verify();
  if (cfEnv.CLOUDFLARE_ACCOUNT_ID !== accountId) throw new Error('API release account changed during the build.');
  migrate('data');
  migrate('ops');
  check('check:pack-status-d1');
  check('check:ops-d1');
  verify();
  const commerce = commerceReleaseAction(full);
  if (commerce === 'migrate') migrate('commerce');
  if (commerce !== 'ready') check('check:commerce-d1');
  check('check:commerce-ready');
  verify();
}

function stageWorker(target, artifacts, saved, expectedDigest) {
  const api = target === 'api';
  const workspace = join(root, 'cloud/workers', target);
  const generated = join(checkout, 'cloud/workers', target, '.cloudflare');
  mkdirSync(generated, { recursive: true });
  const artifact = artifacts.use(mkdtempDisposableSync(join(generated, 'release-')));
  const historyManifest = join(artifact.path, 'storefront-manifest.json');
  function testStorefront(assets) {
    if (existsSync(join(assets, '.vite/manifest.json'))) throw new Error('Vite manifest found in public storefront assets.');
    const env = { ...process.env, SHOP_HISTORY_ASSETS: assets, SHOP_HISTORY_MANIFEST: historyManifest };
    if (env.SHOP_HEADLESS_CHROMIUM) env.SHOP_HEADLESS_CHROMIUM = resolve(checkout, env.SHOP_HEADLESS_CHROMIUM);
    npm('test:shop:history', env);
  }
  if (!api && !saved) {
    npm('build', process.env, '--', '--manifest');
    const dist = join(root, 'dist');
    renameSync(join(dist, '.vite/manifest.json'), historyManifest);
    if (buildOnly) return testStorefront(dist);
  }
  const output = join(artifact.path, '.cloudflare/output/v1');
  if (saved) {
    if (workerOutputDigest(saved, output) !== expectedDigest) throw new Error('Saved frontend package changed.');
  } else {
    symlinkSync(join(workspace, 'cloudflare.config.ts'), join(artifact.path, 'cloudflare.config.ts'));
    run(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', join(workspace, 'vite.config.ts')], artifact.path);
  }
  const digest = workerOutputDigest(output);
  if (saved && digest !== expectedDigest) throw new Error('Restored frontend package changed.');
  verifyWorkerTarget(output, target);
  const worker = join(output, 'workers/default');
  const cfEnv = dryRun ? { ...process.env, CF_SEND_TELEMETRY: 'false' } : operatorEnvironment();
  const cf = (...args) => run(process.execPath, [cfBinary, ...args], artifact.path, cfEnv);
  const deploy = ['deploy', '--prebuilt'];
  if (api) {
    deploy.push('--no-provision');
    run(process.execPath, ['scripts/validate-api-bundle.ts', join(worker, 'bundle')]);
    mkdirSync(join(checkout, '.cache'), { recursive: true });
    cf('workers', 'check', '--prebuilt', '--outfile', join(checkout, '.cache/mons-shop-api-startup.cpuprofile'));
  } else {
    const assets = join(worker, 'assets');
    if (!saved) testStorefront(assets);
    run(process.execPath, ['--env-file-if-exists=cloud/workers/frontend/.env.bundle-scan',
      join(root, 'scripts/validate-browser-bundle.ts'), '--require-tarot-manifest', '--assets-dir', assets], checkout);
  }
  cf(...deploy, '--dry-run');
  if (workerOutputDigest(output) !== digest) throw new Error(`The ${target} package changed during validation.`);
  return {
    output, cfEnv, digest,
    publish(tag, receipt) {
      checkReleaseImports(checkout);
      run(process.execPath, publicationArgs([...deploy, '--tag', tag]),
        artifact.path, { ...cfEnv, WRANGLER_OUTPUT_FILE_PATH: receipt });
    },
  };
}

function release(releases) {
  using artifacts = new DisposableStack();
  if (buildOnly) return stageWorker('frontend', artifacts);
  const restore = (saved, digest) => stageWorker('frontend', artifacts, saved, digest);
  if (resume) {
    checkReleaseImports(checkout);
    return publishWorkers(releases, extra[0], restore);
  }

  const snapshot = project !== 'frontend' ? snapshotApiReleaseDatabase(root) : null;
  if (project === 'both') npm('check:both:source');
  if (project === 'frontend') npm('check:frontend:source');
  if (project === 'api' && !dryRun) npm('check:api:build');
  source.verify();

  const api = snapshot ? stageWorker('api', artifacts) : undefined;
  const frontend = project !== 'api' ? stageWorker('frontend', artifacts) : undefined;
  const prepare = api ? () => prepareDatabases(api.output, api.cfEnv, snapshot) : source.verify;
  if (dryRun) return prepare();
  return publishWorkers(releases, { api, frontend, verifySource: source.verify, prepareDatabases: prepare }, restore);
}

try {
  if (dryRun || buildOnly) release();
  else await withWorkerPublication(directory => resume
    ? withMetadataLock(join(checkout, '.111k-assets.lock'), async () => release(directory))
    : release(directory));
} catch (error) {
  console.error(error.message);
  process.exitCode ||= 1;
}
