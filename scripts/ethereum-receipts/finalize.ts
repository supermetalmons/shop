import assert from 'node:assert/strict';
import { lstat, open, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { assertReceiptDirectory, operationPaths, readReceiptJson, readReceiptPlan, readReceiptProof, saveReceiptJson } from './files.ts';
import { observeReceiptMetadata, readReceiptMetadataJournal, receiptMetadataChainGate, receiptMetadataPaths,
  requireReceiptMetadataPlan, verifyPublishedReceiptMetadata,
  type ReceiptMetadataApplication, type ReceiptMetadataDependencies, type ReceiptMetadataVerification,
  type ReceiptPublishedMetadata } from './metadata.ts';
import { RECEIPT_OBSERVATION_MS, receiptSha256, type ReceiptChainObservation, type ReceiptPlan } from './model.ts';

const retainedFiles = ['plan.json', 'chain/proof.json', 'final.json'] as const;
const removableFiles = [
  'chain/authorization.private.json', 'chain/transaction.private.json', 'chain/submission.json', 'chain/observation.json',
  'metadata/journal.json', 'metadata/application.json', 'metadata/progress.json', 'metadata/verification.json', 'metadata/observation.json',
] as const;
const allowedFiles = new Set<string>([...retainedFiles, ...removableFiles]);
type FileDigest = { path: string; bytes: number; sha256: string };
export type ReceiptFinalRecord = {
  version: 1; status: 'complete'; completedAt: string; planSha256: string; planFileSha256: string; proofFileSha256: string;
  metadataJournalSha256: string; registrationSha256: string; preset: { id: string; sha256: string; templateSha256: string };
  application: ReceiptMetadataApplication; metadataVerification: ReceiptMetadataVerification; chain: ReceiptChainObservation;
  receipts: ReceiptPublishedMetadata[];
  sentinels: { key: string; sha256: string; etag: string; httpMetadataSha256: string; customMetadataSha256: string }[];
  cleanup: { files: FileDigest[]; retained: string[] };
  recordSha256: string;
};
export type ReceiptFinalizeDependencies = ReceiptMetadataDependencies & {
  beforePrune?: () => Promise<void>;
  removeFile?: (path: string) => Promise<void>;
};

async function digestFile(directory: string, relative: string): Promise<FileDigest | null> {
  const path = join(directory, relative);
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 32 * 1024 * 1024, `Unsafe receipt evidence file: ${relative}`);
  const bytes = await readFile(path);
  assert.equal(bytes.length, info.size, `Receipt evidence changed while reading: ${relative}`);
  return { path: relative, bytes: bytes.length, sha256: receiptSha256(bytes) };
}

async function requireOwnedLock(directory: string): Promise<void> {
  const info = await lstat(directory);
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Unsafe receipt operation lock');
  const entries = await readdir(directory);
  assert.ok(entries.length === 1 && /^[a-f0-9-]{36}\.json$/.test(entries[0]), 'Unrecognized receipt operation lock');
  const marker = await lstat(join(directory, entries[0]));
  assert.ok(marker.isFile() && !marker.isSymbolicLink(), 'Unsafe receipt lock marker');
  const owner = JSON.parse(await readFile(join(directory, entries[0]), 'utf8')) as { id?: string; host?: string; pid?: number };
  assert.equal(`${owner.id}.json`, entries[0]);
  assert.equal(owner.host, hostname(), 'Another host owns the receipt operation');
  assert.equal(owner.pid, process.pid, 'Another process owns the receipt operation');
}

