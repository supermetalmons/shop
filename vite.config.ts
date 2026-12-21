import { defineConfig, loadEnv, type Plugin, type UserConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { discountProofAssets } from './scripts/shared/discountProofAssets.ts';
import { privateFilePatterns } from './scripts/shared/viteFileAccess.ts';
import { normalizeMonsApiOrigin } from './src/lib/monsApiOrigin.ts';

const compactTweetNacl = 'tweetnacl/nacl.js';

function buildTimeMeta(buildDatetime: string | undefined): Plugin {
  return {
    name: 'build-time-meta',
    transformIndexHtml() {
      if (!buildDatetime) return;
      return [{ tag: 'meta', attrs: { name: 'build-time', content: buildDatetime }, injectTo: 'head' }];
    },
  };
}

function inlineNfcScan(): Plugin {
  const placeholder = '<script data-nfc-scan></script>';
  return {
    name: 'inline-nfc-scan',
    transformIndexHtml: {
      order: 'pre',
      async handler(html) {
        if (!html.includes(placeholder)) return;
        const result = await build({
          stdin: {
            contents: "import { captureNfcScan } from './src/ethereum/nfcScan'; captureNfcScan(window);",
            resolveDir: fileURLToPath(new URL('.', import.meta.url)),
          },
          alias: { tweetnacl: compactTweetNacl },
          bundle: true, write: false, minify: true, format: 'iife', target: 'es2022',
        });
        return html.replace(placeholder, () => `<script>${result.outputFiles[0].text}</script>`);
      },
    },
  };
}

function publicSolanaRpcReplacements(apiOrigin: string): ReadonlyMap<string, string> {
  return new Map([
    ['https://api.mainnet-beta.solana.com/', `${apiOrigin}/rpc/mainnet-beta`],
    ['http://api.mainnet-beta.solana.com/', `${apiOrigin}/rpc/mainnet-beta`],
    ['https://api.devnet.solana.com/', `${apiOrigin}/rpc/devnet`],
    ['http://api.devnet.solana.com/', `${apiOrigin}/rpc/devnet`],
    ['https://api.mainnet-beta.solana.com', `${apiOrigin}/rpc/mainnet-beta`],
    ['http://api.mainnet-beta.solana.com', `${apiOrigin}/rpc/mainnet-beta`],
    ['https://api.devnet.solana.com', `${apiOrigin}/rpc/devnet`],
    ['http://api.devnet.solana.com', `${apiOrigin}/rpc/devnet`],
  ]);
}

export function rewriteDependencyPublicRpcFallbacks(code: string, id: string, apiOrigin: string): string | undefined {
  if (!id.includes('/node_modules/')) return undefined;
  let transformed = code;
  for (const [publicRpc, shopRpc] of publicSolanaRpcReplacements(apiOrigin)) {
    transformed = transformed.replaceAll(publicRpc, shopRpc);
  }
  return transformed === code ? undefined : transformed;
}

export function redirectDependencyPublicRpcFallbacks(apiOrigin: string): Plugin {
  return {
    name: 'redirect-dependency-public-rpc-fallbacks',
    enforce: 'pre',
    transform(code, id) {
      const transformed = rewriteDependencyPublicRpcFallbacks(code, id, apiOrigin);
      return transformed === undefined ? null : { code: transformed, map: null };
    },
  };
}

export function resolveViteClientSettings(
  mode: string,
  environmentDirectory = process.cwd(),
  buildTimeMilliseconds = Date.now(),
) {
  const production = mode === 'production';
  const environment = production ? {} : loadEnv(mode, environmentDirectory, 'VITE_');
  const apiOrigin = normalizeMonsApiOrigin(environment.VITE_MONS_API_ORIGIN);

  return {
    apiOrigin,
    envDir: production ? false as const : environmentDirectory,
    envPrefix: production ? [] : ['VITE_', 'STRIPE_TEST_UNIT_AMOUNT_CENTS'],
    buildDatetime: production ? String(Math.floor(buildTimeMilliseconds / 1000)) : undefined,
  };
}

export function createViteConfig(
  mode: string,
  environmentDirectory = process.cwd(),
  buildTimeMilliseconds = Date.now(),
): UserConfig {
  const settings = resolveViteClientSettings(mode, environmentDirectory, buildTimeMilliseconds);

  return {
    plugins: [
      redirectDependencyPublicRpcFallbacks(settings.apiOrigin),
      react(),
      inlineNfcScan(),
      {
        name: 'storefront-startup',
        apply: 'build',
        async transformIndexHtml(html, context) {
          const { storefrontStartup } = await tsImport('./scripts/shared/storefrontStartup.ts', import.meta.url) as
            typeof import('./scripts/shared/storefrontStartup.ts');
          return storefrontStartup(html, context);
        },
      },
      buildTimeMeta(settings.buildDatetime),
      discountProofAssets(),
    ],

    envDir: settings.envDir,
    envPrefix: settings.envPrefix,
    optimizeDeps: {
      entries: ['*.html'],
    },

    // Vite 7 externalizes Node built-ins by default. We need the npm `buffer` polyfill
    // for Solana web3.js and our client code.
    resolve: {
      alias: {
        buffer: 'buffer/',
        tweetnacl: compactTweetNacl,
      },
    },
    define: {
      global: 'globalThis',
    },
    server: {
      port: 5173,
      allowedHosts: ['.trycloudflare.com'],
      fs: { deny: privateFilePatterns },
      proxy: {
        '/api': {
          target: settings.apiOrigin,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api(?=\/|$)/, ''),
        },
      },
    },
    build: {
      outDir: 'dist',
    },
  };
}

export default defineConfig(({ mode }) => createViteConfig(mode));
