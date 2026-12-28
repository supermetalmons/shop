import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { loadAndParseConfig } from '@cloudflare/config';
import { createServer, resolveConfig } from 'vite';
import { privateFilePatterns } from '../../../scripts/shared/viteFileAccess.ts';
import { workerOutputDigest } from '../../../scripts/shared/pairedWorkerRelease.ts';

for (const project of ['api', 'frontend']) {
  const root = resolve('cloud/workers', project);

  test(`${project} dev server protects operator files and Cloudflare local state`, async () => {
    const config = await resolveConfig({ root, envDir: false, logLevel: 'silent' }, 'serve');
    assert.equal(config.server.fs.strict, true);
    for (const pattern of [...privateFilePatterns, '**/.operations/**', '**/.cache/**', '.dev.vars', '**/.cloudflare/**']) {
      assert.ok(config.server.fs.deny.includes(pattern), pattern);
    }
  });

  test(`${project} configuration rejects Previews and loads the production target`, async () => {
    const path = join(root, 'cloudflare.config.ts');
    await assert.rejects(loadAndParseConfig(path, { mode: 'production', isPreview: true }),
      /Previews require isolated shop resources/);
    const { config } = await loadAndParseConfig(path, { mode: 'production', isPreview: false });
    assert.equal(config.worker?.name, project === 'frontend' ? 'mons-shop' : 'mons-shop-api');
  });
}

test('the API serves workspace .dev.vars on its local port and isolates production builds', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mons-local-api-'));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });
  await symlink(resolve('node_modules'), join(root, 'node_modules'));
  await writeFile(join(root, 'package.json'), '{"name":"local-api","type":"module"}');
  await writeFile(join(root, 'cloudflare.config.ts'), `import {bindings, defineConfig} from 'cf/config';
    export default defineConfig({worker:{name:'local-api', compatibilityDate:'2026-08-08', entrypoint:'worker.js',
      env:{FIXTURE:bindings.secret()}}});`);
  await writeFile(join(root, 'worker.js'), `export default {fetch(request, env) {
    return new Response(env.FIXTURE === 'dev-only' ? 'configured' : 'missing');
  }};`);
  await writeFile(join(root, '.dev.vars'), 'FIXTURE=dev-only\n');
  const config = { root, configFile: resolve('cloud/workers/api/vite.config.ts'), logLevel: 'silent' as const };
  assert.equal((await resolveConfig(config, 'serve')).server.port, 8787);
  assert.equal((await resolveConfig(config, 'build')).envDir, false);
  server = await createServer({ ...config, server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}/`);
  assert.equal(await response.text(), 'configured');
});

test('frontend builds require a storefront and the pinned CLI accepts restored output with deployment receipts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mons-frontend-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of ['cloud/workers/frontend/vite.config.ts', 'cloud/workers/frontend/cloudflare.config.ts',
    'cloud/workers/frontend/package.json', 'cloud/workers/frontend/src/index.ts', 'cloud/workers/api/resources.ts', 'cloud/workers/api/resources.json',
    'scripts/shared/viteFileAccess.ts', 'scripts/shared/cloudflareCli.ts', 'scripts/shared/workerPublication.ts',
    'scripts/shared/durableFile.ts', 'scripts/shared/localArtifacts.ts', 'scripts/shared/ownershipFile.ts',
    'scripts/ethereum-metadata/lock.ts']) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await copyFile(file, join(root, file));
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ private: true, workspaces: ['cloud/workers/frontend'] }));
  await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const cwd = join(root, 'cloud/workers/frontend');
  const build = () => execFileSync(process.execPath, [resolve('node_modules/cf/bin/cf'), 'build'],
    { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, CI: 'true', CF_SEND_TELEMETRY: 'false' } });
  const missingIndex = /generate dist\/index\.html before packaging/;
  assert.throws(build, missingIndex);
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist/index.html'), '');
  assert.throws(build, missingIndex);
  await writeFile(join(root, 'dist/index.html'), '<html>storefront</html>');
  build();
  assert.equal(await readFile(join(cwd, '.cloudflare/output/v1/workers/default/assets/index.html'), 'utf8'),
    '<html>storefront</html>');
  const restored = join(root, 'restored');
  const output = join(restored, '.cloudflare/output/v1');
  const receipt = join(root, 'receipt.jsonl');
  const digest = workerOutputDigest(join(cwd, '.cloudflare/output/v1'), output);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { execFileSync } from 'node:child_process';
    import { publicationArgs, withWorkerPublication } from './scripts/shared/workerPublication.ts';
    await withWorkerPublication(() => {
      const args = publicationArgs(['deploy', '--prebuilt', '--dry-run', '--tag', 'shop-test']);
      execFileSync(process.execPath, args, { cwd: 'restored', stdio: 'inherit' });
    });
  `], {
    cwd: root, stdio: 'pipe',
    env: { PATH: process.env.PATH, HOME: root, CI: 'true', CF_SEND_TELEMETRY: 'false', WRANGLER_OUTPUT_FILE_PATH: receipt },
  });
  assert.equal(workerOutputDigest(output), digest);
  const record = JSON.parse(await readFile(receipt, 'utf8'));
  assert.equal(record.type, 'deploy');
  assert.equal(record.version, 1);
  assert.equal(record.worker_name, 'mons-shop');
  assert.equal(record.worker_name_overridden, false);
  assert.equal(record.version_id, null);
});
