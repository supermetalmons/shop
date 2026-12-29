import assert from 'node:assert/strict';
import { join } from 'node:path';
import { bundledRevealOrigin } from '../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import { readRenderManifestBytes, validateRenderManifest } from '../111k-receipts/render.mjs';
import { parseEthereumRevealDeployment } from '../../shared/ethereum/revealDeployment.ts';
import { isEthereumMetadataImage } from '../../shared/ethereum/metadataImage.ts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { createAsyncD1MaintenanceQuery } from '../shared/asyncD1MaintenanceQuery.ts';
import { loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { verifyReceiptChain } from './chain.ts';
import { assertReceiptDirectory, ensureReceiptDirectory, operationPaths, readReceiptJson, readReceiptPlan, saveReceiptJson } from './files.ts';
import { RECEIPT_COLLECTION, RECEIPT_CONFIRMATIONS, RECEIPT_OBSERVATION_MS, parseReceiptTokenIds, receiptTokenIds,
  requireReceiptAddress, requireReceiptScope, validateReceiptProof,
  type ReceiptChainVerification, type ReceiptCollectionScope, type ReceiptImage, type ReceiptPlan } from './model.ts';
import { createReceiptMetadataStorage, readReceiptResource, receiptEtag, receiptSha256, RECEIPT_JSON_CONTENT_TYPE,
  RECEIPT_METADATA_MAX_BYTES, type ReceiptMetadataHeaders, type ReceiptMetadataObject, type ReceiptMetadataStorage } from './metadataStorage.ts';

const api = 'https://api.mons.shop/ethereum/111k';
const origin = 'https://mons.shop';
type Registration = Record<string, unknown>;
export type ReceiptMetadataPatch = {
  tokenId: string; receiptTokenId: string; image: ReceiptImage; before: ReceiptMetadataObject;
  afterJson: string; afterSha256: string; afterEtag: string; afterCustomMetadata: Record<string, string>;
};
export type ReceiptMetadataJournal = {
  version: 1; preparedAt: string; scope: ReceiptCollectionScope; registration: Registration;
  holder: string; tokenIds: string[]; receiptIds: string[]; imageManifestSha256: string;
  preset: { id: string; sha256: string; templateSha256: string };
  objects: ReceiptMetadataPatch[]; sentinels: ReceiptMetadataObject[]; journalSha256: string;
};
export type ReceiptMetadataApplication = {
  version: 1; complete: true; appliedAt: string; planSha256: string; journalSha256: string;
  transactionHash: string; objectCount: number;
};
export type ReceiptMetadataVerification = {
  version: 1; complete: true; verifiedAt: string; planSha256: string; journalSha256: string;
  transactionHash: string; registryRevision: number; objectCount: number; storageVerified: number;
  cdnVerified: number; apiVerified: number; inventoryVerified: number; imagesVerified: number;
  sentinelCount: number; chain: ReceiptChainVerification['observation'];
  elapsedSinceApplyMs?: number; schedulerIntervalMs?: number;
};
export type ReceiptMetadataDependencies = {
  storage?: ReceiptMetadataStorage;
  query?: (sql: string) => Promise<Registration[]>;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  verifyChain?: (directory: string, options?: { requireFinalized?: boolean; writeObservation?: boolean }) => Promise<ReceiptChainVerification>;
  onProgress?: (progress: { receiptTokenId: string; status: 'updated' | 'unchanged'; completed: number; total: number }) => void;
};
export type ReceiptMetadataPrepareInput = {
  directory: string; renderManifestPath: string; deploymentId: 'mainnet-v1'; tokenIds: string[]; holder: string;
  renderManifestBytes?: Uint8Array;
};
type Resources = { storage: ReceiptMetadataStorage; query: NonNullable<ReceiptMetadataDependencies['query']> };

export function receiptMetadataPaths(directory: string) {
  const parent = operationPaths(directory).metadata;
  return { journal: join(parent, 'journal.json'), application: join(parent, 'application.json'), progress: join(parent, 'progress.json'),
    verification: join(parent, 'verification.json'), observation: join(parent, 'observation.json'), lock: join(parent, '.lock') };
}

function jsonRecord(value: unknown, message: string): Record<string, unknown> {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), message);
  return value as Record<string, unknown>;
}

