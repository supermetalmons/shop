import { resolve } from 'node:path';
import { databases } from '../../cloud/workers/api/resources.ts';
import { apiDirectory, runOperatorCommand } from '../shared/cloudflareCli.ts';

const [database, ...flags] = process.argv.slice(2);
if ((database !== 'all' && !Object.hasOwn(databases, database)) || new Set(flags).size !== flags.length ||
    flags.some(flag => flag !== '--dry-run' && flag !== '--local')) {
  throw new Error('Expected data, ops, commerce, or all, with optional --local and --dry-run flags.');
}
const targets = database === 'all' ? Object.values(databases) : [databases[database as keyof typeof databases]];
if (flags.includes('--local')) flags.push('--persist-to', resolve(apiDirectory, '.cloudflare/state'));
for (const { id, migrationsDir } of targets) {
  const status = runOperatorCommand(['d1', 'migrations', 'apply', id, '--dir', resolve(apiDirectory, migrationsDir), ...flags]);
  if (status !== 0) {
    process.exitCode = status;
    break;
  }
}
