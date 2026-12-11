import { convertToWranglerConfig, loadAndParseConfig } from '@cloudflare/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const repository = fileURLToPath(new URL('../../', import.meta.url));

async function readWorkerConfig(worker: 'api' | 'frontend', root: string) {
  const path = resolve(root, 'cloud/workers', worker, 'cloudflare.config.ts');
  const { config } = await loadAndParseConfig(path, { mode: 'production', isPreview: false });
  return convertToWranglerConfig(config);
}

export function readFrontendWorkerConfig(root = repository) {
  return readWorkerConfig('frontend', root);
}

export async function readApiWorkerConfig(root = repository) {
  const raw = await readWorkerConfig('api', root);
  return {
    ...raw,
    vars: raw.vars ?? {},
    ratelimits: raw.ratelimits ?? [],
    d1_databases: raw.d1_databases ?? [],
  };
}

const identity = z.object({
  accountId: z.string().regex(/^[0-9a-f]{32}$/i),
  apiWorkerName: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
});
const migrationResources = z.object({
  databases: z.record(z.string(), z.object({ id: z.guid(), migrationsDir: z.string().min(1) })),
});

async function readResources(root: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(root, 'cloud/workers/api/resources.json'), 'utf8'));
}

export async function readApiIdentity(root: string) {
  let resources: unknown;
  try {
    resources = await readResources(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const path = resolve(root, 'cloud/workers/api/wrangler.jsonc');
    const { parseConfigFileTextToJson } = await import('typescript');
    const parsed = parseConfigFileTextToJson(path, await readFile(path, 'utf8'));
    if (parsed.error) throw new Error('Invalid API Worker configuration.');
    resources = { accountId: parsed.config?.account_id, apiWorkerName: parsed.config?.name };
  }
  return identity.parse(resources);
}

export async function readApiHarnessConfig(root = repository) {
  const { exports, ...config } = await readApiWorkerConfig(root);
  const apiDirectory = resolve(root, 'cloud/workers/api');
  const databases = config.d1_databases.length ? migrationResources.parse(await readResources(root)).databases : {};
  const sqliteClasses = Object.entries(exports ?? {}).filter(([, entry]) =>
    entry.type === 'durable-object' && 'storage' in entry && entry.storage === 'sqlite').map(([name]) => name);
  function localBinding<T extends { script_name?: string }>(binding: T): T {
    if (binding.script_name !== config.name) return binding;
    const copy = { ...binding };
    delete copy.script_name;
    return copy;
  }
  return {
    ...config,
    d1_databases: config.d1_databases.map(database => {
      const directory = Object.values(databases).find(resource => resource.id === database.database_id)?.migrationsDir;
      if (!directory) throw new Error(`Missing migration directory for ${database.binding}.`);
      return { ...database, remote: false, migrations_dir: resolve(apiDirectory, directory) };
    }),
    durable_objects: { bindings: (config.durable_objects?.bindings ?? []).map(localBinding) },
    workflows: (config.workflows ?? []).map(localBinding),
    migrations: sqliteClasses.length ? [{ tag: 'local-sqlite', new_sqlite_classes: sqliteClasses }] : [],
  };
}
