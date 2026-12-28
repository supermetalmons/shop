import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const DEFAULT_IO = { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync };
export type DurableFileIo = typeof DEFAULT_IO;

export function syncDirectory(directory: string, ioOverrides: Partial<DurableFileIo> = {}): void {
  const io = { ...DEFAULT_IO, ...ioOverrides };
  const parent = io.openSync(directory, 'r');
  try { io.fsyncSync(parent); } finally { io.closeSync(parent); }
}

export function syncParentDirectory(filePath: string, ioOverrides: Partial<DurableFileIo> = {}): void {
  syncDirectory(dirname(filePath), ioOverrides);
}

export function throwFileWriteErrors(errors: unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Multiple errors while writing the file.');
}

export function writeDurableFile(args: {
  filePath: string;
  source: string;
  mode: 'create' | 'replace';
  permissions?: number;
  verificationMessage: string;
}, ioOverrides: Partial<DurableFileIo> = {}): string {
  const io = { ...DEFAULT_IO, ...ioOverrides };
  const temporary = `${args.filePath}.${randomUUID()}.tmp`;
  const descriptor = io.openSync(temporary, 'wx', args.permissions ?? 0o600);
  const errors: unknown[] = [];
  try {
    try { io.writeFileSync(descriptor, args.source, 'utf8'); io.fsyncSync(descriptor); } finally { io.closeSync(descriptor); }
    if (args.mode === 'create') io.linkSync(temporary, args.filePath);
    else io.renameSync(temporary, args.filePath);
  } catch (error) { errors.push(error); }
  const published = errors.length === 0;
  try { io.rmSync(temporary, { force: true }); } catch (error) { errors.push(error); }
  if (published) {
    try { syncParentDirectory(args.filePath, io); } catch (error) { errors.push(error); }
  }
  throwFileWriteErrors(errors);
  if (io.readFileSync(args.filePath, 'utf8') !== args.source) throw new Error(args.verificationMessage);
  return args.source;
}
