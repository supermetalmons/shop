import { bindings, defineConfig } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
import { accountId, apiWorkerName, frontendWorkerName } from '../api/resources.ts';

export default defineConfig(({ isPreview }) => {
  if (isPreview) throw new Error('Cloudflare Previews require isolated shop resources.');
  return {
    accountId,
    worker: {
      name: frontendWorkerName,
      compatibilityDate: '2026-08-08',
      compatibilityFlags: ['nodejs_compat', 'enable_request_signal', 'request_signal_passthrough'],
      entrypoint,
      workersDev: false,
      previewUrls: true,
      assets: {
        notFoundHandling: 'single-page-application',
        runWorkerFirst: ['/api/*', '/nfc', '/nfc/*', '/wallet', '/wallet/*'],
      },
      domains: ['mons.shop', 'www.mons.shop'],
      env: {
        MONS_API: bindings.worker({ worker: apiWorkerName }),
        ASSETS: bindings.assets(),
      },
    },
  };
});
