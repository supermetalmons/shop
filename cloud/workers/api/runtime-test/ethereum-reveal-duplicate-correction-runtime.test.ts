import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import type { DuplicateCorrectionLedgerResult } from '../../../../shared/ethereum/duplicateCorrectionLedger.ts';

test('historical duplicate verification reads an expanded full-size ledger without mutating it', { timeout: 120_000 }, async t => {
  const bundle = await build({ entryPoints: [resolve(import.meta.dirname, 'duplicateCorrectionFixtureWorker.ts')],
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers', 'node:*'] });
  const worker = 'native-duplicate-correction';
  const config = { workers: [{ config: { name: worker, compatibilityDate: '2026-08-08', compatibilityFlags: ['nodejs_compat'],
    manifest: { mainModule: 'correction.mjs', modulesRoot: resolve('.'), modules: {
      'correction.mjs': { type: 'esm' as const, contents: bundle.outputFiles[0].text } } },
    env: { POOL: { type: 'durable-object' as const, exportName: 'CorrectionFixture', worker } },
    exports: { CorrectionFixture: { type: 'durable-object' as const, storage: 'sqlite' as const } } } }] };
  const runtime = new Miniflare(config);
  t.after(() => runtime.dispose());
  const call = async <T = unknown>(action: string): Promise<T> => {
    const response = await runtime.dispatchFetch(`https://fixture.test/${action}`);
    const data = await response.json();
    if (!response.ok) throw new Error(String(data));
    return data as T;
  };
  await call('seed');
  const changes = await call('reads');
  const result = await call<DuplicateCorrectionLedgerResult>('verify');
  assert.equal(result.applied, true);
  assert.equal(result.historical, true);
  assert.equal(result.catalogRevision, 3);
  assert.equal(result.totals.replaced, 1);
  assert.equal(result.totals.toReplace, 0);
  assert.equal(result.pools.reduce((sum, row) => sum + row.total, 0), 111111);
  assert.equal(await call('reads'), changes);
  await runtime.setOptions(config);
  assert.deepEqual(await call('verify'), result);
  await assert.rejects(call('corrupt'), /mapping proof failed/);
});
