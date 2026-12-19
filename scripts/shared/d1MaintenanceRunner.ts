import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { accountId, databases } from '../../cloud/workers/api/resources.ts';
import { createOperatorDirectory, operatorEnvironment, wranglerOperatorArgs } from './cloudflareCli.ts';

type D1MaintenanceRow = Record<string, unknown>;
type D1MaintenanceDatabase = keyof typeof databases;
type ExecuteFile = (
  file: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string;

export type D1MaintenanceQueryBatch = <Key extends string>(
  queries: Record<Key, string>,
) => Record<Key, D1MaintenanceRow[]>;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const operatorParentArgs = ['--require', fileURLToPath(new URL('./operatorParent.cjs', import.meta.url))];
const queryScript = fileURLToPath(new URL('./d1Query.mjs', import.meta.url));

export function d1QueryArguments(database: D1MaintenanceDatabase): string[] {
  return ['--no-warnings', ...operatorParentArgs, queryScript, databases[database].id];
}

export function loadD1Credentials(directory = repoRoot, environment: NodeJS.ProcessEnv = process.env): void {
  for (const name of ['.env.local', '.env']) {
    const file = resolve(directory, name);
    if (!existsSync(file)) continue;
    const values = parseEnv(readFileSync(file, 'utf8'));
    for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_API_TOKEN', 'CF_API_KEY', 'CF_EMAIL']) {
      if (environment[key] === undefined && values[key] !== undefined) environment[key] = values[key];
    }
  }
}

export function createD1MaintenanceRunner(
  database: D1MaintenanceDatabase,
  executeFile: ExecuteFile = execFileSync,
) {
  const expected = process.env.MONS_API_RELEASE_TARGETS;
  if (expected !== undefined && expected !== JSON.stringify({ accountId, databases })) {
    throw new Error('D1 check targets differ from the API release.');
  }
  const label = database === 'data' ? 'D1' : database === 'ops' ? 'Ops D1' : 'Commerce D1';
  const commerce = database === 'commerce';

  function execute(inputFlag: '--sql' | '--file', input: string): D1MaintenanceRow[][] {
    let output: string;
    const fileImport = inputFlag === '--file';
    const args = fileImport
      ? ['--no-warnings', ...operatorParentArgs, fileURLToPath(import.meta.resolve('wrangler')), 'd1', 'execute', databases[database].id,
          '--remote', '--file', resolve(repoRoot, input), ...wranglerOperatorArgs, '--json']
      : d1QueryArguments(database);
    const env = operatorEnvironment(process.env, fileImport ? 'wrangler' : 'cf');
    using directory = createOperatorDirectory();
    try {
      output = executeFile(process.execPath, args, {
        cwd: directory.path,
        encoding: 'utf8',
        env,
        maxBuffer: (commerce ? 64 : 32) * 1024 * 1024,
        stdio: [fileImport ? 'ignore' : 'pipe', 'pipe', 'pipe', 'pipe'],
        ...(!fileImport && { input }),
        timeout: 10 * 60_000,
      }).trim();
    } catch (error) {
      const detail = error && typeof error === 'object'
        ? [
            'stdout' in error ? error.stdout : '',
            'stderr' in error ? error.stderr : '',
          ]
            .map((value) => String(value || '').replace(/\u001b\[[0-9;]*m/g, '').trim())
            .filter(Boolean)
            .join('\n')
        : '';
      throw new Error(detail || `${label} command failed.`);
    }
    let parsed: unknown;
    try {
      const jsonStart = fileImport && commerce ? output.indexOf('[') : -1;
      parsed = JSON.parse(jsonStart >= 0 ? output.slice(jsonStart) : output);
    } catch {
      throw new Error(`${label} returned invalid JSON.`);
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error(`${label} returned an invalid ${commerce ? 'result' : 'query'} envelope.`);
    }
    return parsed.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`${label} returned an invalid ${commerce ? '' : 'query '}result.`);
      }
      if (entry.success !== true || !Array.isArray(entry.results)) {
        throw new Error(`${label} query failed.`);
      }
      return entry.results as D1MaintenanceRow[];
    });
  }

  function executeCommand(sql: string): D1MaintenanceRow[][] {
    return execute('--sql', sql);
  }

  function query(sql: string): D1MaintenanceRow[] {
    const results = executeCommand(sql);
    if (results.length !== 1) throw new Error(`Expected exactly one ${label} statement result.`);
    return results[0];
  }

  function queryBatch<Key extends string>(queries: Record<Key, string>): Record<Key, D1MaintenanceRow[]> {
    const entries = Object.entries<string>(queries);
    if (entries.length === 0 || entries.some(([, sql]) => !sql.trim())) {
      throw new Error(`${label} query batch must contain non-empty statements.`);
    }
    const results = executeCommand(entries.map(([, sql]) => sql.trim().replace(/;$/, '')).join(';\n'));
    if (results.length !== entries.length) {
      throw new Error(`Expected exactly ${entries.length} ${label} statement results.`);
    }
    return Object.fromEntries(entries.map(([key], index) => [key, results[index]])) as Record<Key, D1MaintenanceRow[]>;
  }

  return {
    executeCommand,
    executeFile: (filePath: string) => execute('--file', filePath),
    query,
    queryBatch,
  };
}