async function operationInventory(directory: string): Promise<FileDigest[]> {
  await assertReceiptDirectory(directory);
  const files: FileDigest[] = [];
  for (const entry of await readdir(directory)) {
    const path = join(directory, entry);
    const info = await lstat(path);
    assert.ok(!info.isSymbolicLink(), `Receipt cleanup rejects symlinks: ${entry}`);
    if (entry === '.lock') { await requireOwnedLock(path); continue; }
    if (info.isDirectory()) {
      assert.ok(entry === 'chain' || entry === 'metadata', `Unknown receipt operation directory: ${entry}`);
      for (const child of await readdir(path)) {
        const relative: string = `${entry}/${child}`;
        assert.ok(allowedFiles.has(relative), `Unknown receipt evidence: ${relative}`);
        files.push((await digestFile(directory, relative))!);
      }
    } else {
      assert.ok(allowedFiles.has(entry), `Unknown receipt evidence: ${entry}`);
      files.push((await digestFile(directory, entry))!);
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

function validateReceiptFinalRecord(record: ReceiptFinalRecord, plan: ReceiptPlan): ReceiptFinalRecord {
  const { recordSha256, ...body } = record;
  assert.equal(receiptSha256(JSON.stringify(body)), recordSha256, 'Receipt completion record changed');
  assert.equal(record.version, 1);
  assert.equal(record.status, 'complete');
  assert.equal(record.planSha256, plan.planSha256);
  assert.equal(record.metadataJournalSha256, plan.metadataJournalSha256);
  assert.match(record.planFileSha256, /^[a-f0-9]{64}$/);
  assert.match(record.proofFileSha256, /^[a-f0-9]{64}$/);
  assert.match(record.registrationSha256, /^[a-f0-9]{64}$/);
  assert.equal(record.application.complete, true);
  assert.equal(record.application.planSha256, plan.planSha256);
  assert.equal(record.application.journalSha256, plan.metadataJournalSha256);
  assert.equal(record.metadataVerification.complete, true);
  assert.equal(record.metadataVerification.planSha256, plan.planSha256);
  assert.equal(record.metadataVerification.journalSha256, plan.metadataJournalSha256);
  assert.ok(record.metadataVerification.elapsedSinceApplyMs! >= RECEIPT_OBSERVATION_MS, 'Receipt observation was incomplete');
  assert.equal(record.metadataVerification.schedulerIntervalMs, 300_000);
  for (const key of ['objectCount', 'storageVerified', 'cdnVerified', 'apiVerified', 'inventoryVerified', 'imagesVerified'] as const) {
    assert.equal(record.metadataVerification[key], plan.tokenIds.length);
  }
  assert.equal(record.metadataVerification.sentinelCount, record.sentinels.length);
  assert.equal(record.chain.finalized, true);
  assert.deepEqual(record.receipts.map(receipt => receipt.tokenId), plan.tokenIds);
  assert.deepEqual(record.receipts.map(receipt => receipt.receiptTokenId), plan.receiptIds);
  for (const receipt of record.receipts) {
    assert.equal(receipt.key, `111k/${receipt.receiptTokenId}.json`);
    for (const value of [receipt.beforeSha256, receipt.afterSha256]) assert.match(value, /^[a-f0-9]{64}$/);
    for (const value of [receipt.beforeEtag, receipt.afterEtag]) assert.match(value, /^"[a-f0-9]{32}"$/);
  }
  assert.deepEqual(record.cleanup.retained, [...retainedFiles]);
  assert.equal(new Set(record.cleanup.files.map(file => file.path)).size, record.cleanup.files.length);
  for (const file of record.cleanup.files) {
    assert.ok((removableFiles as readonly string[]).includes(file.path), 'Completion record includes an unsafe cleanup target');
    assert.ok(Number.isSafeInteger(file.bytes) && file.bytes >= 0);
    assert.match(file.sha256, /^[a-f0-9]{64}$/);
  }
  return record;
}

async function readFinalRecord(directory: string, plan: ReceiptPlan): Promise<ReceiptFinalRecord | null> {
  const record = await readReceiptJson<ReceiptFinalRecord>(operationPaths(directory).final);
  return record && validateReceiptFinalRecord(record, plan);
}

async function requireRetainedDigests(directory: string, record: ReceiptFinalRecord): Promise<void> {
  assert.equal((await digestFile(directory, 'plan.json'))?.sha256, record.planFileSha256, 'Retained receipt plan changed');
  assert.equal((await digestFile(directory, 'chain/proof.json'))?.sha256, record.proofFileSha256, 'Retained receipt proof changed');
}

export async function verifyFinalReceiptOperation(directory: string, dependencies: ReceiptMetadataDependencies = {}): Promise<{
  status: 'complete' | 'cleanup-pending'; pendingCleanupFiles: string[];
  record: ReceiptFinalRecord; observation: ReceiptChainObservation;
}> {
  const plan = await readReceiptPlan(directory);
  const record = await readFinalRecord(directory, plan);
  assert.ok(record, 'Receipt operation has not been finalized');
  await requireRetainedDigests(directory, record);
  const chain = await receiptMetadataChainGate(directory, plan, dependencies, true, false);
  assert.equal(record.application.transactionHash, chain.proof.transactionHash);
  await verifyPublishedReceiptMetadata(plan, record.receipts, chain, dependencies);
  const pendingCleanupFiles = await pendingCleanup(directory, record);
  return { status: pendingCleanupFiles.length ? 'cleanup-pending' : 'complete', pendingCleanupFiles,
    record, observation: chain.observation };
}

async function pendingCleanup(directory: string, record: ReceiptFinalRecord): Promise<string[]> {
  const frozen = new Map(record.cleanup.files.map(file => [file.path, file]));
  const current = await operationInventory(directory);
  await requireRetainedDigests(directory, record);
  assert.deepEqual(await readReceiptJson(operationPaths(directory).final), record, 'Receipt completion record changed during cleanup');
  const pending: string[] = [];
  for (const file of current) {
    if ((retainedFiles as readonly string[]).includes(file.path)) continue;
    assert.deepEqual(file, frozen.get(file.path), `Receipt evidence changed before cleanup: ${file.path}`);
    pending.push(file.path);
  }
  return pending;
}

async function prune(directory: string, record: ReceiptFinalRecord, dependencies: ReceiptFinalizeDependencies): Promise<number> {
  const requireUnchanged = () => pendingCleanup(directory, record);
  await requireUnchanged();
  await dependencies.beforePrune?.();
  await requireUnchanged();
  let count = 0;
  for (const file of record.cleanup.files) {
    await requireUnchanged();
    const existing = await digestFile(directory, file.path);
    if (existing === null) continue;
    assert.deepEqual(existing, file, `Receipt evidence changed during cleanup: ${file.path}`);
    await (dependencies.removeFile ?? unlink)(join(directory, file.path));
    count++;
  }
  const remaining = await operationInventory(directory);
  assert.deepEqual(remaining.map(file => file.path).sort(), [...retainedFiles].sort(), 'Receipt cleanup left unexpected evidence');
  await requireRetainedDigests(directory, record);
  try { await rmdir(operationPaths(directory).metadata); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  for (const folder of [directory, operationPaths(directory).chain]) {
    const handle = await open(folder, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  return count;
}

export async function finalizeReceiptOperation(directory: string, dependencies: ReceiptFinalizeDependencies = {}): Promise<{
  status: 'complete'; recordSha256: string; prunedFiles: number; retainedFiles: string[];
}> {
  const plan = await readReceiptPlan(directory);
  let record = await readFinalRecord(directory, plan);
  if (record) {
    await verifyFinalReceiptOperation(directory, dependencies);
  } else {
    await operationInventory(directory);
    const journal = await readReceiptMetadataJournal(directory);
    requireReceiptMetadataPlan(journal, plan);
    const observation = await observeReceiptMetadata(directory, dependencies);
    const chain = await receiptMetadataChainGate(directory, plan, dependencies, true, false);
    const proof = await readReceiptProof(directory);
    assert.deepEqual(proof, chain.proof, 'Immutable receipt proof changed');
    const application = await readReceiptJson<ReceiptMetadataApplication>(receiptMetadataPaths(directory).application);
    assert.ok(application?.complete, 'Receipt publication is incomplete');
    const inventory = await operationInventory(directory);
    const body = { version: 1 as const, status: 'complete' as const,
      completedAt: new Date((dependencies.now ?? Date.now)()).toISOString(), planSha256: plan.planSha256,
      planFileSha256: inventory.find(file => file.path === 'plan.json')!.sha256,
      proofFileSha256: inventory.find(file => file.path === 'chain/proof.json')!.sha256,
      metadataJournalSha256: journal.journalSha256, registrationSha256: receiptSha256(JSON.stringify(journal.registration)),
      preset: journal.preset, application, metadataVerification: observation, chain: chain.observation,
      receipts: journal.objects.map(object => ({ tokenId: object.tokenId, receiptTokenId: object.receiptTokenId,
        key: object.before.key, beforeSha256: object.before.sha256, beforeEtag: object.before.etag,
        afterSha256: object.afterSha256, afterEtag: object.afterEtag,
        httpMetadata: object.before.httpMetadata, customMetadata: object.afterCustomMetadata })),
      sentinels: journal.sentinels.map(object => ({ key: object.key, sha256: object.sha256, etag: object.etag,
        httpMetadataSha256: receiptSha256(JSON.stringify(object.httpMetadata)), customMetadataSha256: receiptSha256(JSON.stringify(object.customMetadata)) })),
      cleanup: { files: inventory.filter(file => (removableFiles as readonly string[]).includes(file.path)), retained: [...retainedFiles] } };
    record = { ...body, recordSha256: receiptSha256(JSON.stringify(body)) };
    validateReceiptFinalRecord(record, plan);
    await saveReceiptJson(operationPaths(directory).final, record, true);
    assert.deepEqual(await readFinalRecord(directory, plan), record, 'Durable receipt completion record could not be verified');
  }
  const prunedFiles = await prune(directory, record, dependencies);
  return { status: 'complete', recordSha256: record.recordSha256, prunedFiles, retainedFiles: [...retainedFiles] };
}
