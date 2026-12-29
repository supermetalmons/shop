import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const registry = {
  deployment_id: 'cli-test', drop_id: '111k', chain_id: 1, contract_address: '0x' + '12'.repeat(20),
  metadata_base_uri: 'https://cdn.mons.shop/111k/cli-test/', deployment_block: 100, catalog_version: '111k-v10',
  template_json: JSON.stringify({ name: 'Test', description: '', image: 'test', attributes: [] }),
  template_sha256: 'b'.repeat(64), state: 'active', revision: 3,
  created_at_ms: 1, updated_at_ms: 3, activated_at_ms: 3, provisioned_at_ms: 2, last_error: null,
};

const wrangler = `
  export function getPlatformProxy() {
    console.log('⎔ Establishing remote connection...');
    process.stdout.write('Starting remote preview...\\n');
    return { env: { REVEAL_MAINTENANCE: {
      backfillAttributes: ({ frozenThroughMs }) => ({
        nextCursor: null, eligible: 0, missing: 0, invalid: 0, conflict: 0, conflictRechecks: 0, enqueued: 0, requeued: 0,
        frozenThroughMs, tokens: [],
      }),
      artistMetadata: ({ action, scope }) => ({
        action, scope, started: false, next: null, frozenThroughMs: scope.frozenThroughMs,
        scanned: 0, eggs: 0, credited: 0, published: 0, deferred: [], conflicts: [], records: [],
      }),
    } }, dispose() { console.log('Disconnected.'); } };
  }
`;

function cli(directory: string, script: string, args: string[], runner?: string) {
  const preload = join(directory, 'preload.mjs');
  const mocks = {
    wrangler,
    '../shared/asyncD1MaintenanceQuery.ts': 'export const createAsyncD1MaintenanceQuery = () => async () => [' + JSON.stringify(registry) + '];',
    ...(runner && { './mixedReleaseRun.ts': runner }),
  };
  writeFileSync(preload, `
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import childProcess from 'node:child_process';
    globalThis.fetch = () => { throw new Error('Unexpected network access'); };
    const spawn = childProcess.spawn;
    childProcess.spawn = (file, ...args) => {
      if (!file.includes('esbuild')) throw new Error('Unexpected CLI access');
      return spawn(file, ...args);
    };
    syncBuiltinESMExports();
    const mocks = ${JSON.stringify(mocks)};
    registerHooks({ resolve(specifier, context, next) {
      if (!Object.hasOwn(mocks, specifier)) return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]) };
    } });
  `);
  const result = spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    env: { PATH: process.env.PATH, HOME: directory, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href },
    encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  return result;
}

test('the artist inspection and redirected attribute audit emit one JSON document despite Wrangler chatter', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'operator-cli-'));
  const args = ['--deployment-id', registry.deployment_id];
  const inspect = cli(directory.path, 'scripts/ops/ethereumArtistMetadata.ts', ['inspect', ...args, '--journal', join(directory.path, 'artist.json')]);
  const audit = cli(directory.path, 'scripts/ops/ethereumRevealControl.ts', ['backfill-attributes', ...args, '--audit', '--frozen-through-ms', '123']);
  for (const result of [inspect, audit]) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Establishing remote connection/);
    assert.match(result.stderr, /Starting remote preview/);
    assert.match(result.stderr, /Disconnected/);
  }
  assert.equal(JSON.parse(inspect.stdout).started, false);
  const report = JSON.parse(audit.stdout);
  assert.equal(report.audit, true);
  assert.equal(report.frozenThroughMs, 123);
  assert.deepEqual(report.tokens, []);
});

const runner = `
  export async function runMixedRelease(args) {
    console.log('⎔ Establishing remote connection...');
    return { phase: 'complete', args };
  }
`;

test('the release runner writes only the completed receipt to stdout', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'mixed-cli-'));
  const args = ['--bundle', join(directory.path, 'frozen inputs'), '--write'];
  const result = cli(directory.path, 'scripts/ethereum-metadata/mixedCli.ts', ['run', ...args], runner);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Establishing remote connection/);
  assert.deepEqual(JSON.parse(result.stdout), { phase: 'complete', args });
});
