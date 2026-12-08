import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { link, open, readFile, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { syncParentDirectory, throwFileWriteErrors, writeDurableFile, type DurableFileIo } from './durableFile.ts';

const DEFAULT_IO = { existsSync, mkdirSync, readFileSync };

export function writeJsonOnce(
  filePath: string, value: unknown, permissions: 0o600 | 0o644 = 0o600, ioOverrides: Partial<DurableFileIo> = {},
): void {
  const source = `${JSON.stringify(value, null, 2)}\n`;
  const effectivePermissions = permissions & ~process.umask();
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || (stat.mode & 0o777) !== effectivePermissions || readFileSync(filePath, 'utf8') !== source) {
      throw new Error('Existing artifact conflicts with the frozen operation.');
    }
    syncParentDirectory(filePath, ioOverrides);
    return;
  }
  writeDurableFile({
    filePath, source, mode: 'create', permissions: effectivePermissions, verificationMessage: 'Could not verify the saved artifact.',
  }, ioOverrides);
}

export function writeDurableJsonJournal(args: {
  filePath: string;
  value: unknown;
  expectedSource?: string;
  changedMessage: string;
  verificationMessage: string;
}, ioOverrides: Partial<DurableFileIo & typeof DEFAULT_IO> = {}): string {
  const io = { ...DEFAULT_IO, ...ioOverrides };
  const source = `${JSON.stringify(args.value, null, 2)}\n`;
  const directory = dirname(args.filePath);
  io.mkdirSync(directory, { recursive: true });
  if (args.expectedSource !== undefined &&
    (!io.existsSync(args.filePath) || io.readFileSync(args.filePath, 'utf8') !== args.expectedSource)) {
    throw new Error(args.changedMessage);
  }
  return writeDurableFile({ filePath: args.filePath, source,
    mode: args.expectedSource === undefined ? 'create' : 'replace', verificationMessage: args.verificationMessage }, io);
}

async function openJournalFile(path: string, flags: string, mode?: number): Promise<Pick<FileHandle, 'writeFile' | 'sync' | 'close'>> {
  return open(path, flags, mode);
}

export async function writeDurableJsonJournalAsync(args: {
  filePath: string;
  value: unknown;
  mode: 'create' | 'replace';
  verificationMessage?: string;
}, ioOverrides: Partial<{
  open: typeof openJournalFile;
  link: typeof link;
  readFile: (path: string, encoding: 'utf8') => Promise<string>;
  rename: typeof rename;
  rm: typeof rm;
}> = {}): Promise<string> {
  const io = { open: openJournalFile, link, readFile, rename, rm, ...ioOverrides };
  const source = `${JSON.stringify(args.value, null, 2)}\n`;
  const directory = dirname(args.filePath);
  const temporary = `${args.filePath}.${randomUUID()}.tmp`;
  const handle = await io.open(temporary, 'wx', 0o600);
  const errors: unknown[] = [];
  try {
    try { await handle.writeFile(source, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    if (args.mode === 'create') await io.link(temporary, args.filePath);
    else await io.rename(temporary, args.filePath);
  } catch (error) { errors.push(error); }
  const published = errors.length === 0;
  try { await io.rm(temporary, { force: true }); } catch (error) { errors.push(error); }
  if (published) {
    try {
      const parent = await io.open(directory, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    } catch (error) { errors.push(error); }
  }
  throwFileWriteErrors(errors);
  if (await io.readFile(args.filePath, 'utf8') !== source) {
    throw new Error(args.verificationMessage ?? `Journal persistence could not be verified: ${args.filePath}.`);
  }
  return source;
}
