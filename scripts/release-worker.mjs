import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempDisposableSync, symlinkSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cfBinary, operatorEnvironment } from './shared/cloudflareCli.ts';
import { verifyApiReleaseDatabase } from './shared/apiReleaseDatabase.mjs';

const [project, action, ...extra] = process.argv.slice(2);
if (!['api', 'frontend'].includes(project) || !['dry-run', 'publish', 'publish-full'].includes(action) ||
    extra.length || (action === 'publish-full' && project !== 'api')) {
  throw new Error('Expected a Worker (api or frontend) and a single release action (dry-run, publish, or API publish-full).');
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

function npm(script, ...args) {
  if (process.env.npm_execpath) run(process.execPath, [process.env.npm_execpath, 'run', script, ...args]);
  else run('npm', ['run', script, ...args]);
}

function release() {
  const api = project === 'api';
  const dryRun = action === 'dry-run';
  if (!api) npm('check:frontend:build');
  else if (!dryRun) npm('check:api:build');

  const generated = join(workspace, '.cloudflare');
  mkdirSync(generated, { recursive: true });
  using artifact = mkdtempDisposableSync(join(generated, 'release-'));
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
    verifyApiReleaseDatabase(root, output);
    if (dryRun) return;
    npm('db:migrate:api');
    npm('check:pack-status-d1');
    npm('check:ops-d1');
    if (action === 'publish-full') npm('check:commerce-d1', '--', '--for-deployment');
    else npm('check:commerce-ready');
  } else {
    run(process.execPath, ['--env-file-if-exists=cloud/workers/frontend/.env.bundle-scan',
      'scripts/validate-browser-bundle.ts', '--require-tarot-manifest', '--assets-dir', join(worker, 'assets')]);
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
