import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

test('the API Worker bundles only the compact current and historical catalogs', async () => {
  const { metafile } = await build({ entryPoints: ['cloud/workers/api/src/index.ts'], packages: 'external',
    bundle: true, write: false, metafile: true, platform: 'neutral', format: 'esm', external: ['node:*', 'cloudflare:workers'] });
  assert.ok('shared/ethereum/revealCatalogCurrent.json' in metafile.inputs);
  assert.ok('shared/ethereum/revealCatalogHistory.json' in metafile.inputs);
  assert.ok(!('scripts/ethereum-metadata/reveal-assets/111k_devnet/manifest.json' in metafile.inputs));
  assert.ok(!('shared/ethereum/revealCatalogAncestors.json' in metafile.inputs));
});
