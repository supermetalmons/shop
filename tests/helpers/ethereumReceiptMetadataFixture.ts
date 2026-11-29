import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { TestContext } from 'node:test';
import { approvedPreset, placementFor } from '../../scripts/111k-receipts/render.mjs';
import { isEthereumMetadataImage } from '../../shared/ethereum/metadataImage.ts';
import { applyReceiptMetadata, prepareReceiptMetadata, readReceiptMetadataJournal,
  type ReceiptMetadataDependencies } from '../../scripts/ethereum-receipts/metadata.ts';
import { operationPaths, saveReceiptJson } from '../../scripts/ethereum-receipts/files.ts';
import { RECEIPT_COLLECTION, receiptSha256, type ReceiptChainVerification, type ReceiptImage, type ReceiptPlan } from '../../scripts/ethereum-receipts/model.ts';
import { receiptEtag, RECEIPT_JSON_CONTENT_TYPE, type ReceiptMetadataObject,
  type ReceiptMetadataStorage, type ReceiptMetadataWrite } from '../../scripts/ethereum-receipts/metadataStorage.ts';

const receiptFixtureHolder = '0x1111111111111111111111111111111111111111';
export const receiptFixtureRecipient = '0x2222222222222222222222222222222222222222';
const clone = <T>(value: T): T => structuredClone(value);

function chunk(type: string, body: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(type), body]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(body.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, payload, checksum]);
}
function receiptFixturePng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2000, 0); header.writeUInt32BE(2000, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(2000 * (2000 * 4 + 1)))), chunk('IEND', Buffer.alloc(0))]);
}

export function receiptFixtureObject(key: string, body: string): ReceiptMetadataObject {
  return { key, body, etag: receiptEtag(body), sha256: receiptSha256(body),
    httpMetadata: { contentType: RECEIPT_JSON_CONTENT_TYPE, cacheControl: 'no-store', contentDisposition: 'inline',
      contentLanguage: 'en', expires: '2030-01-01T00:00:00.000Z' },
    customMetadata: { sha256: receiptSha256(body), preserved: 'fixture-custom-metadata' } };
}

class ReceiptMemoryStorage implements ReceiptMetadataStorage {
  values = new Map<string, ReceiptMetadataObject>();
  writes: ReceiptMetadataWrite[] = [];
  beforePut?: (write: ReceiptMetadataWrite) => Promise<void>;
  afterPut?: (write: ReceiptMetadataWrite) => Promise<void>;
  async get(key: string): Promise<ReceiptMetadataObject> {
    const value = this.values.get(key);
    assert.ok(value, `Missing synthetic metadata: ${key}`);
    return clone(value);
  }
  async put(write: ReceiptMetadataWrite): Promise<void> {
    this.writes.push(clone(write));
    await this.beforePut?.(write);
    assert.equal(this.values.get(write.key)?.etag, write.expectedEtag, 'Conditional metadata conflict');
    this.values.set(write.key, { key: write.key, body: write.body, etag: receiptEtag(write.body), sha256: receiptSha256(write.body),
      httpMetadata: clone(write.httpMetadata), customMetadata: clone(write.customMetadata) });
    await this.afterPut?.(write);
  }
  close(): void {}
}

function apiMetadata(body: string): Record<string, unknown> {
  const value = JSON.parse(body);
  const result: Record<string, unknown> = { name: value.name, image: value.image };
  if (value.readyToHatch === true) result.readyToHatch = true;
  if (['egg', 'painting', 'video', '3d', 'animated'].includes(value.category)) result.category = value.category;
  if (['unrevealed', 'revealed'].includes(value.revealStatus)) result.revealStatus = value.revealStatus;
  if (typeof value.animation_url === 'string' && /^https:\/\//i.test(value.animation_url) && isEthereumMetadataImage(value.animation_url)) {
    result.animation_url = value.animation_url;
  }
  const ratio = value.aspectRatio;
  if (ratio && Number.isFinite(ratio.width) && ratio.width > 0 && Number.isFinite(ratio.height) && ratio.height > 0) {
    result.aspectRatio = { width: ratio.width, height: ratio.height };
  }
  if (typeof value.description === 'string') result.description = value.description;
  if (Array.isArray(value.attributes)) result.attributes = value.attributes;
  return result;
}

