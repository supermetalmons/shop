import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountId, apiWorkerName, frontendWorkerName } from '../../cloud/workers/api/resources.ts';

export const apiDirectory = fileURLToPath(new URL('../../cloud/workers/api/', import.meta.url));
const frontendDirectory = fileURLToPath(new URL('../../cloud/workers/frontend/', import.meta.url));
export const cfBinary = fileURLToPath(new URL('../../node_modules/cf/bin/cf', import.meta.url));
export const wranglerOperatorArgs = [
  '--config', fileURLToPath(new URL('../ops/cli.wrangler.jsonc', import.meta.url)),
  '--env-file', join(apiDirectory, 'release.env'),
] as const;

export function createOperatorDirectory(workerName = apiWorkerName) {
  const generated = join(workerName === frontendWorkerName ? frontendDirectory : apiDirectory, '.cloudflare');
  mkdirSync(generated, { recursive: true });
  return mkdtempDisposableSync(join(generated, 'cli-'));
}

export function operatorEnvironment(environment = process.env, cli: 'cf' | 'wrangler' = 'cf'): NodeJS.ProcessEnv {
  if (environment.CLOUDFLARE_ACCOUNT_ID && environment.CLOUDFLARE_ACCOUNT_ID !== accountId) {
    throw new Error('Cloudflare account differs from the configured shop account.');
  }
  const token = environment.CLOUDFLARE_API_TOKEN?.trim() || environment.CF_API_TOKEN?.trim();
  if (cli === 'cf' && !token && (environment.CLOUDFLARE_API_KEY?.trim() || environment.CF_API_KEY?.trim())) {
    throw new Error('For cf, set a scoped CLOUDFLARE_API_TOKEN or remove the global API key from your environment and dotenv files and use npm run cf:api -- login.');
  }
  const env: NodeJS.ProcessEnv = {
    ...environment,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CF_SEND_TELEMETRY: 'false',
    WRANGLER_LOG_SANITIZE: 'true',
  };
  if (token) {
    env.CLOUDFLARE_API_TOKEN = token;
    delete env.CLOUDFLARE_API_KEY;
    delete env.CF_API_KEY;
  }
  return env;
}

export function runOperatorCommand(args: string[]): number {
  const localD1 = args[0] === 'd1' && args.includes('--local');
  const env = localD1 ? { ...process.env, CF_SEND_TELEMETRY: 'false' } : operatorEnvironment();
  using directory = createOperatorDirectory();
  const result = spawnSync(process.execPath, [cfBinary, ...args], { cwd: directory.path, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1);
}