function publicReceiptMetadata(value: Record<string, unknown>): Record<string, unknown> {
  assert.equal(typeof value.name, 'string');
  assert.ok(isEthereumMetadataImage(value.image));
  const ratio = value.aspectRatio as { width?: unknown; height?: unknown } | undefined;
  return { name: value.name, image: value.image,
    ...(value.readyToHatch === true ? { readyToHatch: true } : {}),
    ...(typeof value.category === 'string' && ['egg', 'painting', 'video', '3d', 'animated'].includes(value.category)
      ? { category: value.category } : {}),
    ...(value.revealStatus === 'unrevealed' || value.revealStatus === 'revealed' ? { revealStatus: value.revealStatus } : {}),
    ...(typeof value.animation_url === 'string' && /^https:\/\//i.test(value.animation_url) && isEthereumMetadataImage(value.animation_url)
      ? { animation_url: value.animation_url } : {}),
    ...(ratio && typeof ratio.width === 'number' && Number.isFinite(ratio.width) && ratio.width > 0 &&
      typeof ratio.height === 'number' && Number.isFinite(ratio.height) && ratio.height > 0
      ? { aspectRatio: { width: ratio.width, height: ratio.height } } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(Array.isArray(value.attributes) ? { attributes: value.attributes } : {}) };
}

function scopeFromRegistration(registration: Registration): ReceiptCollectionScope {
  const deployment = parseEthereumRevealDeployment(registration);
  const scope: ReceiptCollectionScope = { chainId: deployment.chainId as 1, deploymentId: deployment.deploymentId as 'mainnet-v1',
    contractAddress: deployment.contractAddress, metadataBaseUri: deployment.metadataBaseUri,
    registryRevision: deployment.revision, catalogRevision: deployment.catalogRevision ?? 0 };
  requireReceiptScope(scope);
  assert.equal(deployment.dropId, '111k');
  assert.equal(deployment.state, 'active', 'Receipt metadata requires an active deployment');
  assert.equal(deployment.retiredAtMs ?? null, null, 'Retired metadata cannot be changed');
  assert.equal(deployment.catalogUpdateId ?? null, null, 'A catalog update is already running');
  assert.equal(deployment.lastError, null, 'Resolve deployment errors before receipt publication');
  return scope;
}

async function registration(query: Resources['query']): Promise<Registration> {
  const rows = await query("SELECT * FROM ethereum_reveal_deployments WHERE deployment_id='mainnet-v1'");
  assert.equal(rows.length, 1, 'Mainnet receipt deployment is not registered');
  scopeFromRegistration(rows[0]);
  return rows[0];
}

export function requireStableReceiptRegistration(current: Registration, frozen: Registration): void {
  scopeFromRegistration(current);
  scopeFromRegistration(frozen);
  const { updated_at_ms: currentHeartbeat, ...currentFields } = current;
  const { updated_at_ms: frozenHeartbeat, ...frozenFields } = frozen;
  assert.ok(Number.isSafeInteger(currentHeartbeat) && Number.isSafeInteger(frozenHeartbeat));
  const addedIn0041 = ['effective_package_sha256', 'origin_manifest_sha256', 'origin_collection_blocks_sha256'];
  if (currentFields.effective_package_sha256 === null && addedIn0041.every(key => !Object.hasOwn(frozenFields, key))) {
    const origin = bundledRevealOrigin(String(frozenFields.catalog_version));
    if (origin) Object.assign(frozenFields, {
      effective_package_sha256: null, origin_manifest_sha256: origin.manifestSha256,
      origin_collection_blocks_sha256: origin.collectionBlocksSha256,
    });
  }
  assert.deepEqual(currentFields, frozenFields, 'Receipt deployment identity or revision changed');
}

async function requireRegistration(journal: ReceiptMetadataJournal, resources: Resources): Promise<void> {
  requireStableReceiptRegistration(await registration(resources.query), journal.registration);
}

async function publicJson(url: string, dependencies: ReceiptMetadataDependencies): Promise<{ body: string; value: Record<string, unknown> }> {
  const result = await readReceiptResource(url, { ...dependencies, maximumBytes: RECEIPT_METADATA_MAX_BYTES,
    headers: { Origin: origin, Accept: 'application/json' } });
  assert.equal(result.headers.get('content-type'), RECEIPT_JSON_CONTENT_TYPE, 'Unexpected receipt JSON content type');
  assert.equal(result.headers.get('cache-control'), 'no-store', 'Receipt metadata must bypass caching');
  assert.notEqual(result.headers.get('cf-cache-status'), 'HIT', 'Receipt metadata was served from stale cache');
  assert.ok(['*', origin].includes(result.headers.get('access-control-allow-origin') ?? ''), 'Invalid receipt metadata CORS');
  const body = new TextDecoder('utf-8', { fatal: true }).decode(result.bytes);
  return { body, value: jsonRecord(JSON.parse(body), 'Invalid public receipt JSON') };
}

function queryFor(scope: ReceiptCollectionScope, extra: Record<string, string> = {}): string {
  return new URLSearchParams({ chainId: String(scope.chainId), contractAddress: scope.contractAddress, ...extra }).toString();
}

function requirePublicIdentity(value: Record<string, unknown>, scope: ReceiptCollectionScope): void {
  assert.equal(value.deploymentId, scope.deploymentId);
  assert.equal(value.dropId, '111k');
  assert.equal(value.chainId, scope.chainId);
  assert.equal(value.contractAddress, scope.contractAddress);
  assert.equal(value.catalogRevision, scope.catalogRevision);
}

async function publicScope(scope: ReceiptCollectionScope, dependencies: ReceiptMetadataDependencies): Promise<void> {
  const result = await publicJson(`${api}/config?${queryFor(scope)}`, dependencies);
  requirePublicIdentity(result.value, scope);
  assert.equal(result.value.metadataBaseUri, scope.metadataBaseUri);
}

export async function verifyReceiptImage(image: ReceiptImage, dependencies: ReceiptMetadataDependencies = {}): Promise<void> {
  assert.equal(image.imageUrl, `https://cdn.lil.org/nft/111k/receipts/${image.tokenId}.png`);
  assert.equal(image.width, 2000);
  assert.equal(image.height, 2000);
  const result = await readReceiptResource(image.imageUrl, { ...dependencies, maximumBytes: 16 * 1024 * 1024 });
  assert.equal(result.headers.get('content-type')?.split(';', 1)[0], 'image/png', 'Receipt image must be a PNG');
  const bytes = result.bytes;
  assert.ok(bytes.length >= 45, 'Receipt PNG is truncated');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Invalid receipt PNG signature');
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR', 'Invalid receipt PNG header');
  assert.equal(bytes.readUInt32BE(16), 2000, 'Receipt PNG width must be 2000');
  assert.equal(bytes.readUInt32BE(20), 2000, 'Receipt PNG height must be 2000');
  assert.equal(bytes.subarray(-12).toString('hex'), '0000000049454e44ae426082', 'Receipt PNG is incomplete');
  assert.equal(receiptSha256(bytes), image.outputSha256, 'Published receipt image differs from the rendered image');
}

export function patchReceiptMetadata(body: string, image: ReceiptImage): string {
  const before = jsonRecord(JSON.parse(body), 'Invalid receipt metadata');
  assert.equal(before.name, `Receipt #${image.tokenId}`, 'Receipt metadata identity mismatch');
  assert.equal(typeof before.description, 'string');
  assert.equal(typeof before.image, 'string');
  assert.ok(Array.isArray(before.attributes) && before.attributes.some(trait => trait && typeof trait === 'object' &&
    'trait_type' in trait && trait.trait_type === 'type' && 'value' in trait && trait.value === 'receipt'), 'Missing receipt type trait');
  const ratio = jsonRecord(before.aspectRatio, 'Missing receipt aspect ratio');
  assert.ok(typeof ratio.width === 'number' && ratio.width > 0 && typeof ratio.height === 'number' && ratio.height > 0);
  const imagePattern = /("image"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
  const ratioPattern = /("aspectRatio"\s*:\s*)\{[^{}]*\}/g;
  assert.equal([...body.matchAll(imagePattern)].length, 1, 'Receipt image field must be unambiguous');
  assert.equal([...body.matchAll(ratioPattern)].length, 1, 'Receipt aspect ratio field must be unambiguous');
  const after = body.replace(imagePattern, (_, prefix) => prefix + JSON.stringify(image.imageUrl))
    .replace(ratioPattern, (_, prefix) => prefix + JSON.stringify({ width: 1, height: 1 }));
  assert.deepEqual(JSON.parse(after), { ...before, image: image.imageUrl, aspectRatio: { width: 1, height: 1 } });
  return after;
}

function sentinelKeys(tokenIds: string[], receiptIds: string[]): string[] {
  const selected = new Set(receiptIds);
  const candidates = [Number(receiptIds[0]) - 1, Number(receiptIds.at(-1)) + 1]
    .filter(id => id > 1_000_000 && id <= 1_111_111 && !selected.has(String(id)));
  return [...tokenIds.map(id => `111k/${id}.json`), ...candidates.map(id => `111k/${id}.json`), '111k/2000001.json', '111k/collection.json'];
}

function requireObjectDigest(object: ReceiptMetadataObject): void {
  assert.equal(receiptSha256(object.body), object.sha256, 'Metadata object digest mismatch');
  assert.equal(receiptEtag(object.body), object.etag, 'Metadata object ETag mismatch');
  if (object.customMetadata.sha256 !== undefined) assert.equal(object.customMetadata.sha256, object.sha256, 'Stored metadata digest mismatch');
  assert.equal(object.httpMetadata.contentType, RECEIPT_JSON_CONTENT_TYPE);
  assert.equal(object.httpMetadata.cacheControl, 'no-store');
}

function validateReceiptMetadataJournal(journal: ReceiptMetadataJournal): ReceiptMetadataJournal {
  const { journalSha256, ...body } = journal;
  assert.equal(receiptSha256(JSON.stringify(body)), journalSha256, 'Receipt metadata journal changed');
  assert.equal(journal.version, 1);
  assert.deepEqual(scopeFromRegistration(journal.registration), journal.scope);
  assert.equal(requireReceiptAddress(journal.holder), journal.holder);
  assert.deepEqual(parseReceiptTokenIds(journal.tokenIds), journal.tokenIds);
  assert.deepEqual(receiptTokenIds(journal.tokenIds), journal.receiptIds);
  assert.match(journal.imageManifestSha256, /^[a-f0-9]{64}$/);
  assert.equal(journal.objects.length, journal.tokenIds.length);
  for (const [index, object] of journal.objects.entries()) {
    assert.equal(object.tokenId, journal.tokenIds[index]);
    assert.equal(object.receiptTokenId, journal.receiptIds[index]);
    assert.equal(object.image.tokenId, object.tokenId);
    assert.equal(object.image.receiptTokenId, object.receiptTokenId);
    assert.equal(object.before.key, `111k/${object.receiptTokenId}.json`);
    requireObjectDigest(object.before);
    assert.equal(object.afterJson, patchReceiptMetadata(object.before.body, object.image));
    assert.equal(object.afterSha256, receiptSha256(object.afterJson));
    assert.equal(object.afterEtag, receiptEtag(object.afterJson));
    assert.deepEqual(object.afterCustomMetadata, { ...object.before.customMetadata, sha256: object.afterSha256 });
  }
  assert.deepEqual(journal.sentinels.map(object => object.key), sentinelKeys(journal.tokenIds, journal.receiptIds));
  journal.sentinels.forEach(requireObjectDigest);
  return journal;
}

export async function readReceiptMetadataJournal(directory: string): Promise<ReceiptMetadataJournal> {
  const journal = await readReceiptJson<ReceiptMetadataJournal>(receiptMetadataPaths(directory).journal);
  assert.ok(journal, 'Prepare receipt metadata before continuing');
  return validateReceiptMetadataJournal(journal);
}

export function requireReceiptMetadataPlan(journal: ReceiptMetadataJournal, plan: ReceiptPlan): void {
  assert.equal(journal.journalSha256, plan.metadataJournalSha256, 'Receipt plan references different metadata');
  assert.equal(journal.imageManifestSha256, plan.imageManifestSha256);
  assert.deepEqual(journal.scope, plan.scope);
  assert.equal(journal.holder, plan.holder);
  assert.deepEqual(journal.tokenIds, plan.tokenIds);
  assert.deepEqual(journal.receiptIds, plan.receiptIds);
  assert.deepEqual(journal.objects.map(object => object.image), plan.images);
}

function receiptMetadataState(patch: ReceiptMetadataPatch, current: ReceiptMetadataObject): 'source' | 'target' {
  requireObjectDigest(current);
  assert.equal(current.key, patch.before.key);
  assert.deepEqual(current.httpMetadata, patch.before.httpMetadata, 'Receipt metadata HTTP headers changed');
  if (current.body === patch.afterJson) {
    assert.equal(current.etag, patch.afterEtag);
    assert.deepEqual(current.customMetadata, patch.afterCustomMetadata, 'Receipt custom metadata changed');
    return 'target';
  }
  assert.deepEqual(current, patch.before, 'Receipt metadata conflicts with the frozen source and target');
  return 'source';
}

async function verifySentinels(journal: ReceiptMetadataJournal, resources: Resources, dependencies: ReceiptMetadataDependencies): Promise<void> {
  for (const sentinel of journal.sentinels) {
    assert.deepEqual(await resources.storage.get(sentinel.key), sentinel, `Unrelated metadata changed: ${sentinel.key}`);
    assert.equal((await publicJson(`https://cdn.mons.shop/${sentinel.key}`, dependencies)).body, sentinel.body,
      `Unrelated CDN metadata changed: ${sentinel.key}`);
  }
}

async function session<T>(directory: string, dependencies: ReceiptMetadataDependencies, work: (resources: Resources) => Promise<T>, prepare = false): Promise<T> {
  if (prepare) await ensureReceiptDirectory(directory);
  else await assertReceiptDirectory(directory);
  assert.equal(await readReceiptJson(operationPaths(directory).final), null, 'Receipt operation is already finalized');
  return withMetadataLock(receiptMetadataPaths(directory).lock, async () => {
    if (!dependencies.query) loadD1Credentials();
    const resources: Resources = { storage: dependencies.storage ?? await createReceiptMetadataStorage(dependencies),
      query: dependencies.query ?? createAsyncD1MaintenanceQuery('ops') };
    try { return await work(resources); }
    finally { resources.storage.close(); }
  });
}

export async function prepareReceiptMetadata(input: ReceiptMetadataPrepareInput, dependencies: ReceiptMetadataDependencies = {}): Promise<{
  journalSha256: string; scope: ReceiptCollectionScope;
}> {
  assert.equal(input.deploymentId, RECEIPT_COLLECTION.deploymentId);
  const selected = parseReceiptTokenIds(input.tokenIds);
  const holder = requireReceiptAddress(input.holder);
  const manifestBytes = input.renderManifestBytes === undefined
    ? readRenderManifestBytes(input.renderManifestPath, 2 * 1024 * 1024) : Buffer.from(input.renderManifestBytes);
  assert.ok(manifestBytes.length <= 2 * 1024 * 1024, 'Receipt rendering manifest is too large');
  const manifest = validateRenderManifest(JSON.parse(manifestBytes.toString('utf8')));
  const images = selected.map(id => {
    const image = manifest.images.find((item: ReceiptImage) => item.tokenId === id);
    assert.ok(image, `Rendering manifest is missing artwork ${id}`);
    return image as ReceiptImage;
  });
  const manifestSha256 = receiptSha256(manifestBytes);
  return session(input.directory, dependencies, async resources => {
    const existing = await readReceiptJson<ReceiptMetadataJournal>(receiptMetadataPaths(input.directory).journal);
    if (existing) {
      validateReceiptMetadataJournal(existing);
      assert.deepEqual(existing.tokenIds, selected, 'Resume the original receipt selection');
      assert.equal(existing.holder, holder);
      assert.equal(existing.imageManifestSha256, manifestSha256, 'Resume with the original rendering manifest');
      assert.deepEqual(existing.objects.map(object => object.image), images);
      await requireRegistration(existing, resources);
      await publicScope(existing.scope, dependencies);
      for (const object of existing.objects) {
        receiptMetadataState(object, await resources.storage.get(object.before.key));
        await verifyReceiptImage(object.image, dependencies);
      }
      await verifySentinels(existing, resources, dependencies);
      return { journalSha256: existing.journalSha256, scope: existing.scope };
    }
    const row = await registration(resources.query);
    const scope = scopeFromRegistration(row);
    if (manifest.collection.catalogRevision !== undefined) assert.equal(manifest.collection.catalogRevision, scope.catalogRevision,
      'Rendering manifest belongs to a different catalog revision');
    await publicScope(scope, dependencies);
    const receipts = receiptTokenIds(selected);
    const sentinels: ReceiptMetadataObject[] = [];
    for (const key of sentinelKeys(selected, receipts)) sentinels.push(await resources.storage.get(key));
    for (const image of images) {
      const original = sentinels.find(object => object.key === `111k/${image.tokenId}.json`)!;
      assert.equal(original.sha256, image.metadataSha256, 'Original artwork metadata changed after rendering');
    }
    const objects: ReceiptMetadataPatch[] = [];
    for (const image of images) {
      await verifyReceiptImage(image, dependencies);
      const before = await resources.storage.get(`111k/${image.receiptTokenId}.json`);
      requireObjectDigest(before);
      assert.equal((await publicJson(`${scope.metadataBaseUri}${image.receiptTokenId}.json`, dependencies)).body, before.body);
      const afterJson = patchReceiptMetadata(before.body, image);
      const afterSha256 = receiptSha256(afterJson);
      objects.push({ tokenId: image.tokenId, receiptTokenId: image.receiptTokenId, image, before,
        afterJson, afterSha256, afterEtag: receiptEtag(afterJson), afterCustomMetadata: { ...before.customMetadata, sha256: afterSha256 } });
    }
    const body = { version: 1 as const, preparedAt: new Date((dependencies.now ?? Date.now)()).toISOString(), scope, registration: row,
      holder, tokenIds: selected, receiptIds: receipts, imageManifestSha256: manifestSha256, preset: manifest.preset, objects, sentinels };
    const journal: ReceiptMetadataJournal = { ...body, journalSha256: receiptSha256(JSON.stringify(body)) };
    validateReceiptMetadataJournal(journal);
    await requireRegistration(journal, resources);
    await verifySentinels(journal, resources, dependencies);
    await saveReceiptJson(receiptMetadataPaths(input.directory).journal, journal, true);
    return { journalSha256: journal.journalSha256, scope };
  }, true);
}

export async function receiptMetadataChainGate(directory: string, plan: ReceiptPlan, dependencies: ReceiptMetadataDependencies = {},
  requireFinalized = false, writeObservation = true): Promise<ReceiptChainVerification> {
  const checked = await (dependencies.verifyChain ?? verifyReceiptChain)(directory, { requireFinalized, writeObservation });
  validateReceiptProof(checked.proof, plan);
  assert.ok(checked.observation.confirmations >= RECEIPT_CONFIRMATIONS, 'Receipt redemption is not canonically confirmed');
  assert.deepEqual(checked.observation.currentOwners.map(item => item.tokenId), plan.receiptIds);
  for (const item of checked.observation.currentOwners) assert.equal(requireReceiptAddress(item.owner), item.owner);
  if (requireFinalized) {
    assert.equal(checked.observation.finalized, true, 'Receipt redemption is not finalized');
    assert.ok(checked.observation.finalizedBlockNumber! >= checked.proof.receiptBlockNumber);
    assert.match(checked.observation.finalizedBlockHash!, /^0x[a-f0-9]{64}$/);
  }
  return checked;
}

export async function preflightPreparedReceiptMetadata(directory: string, dependencies: ReceiptMetadataDependencies = {}): Promise<void> {
  const plan = await readReceiptPlan(directory);
  const journal = await readReceiptMetadataJournal(directory);
  requireReceiptMetadataPlan(journal, plan);
  assert.equal(await readReceiptJson(operationPaths(directory).final), null, 'Receipt operation is already finalized');
  if (!dependencies.query) loadD1Credentials();
  const resources: Resources = { storage: dependencies.storage ?? await createReceiptMetadataStorage(dependencies),
    query: dependencies.query ?? createAsyncD1MaintenanceQuery('ops') };
  try {
    await requireRegistration(journal, resources);
    await publicScope(journal.scope, dependencies);
    for (const object of journal.objects) {
      const state = receiptMetadataState(object, await resources.storage.get(object.before.key));
      assert.ok(state === 'source' || object.before.body === object.afterJson, 'Receipt metadata changed before redemption');
      await verifyReceiptImage(object.image, dependencies);
    }
    await verifySentinels(journal, resources, dependencies);
    await requireRegistration(journal, resources);
  } finally { resources.storage.close(); }
}

export async function applyReceiptMetadata(directory: string, dependencies: ReceiptMetadataDependencies = {}): Promise<ReceiptMetadataApplication> {
  const plan = await readReceiptPlan(directory);
  const journal = await readReceiptMetadataJournal(directory);
  requireReceiptMetadataPlan(journal, plan);
  return session(directory, dependencies, async resources => {
    await requireRegistration(journal, resources);
    await publicScope(journal.scope, dependencies);
    await verifySentinels(journal, resources, dependencies);
    const chain = await receiptMetadataChainGate(directory, plan, dependencies);
    for (const object of journal.objects) {
      await verifyReceiptImage(object.image, dependencies);
      receiptMetadataState(object, await resources.storage.get(object.before.key));
    }
    const completed: string[] = [];
    let resetApplication = false;
    for (const object of journal.objects) {
      await requireRegistration(journal, resources);
      const state = receiptMetadataState(object, await resources.storage.get(object.before.key));
      if (state === 'source') {
        if (!resetApplication) {
          const paths = receiptMetadataPaths(directory);
          for (const path of [paths.application, paths.verification, paths.observation]) await saveReceiptJson(path, null);
          resetApplication = true;
        }
        try {
          await resources.storage.put({ key: object.before.key, body: object.afterJson, expectedEtag: object.before.etag,
            httpMetadata: object.before.httpMetadata, customMetadata: object.afterCustomMetadata });
        } catch (error) {
          if (receiptMetadataState(object, await resources.storage.get(object.before.key)) !== 'target') throw error;
        }
      }
      assert.equal(receiptMetadataState(object, await resources.storage.get(object.before.key)), 'target');
      completed.push(object.receiptTokenId);
      await saveReceiptJson(receiptMetadataPaths(directory).progress, { version: 1, planSha256: plan.planSha256,
        journalSha256: journal.journalSha256, updatedAt: new Date((dependencies.now ?? Date.now)()).toISOString(), completed });
      dependencies.onProgress?.({ receiptTokenId: object.receiptTokenId, status: state === 'source' ? 'updated' : 'unchanged',
        completed: completed.length, total: journal.objects.length });
    }
    await requireRegistration(journal, resources);
    await verifySentinels(journal, resources, dependencies);
    await receiptMetadataChainGate(directory, plan, dependencies);
    const existing = await readReceiptJson<ReceiptMetadataApplication>(receiptMetadataPaths(directory).application);
    if (existing) {
      assert.equal(existing.journalSha256, journal.journalSha256);
      assert.equal(existing.planSha256, plan.planSha256);
      assert.equal(existing.transactionHash, chain.proof.transactionHash);
      return existing;
    }
    const application: ReceiptMetadataApplication = { version: 1, complete: true,
      appliedAt: new Date((dependencies.now ?? Date.now)()).toISOString(), planSha256: plan.planSha256,
      journalSha256: journal.journalSha256, transactionHash: chain.proof.transactionHash, objectCount: journal.objects.length };
    await saveReceiptJson(receiptMetadataPaths(directory).application, application);
    return application;
  });
}

async function verifyReceiptInventory(scope: ReceiptCollectionScope,
  metadata: Map<string, { tokenId: string; value: Record<string, unknown> }>, chain: ReceiptChainVerification,
  dependencies: ReceiptMetadataDependencies): Promise<void> {
  const groups = new Map<string, string[]>();
  for (const item of chain.observation.currentOwners) groups.set(item.owner, [...(groups.get(item.owner) ?? []), item.tokenId]);
  for (const [owner, ids] of groups) {
    const result = await publicJson(`${api}/inventory?${queryFor(scope, { owner, expectedTokenIds: ids.join(',') })}`, dependencies);
    requirePublicIdentity(result.value, scope);
    assert.ok(Array.isArray(result.value.items), 'Invalid receipt inventory response');
    for (const id of ids) {
      const matches: Record<string, unknown>[] = (result.value.items as Record<string, unknown>[]).filter(item => item.tokenId === id);
      assert.equal(matches.length, 1, `Receipt is absent or duplicated in inventory: ${id}`);
      const item = matches[0];
      const expected = metadata.get(id)!;
      assert.equal(item.owner, owner);
      assert.equal(item.kind, 'artwork_receipt');
      assert.equal(item.displayId, Number(expected.tokenId));
      const { owner: _owner, kind: _kind, displayId: _displayId, tokenId: _tokenId, id: _id,
        chainId: _chainId, contractAddress: _contractAddress, ...value } = item;
      assert.deepEqual(value, publicReceiptMetadata(expected.value), 'Public receipt inventory metadata differs from the journal');
    }
  }
}

async function verify(directory: string, observe: boolean, dependencies: ReceiptMetadataDependencies): Promise<ReceiptMetadataVerification> {
  const plan = await readReceiptPlan(directory);
  const journal = await readReceiptMetadataJournal(directory);
  requireReceiptMetadataPlan(journal, plan);
  return session(directory, dependencies, async resources => {
    const application = await readReceiptJson<ReceiptMetadataApplication>(receiptMetadataPaths(directory).application);
    assert.ok(application?.complete, 'Receipt metadata application is incomplete');
    assert.equal(application.planSha256, plan.planSha256);
    assert.equal(application.journalSha256, journal.journalSha256);
    const elapsed = (dependencies.now ?? Date.now)() - Date.parse(application.appliedAt);
    if (observe) assert.ok(elapsed >= RECEIPT_OBSERVATION_MS, 'Wait for a complete receipt metadata scheduler interval');
    await requireRegistration(journal, resources);
    await publicScope(journal.scope, dependencies);
    const chain = await receiptMetadataChainGate(directory, plan, dependencies);
    assert.equal(application.transactionHash, chain.proof.transactionHash);
    for (const object of journal.objects) {
      assert.equal(receiptMetadataState(object, await resources.storage.get(object.before.key)), 'target');
      assert.equal((await publicJson(`${plan.scope.metadataBaseUri}${object.receiptTokenId}.json`, dependencies)).body, object.afterJson);
      await verifyReceiptImage(object.image, dependencies);
      const { value } = await publicJson(`${api}/metadata?${queryFor(plan.scope,
        { kind: 'artwork_receipt', displayId: object.tokenId })}`, dependencies);
      requirePublicIdentity(value, plan.scope);
      for (const key of ['deploymentId', 'dropId', 'chainId', 'contractAddress', 'catalogRevision']) delete value[key];
      assert.deepEqual(value, publicReceiptMetadata(JSON.parse(object.afterJson)), 'Public receipt metadata differs from the journal');
    }
    await verifyReceiptInventory(plan.scope, new Map(journal.objects.map(object => [object.receiptTokenId,
      { tokenId: object.tokenId, value: JSON.parse(object.afterJson) as Record<string, unknown> }])), chain, dependencies);
    await requireRegistration(journal, resources);
    await verifySentinels(journal, resources, dependencies);
    const count = journal.objects.length;
    const result: ReceiptMetadataVerification = { version: 1, complete: true,
      verifiedAt: new Date((dependencies.now ?? Date.now)()).toISOString(), planSha256: plan.planSha256,
      journalSha256: journal.journalSha256, transactionHash: chain.proof.transactionHash,
      registryRevision: plan.scope.registryRevision, objectCount: count, storageVerified: count, cdnVerified: count,
      apiVerified: count, inventoryVerified: count, imagesVerified: count, sentinelCount: journal.sentinels.length,
      chain: chain.observation, ...(observe ? { elapsedSinceApplyMs: elapsed, schedulerIntervalMs: 300_000 } : {}) };
    await saveReceiptJson(observe ? receiptMetadataPaths(directory).observation : receiptMetadataPaths(directory).verification, result);
    return result;
  });
}

export function verifyReceiptMetadata(directory: string, dependencies: ReceiptMetadataDependencies = {}): Promise<ReceiptMetadataVerification> {
  return verify(directory, false, dependencies);
}
export function observeReceiptMetadata(directory: string, dependencies: ReceiptMetadataDependencies = {}): Promise<ReceiptMetadataVerification> {
  return verify(directory, true, dependencies);
}

export type ReceiptPublishedMetadata = {
  tokenId: string; receiptTokenId: string; key: string; beforeSha256: string; beforeEtag: string;
  afterSha256: string; afterEtag: string; httpMetadata: ReceiptMetadataHeaders; customMetadata: Record<string, string>;
};

export async function verifyPublishedReceiptMetadata(plan: ReceiptPlan, targets: ReceiptPublishedMetadata[], chain: ReceiptChainVerification,
  dependencies: ReceiptMetadataDependencies = {}): Promise<{ objectCount: number; catalogRevision: number }> {
  assert.deepEqual(targets.map(target => target.tokenId), plan.tokenIds);
  assert.deepEqual(targets.map(target => target.receiptTokenId), plan.receiptIds);
  const config = (await publicJson(`${api}/config?${queryFor(plan.scope)}`, dependencies)).value;
  assert.ok(Number.isSafeInteger(config.catalogRevision) && Number(config.catalogRevision) >= plan.scope.catalogRevision);
  const currentScope = { ...plan.scope, catalogRevision: Number(config.catalogRevision) };
  requirePublicIdentity(config, currentScope);
  assert.equal(config.metadataBaseUri, plan.scope.metadataBaseUri);
  const storage = dependencies.storage ?? await createReceiptMetadataStorage(dependencies);
  try {
    const metadata = new Map<string, { tokenId: string; value: Record<string, unknown> }>();
    for (const [index, target] of targets.entries()) {
      assert.equal(target.key, `111k/${target.receiptTokenId}.json`);
      const stored = await storage.get(target.key);
      requireObjectDigest(stored);
      assert.equal(stored.sha256, target.afterSha256);
      assert.equal(stored.etag, target.afterEtag);
      assert.deepEqual(stored.httpMetadata, target.httpMetadata);
      assert.deepEqual(stored.customMetadata, target.customMetadata);
      assert.equal((await publicJson(`${plan.scope.metadataBaseUri}${target.receiptTokenId}.json`, dependencies)).body, stored.body);
      await verifyReceiptImage(plan.images[index], dependencies);
      const expected = jsonRecord(JSON.parse(stored.body), 'Invalid completed receipt metadata');
      const { value } = await publicJson(`${api}/metadata?${queryFor(currentScope,
        { kind: 'artwork_receipt', displayId: target.tokenId })}`, dependencies);
      requirePublicIdentity(value, currentScope);
      for (const key of ['deploymentId', 'dropId', 'chainId', 'contractAddress', 'catalogRevision']) delete value[key];
      assert.deepEqual(value, publicReceiptMetadata(expected));
      metadata.set(target.receiptTokenId, { tokenId: target.tokenId, value: expected });
    }
    await verifyReceiptInventory(currentScope, metadata, chain, dependencies);
    return { objectCount: targets.length, catalogRevision: currentScope.catalogRevision };
  } finally { storage.close(); }
}
