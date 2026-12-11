import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';
import { privateFilePatterns } from '../../../scripts/shared/viteFileAccess.ts';

const storefront = fileURLToPath(new URL('../../../dist/', import.meta.url));

export default defineConfig(({ command }) => {
  if (command === 'build') {
    const index = statSync(join(storefront, 'index.html'), { throwIfNoEntry: false });
    if (!index?.isFile() || !index.size) {
      throw new Error('Run npm run build at the repository root to generate dist/index.html before packaging the storefront Worker.');
    }
  }
  return {
    plugins: [cloudflare({ types: { generate: false } })],
    server: { fs: { deny: privateFilePatterns } },
    envDir: false,
    publicDir: storefront,
    environments: { ssr: { build: { sourcemap: false } } },
  };
});
