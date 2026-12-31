import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeAndValidateDropId } from './deploymentRegistry.ts';
import type { NewDropConfig } from './newDropConfig.ts';

export function newDropConfigUsage(scriptName = 'deploy-all-onchain'): string {
  return `Run:\n  npm run ${scriptName} -- <dropId>\n`;
}

const changed = 'Drop recipe or discount list changed during deployment. Preserve the journal and rerun after review.';

export async function loadNewDropConfigById({ root, dropId }: { root: string; dropId: string }) {
  if (!dropId?.trim()) throw new Error(`Missing dropId.\n${newDropConfigUsage()}`);
  const id = normalizeAndValidateDropId(dropId, 'requested dropId');
  const directory = path.join(root, 'scripts', 'newDrops');
  const configPath = path.join(directory, `${id}.ts`);
  const relative = path.relative(root, configPath);
  const knownDropIds = existsSync(directory) ? readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.startsWith('.'))
    .map(entry => entry.name.slice(0, -3).trim().toLowerCase())
    .sort((a, b) => a.localeCompare(b)) : [];
  if (!existsSync(configPath)) {
    throw new Error(`Could not find a new drop config for ${id}.\nExpected file: ${relative}\n` +
      `Known drop configs: ${knownDropIds.join(', ') || '(none)'}\n${newDropConfigUsage()}`);
  }

  const source = readFileSync(configPath);
  const url = pathToFileURL(configPath);
  url.searchParams.set('t', crypto.randomUUID());
  const mod = await import(url.href).catch(error => {
    throw new Error(`Could not load new drop config from ${relative}: ${String(error)}`, { cause: error });
  });
  const config: NewDropConfig = mod.NEW_DROP ?? mod.default;
  if (![config, config?.shared, config?.deploy, config?.onchain].every(value => value && typeof value === 'object' && !Array.isArray(value))) {
    throw new Error(`Could not read NEW_DROP from ${relative}. Expected a NewDropConfig object.`);
  }
  const configuredId = config.onchain.dropId;
  const configured = normalizeAndValidateDropId(typeof configuredId === 'string' ? configuredId : '', 'NEW_DROP.onchain.dropId');
  if (configured !== id) throw new Error(`Drop config file name must match NEW_DROP.onchain.dropId: ${relative} specifies ${configured}.`);
  if (!source.equals(readFileSync(configPath))) throw new Error(changed);
  return { config, configPath, knownDropIds };
}

function fingerprint(config: NewDropConfig) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

export function deploymentInputCheck(root: string, configPath: string, config: NewDropConfig) {
  const csv = config.onchain.discountWhitelistCsvRelativePath;
  const files = csv ? [configPath, path.resolve(root, csv)] : [configPath];
  const reviewed = files.map(file => readFileSync(file));
  const expected = fingerprint(config);
  return () => {
    // A new process also reloads imported recipe values that Node caches by URL.
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), root, config.onchain.dropId], {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'], encoding: 'utf8',
    });
    if (child.status !== 0 || child.output[3] !== expected ||
        files.some((file, i) => !reviewed[i].equals(readFileSync(file)))) throw new Error(changed);
  };
}

if (import.meta.main) {
  const { config } = await loadNewDropConfigById({ root: process.argv[2], dropId: process.argv[3] });
  writeFileSync(3, fingerprint(config));
}