export async function receiptMetadataFixture(t: TestContext, options: {
  applied?: boolean; tokenIds?: string[]; receiptMetadata?: Record<string, unknown>;
} = {}) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), '111k-receipt-metadata-test-')));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const directory = join(temporary, 'operation');
  const renderManifestPath = join(temporary, 'render-manifest.json');
  const tokenIds = options.tokenIds ?? ['1', '2'];
  const receipts = tokenIds.map(id => String(Number(id) + 1_000_000));
  const storage = new ReceiptMemoryStorage();
  const template = JSON.stringify({ name: '{{displayId}}', description: '', image: 'https://cdn.lil.org/nft/111k/placeholder.png', attributes: [] });
  const state = { now: 1_800_000_000_000, registration: {
    deployment_id: 'mainnet-v1', drop_id: '111k', chain_id: 1, contract_address: RECEIPT_COLLECTION.contractAddress,
    metadata_base_uri: RECEIPT_COLLECTION.metadataBaseUri, deployment_block: 100, catalog_version: '111k-v8',
    template_json: template, template_sha256: receiptSha256(template), state: 'active', revision: 18,
    created_at_ms: 1, updated_at_ms: 10, activated_at_ms: 2, provisioned_at_ms: 2, last_error: null,
    effective_catalog_version: '111k-v10', effective_catalog_sha256: 'a'.repeat(64), catalog_revision: 4,
    catalog_update_id: null, catalog_update_started_at_ms: null, retired_at_ms: null, replacement_deployment_id: null,
  } as Record<string, unknown>, chain: null as ReceiptChainVerification | null, chainError: null as Error | null,
  fetchCalls: [] as string[], image: receiptFixturePng(), chainCalls: [] as { requireFinalized?: boolean; writeObservation?: boolean }[] };
  const images: ReceiptImage[] = tokenIds.map((tokenId, index) => {
    const assetId = Number(tokenId) + 100;
    const original = JSON.stringify({ name: tokenId, image: `https://cdn.lil.org/nft/111k/paintings/${assetId}.png` });
    storage.values.set(`111k/${tokenId}.json`, receiptFixtureObject(`111k/${tokenId}.json`, original));
    return { tokenId, receiptTokenId: receipts[index], assetId, metadataUrl: `${RECEIPT_COLLECTION.metadataBaseUri}${tokenId}.json`,
      metadataSha256: receiptSha256(original), sourceUrl: `https://cdn.lil.org/nft/111k/paintings/alt/${assetId}.webp`,
      sourceSha256: receiptSha256('synthetic artwork ' + tokenId), imageUrl: `https://cdn.lil.org/nft/111k/receipts/${tokenId}.png`,
      outputPath: join(temporary, `${tokenId}.png`), outputSha256: receiptSha256(state.image), width: 2000, height: 2000,
      placement: placementFor(1000, 1000) };
  });
  const extraReceipts = [Number(receipts[0]) - 1, Number(receipts.at(-1)) + 1].filter(id => id > 1_000_000 && id <= 1_111_111);
  for (const id of new Set([...receipts.map(Number), ...extraReceipts])) {
    const body = JSON.stringify({ name: `Receipt #${id - 1_000_000}`, description: '', image: 'https://cdn.lil.org/nft/111k/placeholder.png',
      attributes: [{ trait_type: 'type', value: 'receipt' }, { trait_type: 'keep', value: 'unchanged' }], aspectRatio: { width: 466, height: 503 },
      ...options.receiptMetadata });
    storage.values.set(`111k/${id}.json`, receiptFixtureObject(`111k/${id}.json`, body));
  }
  for (const key of ['111k/2000001.json', '111k/collection.json']) storage.values.set(key, receiptFixtureObject(key, JSON.stringify({ name: key })));
  const manifest = { version: 1, collection: { chainId: 1, deploymentId: 'mainnet-v1',
    contractAddress: RECEIPT_COLLECTION.contractAddress, metadataBaseUri: RECEIPT_COLLECTION.metadataBaseUri, catalogRevision: 4 },
    preset: approvedPreset().identity, renderedAt: new Date(state.now).toISOString(), images };
  const manifestBody = JSON.stringify(manifest, null, 2) + '\n';
  await writeFile(renderManifestPath, manifestBody);
  const jsonResponse = (value: unknown) => new Response(typeof value === 'string' ? value : JSON.stringify(value), {
    headers: { 'content-type': RECEIPT_JSON_CONTENT_TYPE, 'cache-control': 'no-store',
      'access-control-allow-origin': '*', 'cf-cache-status': 'DYNAMIC' } });
  const identity = () => ({ deploymentId: 'mainnet-v1', dropId: '111k', chainId: 1,
    contractAddress: RECEIPT_COLLECTION.contractAddress, catalogRevision: state.registration.catalog_revision });
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    state.fetchCalls.push(url.href);
    if (url.hostname === 'cdn.lil.org') return new Response(new Uint8Array(state.image), { headers: { 'content-type': 'image/png' } });
    if (url.hostname === 'cdn.mons.shop') return jsonResponse((await storage.get(url.pathname.slice(1))).body);
    if (url.pathname.endsWith('/config')) return jsonResponse({ ...identity(), metadataBaseUri: RECEIPT_COLLECTION.metadataBaseUri });
    if (url.pathname.endsWith('/metadata')) {
      const object = await storage.get(`111k/${Number(url.searchParams.get('displayId')) + 1_000_000}.json`);
      return jsonResponse({ ...apiMetadata(object.body), ...identity() });
    }
    if (url.pathname.endsWith('/inventory')) {
      const owner = url.searchParams.get('owner');
      const owned = state.chain!.observation.currentOwners.filter(item => item.owner === owner);
      const items = await Promise.all(owned.map(async item => ({ ...apiMetadata((await storage.get(`111k/${item.tokenId}.json`)).body),
        tokenId: item.tokenId, displayId: Number(item.tokenId) - 1_000_000, owner, kind: 'artwork_receipt',
        id: `eip155:1:${RECEIPT_COLLECTION.contractAddress}:${item.tokenId}`, chainId: 1, contractAddress: RECEIPT_COLLECTION.contractAddress })));
      return jsonResponse({ ...identity(), items: [{ tokenId: '99999', kind: 'artwork', owner }, ...items], nextCursor: 'unrelated-next-page', observedBlock: 103 });
    }
    throw new Error(`Unexpected fixture request: ${url.href}`);
  }) as typeof fetch;
  const dependencies: ReceiptMetadataDependencies = { storage, query: async () => [clone(state.registration)], fetch: fetcher,
    now: () => state.now, sleep: async () => undefined, verifyChain: async (_directory, verifyOptions = {}) => {
      state.chainCalls.push(clone(verifyOptions));
      if (state.chainError) throw state.chainError;
      assert.ok(state.chain);
      return clone(state.chain);
    } };
  const prepared = await prepareReceiptMetadata({ directory, renderManifestPath, deploymentId: 'mainnet-v1', holder: receiptFixtureHolder, tokenIds }, dependencies);
  const before = { blockNumber: 90, blockHash: '0x' + '9'.repeat(64), timestamp: 1_800_000_000, baseFeeWei: '1',
    quoteSigner: '0x3333333333333333333333333333333333333333', redemptionsPaused: false,
    deliveryConfig: [receiptFixtureRecipient, '0x' + '0'.repeat(40), '0', '0', '0', '0'], orderUsed: false, holderCode: '0x',
    nonce: 7, pendingNonce: 7, etherBalanceWei: '1000000000000000',
    tokens: [...tokenIds.map(tokenId => ({ tokenId, kind: 1, displayId: tokenId, owner: receiptFixtureHolder })),
      ...receipts.map(tokenId => ({ tokenId, kind: 0, displayId: '0', owner: '0x' + '0'.repeat(40) }))] };
  const body = { version: 1 as const, preparedAt: new Date(state.now).toISOString(), scope: prepared.scope, holder: receiptFixtureHolder,
    tokenIds, receiptIds: receipts, orderId: 2 ** 32 + 5, configId: 1 as const, feeWei: '0' as const, maximumFeeWei: '100000000000000',
    imageManifestSha256: receiptSha256(manifestBody), images, metadataJournalSha256: prepared.journalSha256, before };
  const plan: ReceiptPlan = { ...body, planSha256: receiptSha256(JSON.stringify(body)) };
  await saveReceiptJson(operationPaths(directory).plan, plan, true);
  state.chain = { proof: { version: 1, status: 'confirmed', planSha256: plan.planSha256, chainId: 1,
    contractAddress: RECEIPT_COLLECTION.contractAddress, holder: receiptFixtureHolder, tokenIds, receiptIds: receipts,
    transactionHash: '0x' + 'a'.repeat(64), orderId: plan.orderId, feeWei: '0', configId: 1,
    receiptBlockNumber: 100, receiptBlockHash: '0x' + 'b'.repeat(64), tokenURIs: receipts.map(id => `${plan.scope.metadataBaseUri}${id}.json`), gasCostWei: '5000' },
    observation: { checkedAt: new Date(state.now).toISOString(), blockNumber: 103, blockHash: '0x' + 'c'.repeat(64), confirmations: 4,
      currentOwners: receipts.map(tokenId => ({ tokenId, owner: receiptFixtureHolder })), finalized: true,
      finalizedBlockNumber: 102, finalizedBlockHash: '0x' + 'd'.repeat(64) } };
  await saveReceiptJson(operationPaths(directory).proof, state.chain.proof, true);
  await saveReceiptJson(operationPaths(directory).observation, state.chain.observation);
  const journal = await readReceiptMetadataJournal(directory);
  const prepareAndApply = () => applyReceiptMetadata(directory, dependencies);
  if (options.applied) await prepareAndApply();
  return { temporary, directory, renderManifestPath, storage, state, plan, journal, images, manifest, dependencies, prepareAndApply,
    advance: (milliseconds = 305_000) => { state.now += milliseconds; } };
}
