import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { applyRestoration, preflightRestoration, prepareRestoration, verifyRestoration } from './runner.ts';

export function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  if (!['prepare', 'preflight', 'apply', 'verify'].includes(command)) throw new Error('Use prepare, preflight, apply, or verify.');
  const values: Record<string, string> = {};
  let write = false;
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (flag === '--write') { if (write) throw new Error('Duplicate --write'); write = true; continue; }
    if (!['--plan', '--out', '--elf', '--build-report', '--cdn-manifest', '--drop'].includes(flag) || values[flag]) throw new Error(`Unknown or duplicate option: ${flag}`);
    const value = rest[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    values[flag] = value;
  }
  if (command === 'prepare') {
    if (write || values['--plan'] || !values['--out'] || !values['--elf'] || !values['--cdn-manifest']) throw new Error('prepare requires --out, --elf, and --cdn-manifest; it is read-only.');
    return { command, directory: values['--out'], elfPath: values['--elf'], buildReportPath: values['--build-report'], cdnManifestPath: values['--cdn-manifest'], dropId: values['--drop'], write: false };
  }
  if (!values['--plan'] || Object.keys(values).some((key) => key !== '--plan')) throw new Error(`${command} requires only --plan <bundle directory>.`);
  if (write !== (command === 'apply')) throw new Error('Only apply accepts and requires --write; other commands are read-only.');
  return { command, directory: values['--plan'], write };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const result = args.command === 'prepare'
    ? await prepareRestoration({ directory: args.directory, elfPath: args.elfPath!, cdnManifestPath: args.cdnManifestPath!, ...(args.buildReportPath ? { buildReportPath: args.buildReportPath } : {}), ...(args.dropId ? { dropId: args.dropId } : {}) })
    : args.command === 'preflight' ? await preflightRestoration(args.directory)
      : args.command === 'apply' ? await applyRestoration(args.directory, { write: args.write })
        : await verifyRestoration(args.directory);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Restoration failed.'); process.exitCode = 1; });
}
