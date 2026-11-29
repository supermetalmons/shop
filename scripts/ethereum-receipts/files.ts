import assert from 'node:assert/strict';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join, resolve, dirname, parse, basename } from 'node:path';
import { writeDurableJsonJournalAsync } from '../shared/durableJsonJournal.ts';
import { validateReceiptPlan, validateReceiptProof, type ReceiptPlan, type ReceiptChainProof } from './model.ts';

export function operationPaths(directory: string) {
  const root = resolve(directory);
  return { root, plan: join(root, 'plan.json'), chain: join(root, 'chain'), metadata: join(root, 'metadata'),
    authorization: join(root, 'chain/authorization.private.json'), transaction: join(root, 'chain/transaction.private.json'),
    submission: join(root, 'chain/submission.json'), proof: join(root, 'chain/proof.json'), observation: join(root, 'chain/observation.json'),
    metadataJournal: join(root, 'metadata/journal.json'), lock: join(root, '.lock'), final: join(root, 'final.json') };
}
export async function assertReceiptDirectory(directory: string): Promise<void> {
  const target = resolve(directory);
  for (let current = target; current !== parse(current).root; current = dirname(current)) {
    const entry = await lstat(current);
    assert.ok(entry.isDirectory() && !entry.isSymbolicLink(), 'Receipt operation paths cannot contain symlinks');
  }
  assert.equal((await lstat(target)).mode & 0o077, 0, 'Receipt operation directory must be private');
  for (const name of ['chain', 'metadata']) {
    try {
      const entry = await lstat(join(target, name));
      assert.ok(entry.isDirectory() && !entry.isSymbolicLink() && (entry.mode & 0o077) === 0, 'Receipt evidence directory must be private');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
export async function ensureReceiptDirectory(directory: string): Promise<void> {
  const target = resolve(directory);
  const parts: string[] = [];
  for (let current = target; current !== parse(current).root; current = dirname(current)) parts.unshift(current);
  for (const part of parts) {
    let entry;
    try { entry = await lstat(part); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(part, { mode: 0o700 });
      entry = await lstat(part);
    }
    assert.ok(entry.isDirectory() && !entry.isSymbolicLink(), 'Receipt operation paths cannot contain symlinks');
  }
  assert.equal((await lstat(target)).mode & 0o077, 0, 'Receipt operation directory must be private');
  for (const name of ['chain', 'metadata']) {
    await mkdir(join(target, name), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const entry = await lstat(join(target, name));
    assert.ok(entry.isDirectory() && !entry.isSymbolicLink() && (entry.mode & 0o077) === 0, 'Receipt evidence directory must be private');
  }
}
export async function readReceiptJson<T>(path: string): Promise<T | null> {
  try {
    const entry = await lstat(path);
    assert.ok(entry.isFile() && !entry.isSymbolicLink() && entry.size <= 32 * 1024 * 1024, 'Invalid receipt evidence file');
    const raw = await readFile(path, 'utf8');
    try { return JSON.parse(raw) as T; }
    catch { throw new Error(`Invalid receipt evidence JSON: ${basename(path)}`); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export async function receiptEvidenceExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
export async function saveReceiptJson(path: string, value: unknown, immutable = false): Promise<void> {
  await writeDurableJsonJournalAsync({ filePath: path, value, mode: immutable ? 'create' : 'replace' });
}
export async function readReceiptPlan(directory: string): Promise<ReceiptPlan> {
  await assertReceiptDirectory(directory);
  const plan = await readReceiptJson<ReceiptPlan>(operationPaths(directory).plan);
  assert.ok(plan, 'Prepare the receipt operation first');
  return validateReceiptPlan(plan);
}
export async function readReceiptProof(directory: string): Promise<ReceiptChainProof> {
  const proof = await readReceiptJson<ReceiptChainProof>(operationPaths(directory).proof);
  assert.ok(proof, 'Redemption has not been confirmed');
  return validateReceiptProof(proof, await readReceiptPlan(directory));
}
