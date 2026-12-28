import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempDisposableSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { withMetadataLock } from './ethereum-metadata/lock.ts';
import { snapshotApiReleaseDatabase, verifyApiReleaseDatabase } from './shared/apiReleaseDatabase.mjs';
import { checkReleaseImports, snapshotReleaseSource } from './shared/workerReleaseSource.mjs';
import { publishWorkerPair, verifyPairedFrontend, WorkerCommandFailed, workerOutputDigest } from './shared/pairedWorkerRelease.ts';
import { publicationArgs, withWorkerPublication } from './shared/workerPublication.ts';

const [project, action, ...extra] = process.argv.slice(2);
const apiActions = ['dry-run', 'publish', 'publish-full'];
const actions = { api: apiActions, frontend: ['build', 'dry-run', 'publish'], both: [...apiActions, 'resume'] };
const resume = action === 'resume';
if (!Object.hasOwn(actions, project) || !actions[project].includes(action) || extra.length !== (resume ? 1 : 0)) {
  throw new Error('Expected a Worker and a single supported build or release action.');
}
if (project === 'both' && process.env.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME) {
  throw new Error('Remove the Worker name override before a paired release.');
}
const checkout = fileURLToPath(new URL('../', import.meta.url));
using source = project === 'both' && !resume ? snapshotReleaseSource(checkout) : null;
const root = source?.path ?? checkout;
const { cfBinary, createOperatorDirectory, operatorEnvironment } = source
  ? await import(pathToFileURL(join(root, 'scripts/shared/cloudflareCli.ts')))
  : await import('./shared/cloudflareCli.ts');
const { commerceReleaseAction } = resume ? {} : source
  ? await import(pathToFileURL(join(root, 'scripts/shared/currentCommerceSchema.ts')))
  : await import('./shared/currentCommerceSchema.ts');
const dryRun = action === 'dry-run';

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
    source?.verify();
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
  if (action === 'dry-run') return verify();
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
    npm('test:shop:history', { ...process.env, SHOP_HISTORY_ASSETS: assets, SHOP_HISTORY_MANIFEST: historyManifest });
  }
  if (!api && !saved) {
    npm('build', process.env, '--', '--manifest');
    const dist = join(root, 'dist');
    renameSync(join(dist, '.vite/manifest.json'), historyManifest);
    if (action === 'build') return testStorefront(dist);
  }
  const output = join(artifact.path, '.cloudflare/output/v1');
  if (saved) {
    if (workerOutputDigest(saved, output) !== expectedDigest) throw new Error('Saved frontend package changed.');
  } else {
    symlinkSync(join(workspace, 'cloudflare.config.ts'), join(artifact.path, 'cloudflare.config.ts'));
    run(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', join(workspace, 'vite.config.ts')], artifact.path);
  }
  const digest = project === 'both' ? workerOutputDigest(output) : undefined;
  if (saved && digest !== expectedDigest) throw new Error('Restored frontend package changed.');
  if (project === 'both' && !api) verifyPairedFrontend(output);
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
  if (api || dryRun || project === 'both') cf(...deploy, '--dry-run');
  if (digest && workerOutputDigest(output) !== digest) throw new Error(`The ${target} package changed during validation.`);
  return {
    output, cfEnv, digest,
    publish(tag, receipt) {
      if (project === 'both') checkReleaseImports(checkout);
      run(process.execPath, publicationArgs(tag ? [...deploy, '--tag', tag] : deploy),
        artifact.path, receipt ? { ...cfEnv, WRANGLER_OUTPUT_FILE_PATH: receipt } : cfEnv);
    },
  };
}

function release(releases) {
  using artifacts = new DisposableStack();
  const restore = (saved, digest) => stageWorker('frontend', artifacts, saved, digest);
  if (resume) {
    checkReleaseImports(checkout);
    return publishWorkerPair(releases, extra[0], restore);
  }
  const snapshot = project !== 'frontend' ? snapshotApiReleaseDatabase(root) : null;
  if (source) {
    npm('check:both:source');
    source.verify();
  }
  if (project === 'frontend' && action !== 'build') npm('check:frontend:source');
  if (project === 'api' && !dryRun) npm('check:api:build');

  const api = project !== 'frontend' && stageWorker('api', artifacts);
  const frontend = project !== 'api' && stageWorker('frontend', artifacts);
  if (source && !dryRun) {
    return publishWorkerPair(releases, {
      api, frontend, verifySource: source.verify,
      prepareDatabases: () => prepareDatabases(api.output, api.cfEnv, snapshot),
    }, restore);
  }
  if (api) prepareDatabases(api.output, api.cfEnv, snapshot);
  if (dryRun || action === 'build') return;
  if (api) api.publish();
  if (frontend) frontend.publish();
}

try {
  if (dryRun || action === 'build') release();
  else await withWorkerPublication(directory => resume
    ? withMetadataLock(join(checkout, '.111k-assets.lock'), async () => release(directory))
    : release(directory));
} catch (error) {
  console.error(error.message);
  process.exitCode ||= 1;
}
