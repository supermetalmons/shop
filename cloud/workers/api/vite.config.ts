import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';
import { privateFilePatterns } from '../../../scripts/shared/viteFileAccess.ts';

export default defineConfig(({ command }) => ({
  plugins: [cloudflare({ types: { generate: false } })],
  server: { port: 8787, fs: { deny: privateFilePatterns } },
  envDir: command === 'serve' ? '.' : false,
  publicDir: false,
  environments: { ssr: { build: { sourcemap: false } } },
}));
