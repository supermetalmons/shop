import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Agent } from 'node:https';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { receiptSha256 } from './model.ts';

export { receiptSha256 } from './model.ts';

export const RECEIPT_JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
export const RECEIPT_METADATA_MAX_BYTES = 512 * 1024;
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const bucket = 'cdn-mons-shop';
export const receiptEtag = (value: string | Uint8Array): string => `"${createHash('md5').update(value).digest('hex')}"`;

export type ReceiptMetadataHeaders = {
  contentType: string;
  cacheControl: string;
  contentEncoding?: string;
  contentDisposition?: string;
  contentLanguage?: string;
  expires?: string;
  websiteRedirectLocation?: string;
};
export type ReceiptMetadataObject = {
  key: string; body: string; etag: string; sha256: string;
  httpMetadata: ReceiptMetadataHeaders; customMetadata: Record<string, string>;
};
export type ReceiptMetadataWrite = {
  key: string; body: string; expectedEtag: string;
  httpMetadata: ReceiptMetadataHeaders; customMetadata: Record<string, string>;
};
export interface ReceiptMetadataStorage {
  get(key: string): Promise<ReceiptMetadataObject>;
  put(write: ReceiptMetadataWrite): Promise<void>;
  close(): void;
}
type ReadDependencies = { sleep?: (ms: number) => Promise<void> };
export class TransientReceiptReadError extends Error {}

function transientRead(error: unknown): boolean {
  if (error instanceof TransientReceiptReadError) return true;
  if (!error || typeof error !== 'object') return false;
  const value = error as { name?: string; code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  return ['TimeoutError', 'AbortError', 'NetworkingError'].includes(value.name ?? '') ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED'].includes(value.code ?? '') ||
    [429, 500, 502, 503, 504].includes(value.$metadata?.httpStatusCode ?? 0) ||
    error instanceof TypeError && /fetch failed|terminated/i.test(value.message ?? '');
}

export async function receiptReadWithRetry<T>(work: () => Promise<T>, dependencies: ReadDependencies = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (error) {
      if (attempt === 2 || !transientRead(error)) throw error;
      await (dependencies.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(500 * (attempt + 1));
    }
  }
}

export async function readReceiptResource(url: string, options: ReadDependencies & {
  fetch?: typeof fetch; maximumBytes: number; headers?: Record<string, string>;
}): Promise<{ bytes: Buffer; headers: Headers }> {
  return receiptReadWithRetry(async () => {
    const response = await (options.fetch ?? fetch)(url, { cache: 'no-store', redirect: 'error',
      headers: options.headers, signal: AbortSignal.timeout(20_000) });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      if ([429, 500, 502, 503, 504].includes(response.status)) throw new TransientReceiptReadError(`HTTP ${response.status}: ${url}`);
      throw new Error(`Expected HTTP 200: ${url} (received ${response.status})`);
    }
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > options.maximumBytes)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Oversized receipt resource: ${url}`);
    }
    assert.ok(response.body, 'Missing receipt resource body');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.length;
        assert.ok(length <= options.maximumBytes, 'Receipt resource exceeds its byte limit');
        chunks.push(next.value);
      }
      return { bytes: Buffer.concat(chunks), headers: response.headers };
    } finally { await reader.cancel().catch(() => undefined); }
  }, options);
}

function requireMetadataKey(key: string, writing = false): void {
  assert.match(key, /^111k\/(?:[1-9]\d*|collection)\.json$/, 'Invalid mainnet receipt metadata key');
  if (writing) {
    const tokenId = Number(key.slice(5, -5));
    assert.ok(Number.isSafeInteger(tokenId) && tokenId > 1_000_000 && tokenId <= 1_111_111,
      'Only digital artwork receipt metadata may be written');
  }
}

export class S3ReceiptMetadataStorage implements ReceiptMetadataStorage {
  constructor(private readonly client: S3Client, private readonly dependencies: ReadDependencies = {}) {}

  get(key: string): Promise<ReceiptMetadataObject> {
    requireMetadataKey(key);
    return receiptReadWithRetry(async () => {
      const result = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }),
        { abortSignal: AbortSignal.timeout(20_000) });
      assert.ok(result.Body && Number.isSafeInteger(result.ContentLength) && result.ContentLength! <= RECEIPT_METADATA_MAX_BYTES,
        'Invalid R2 receipt metadata size');
      const bytes = Buffer.from(await result.Body.transformToByteArray());
      assert.equal(bytes.length, result.ContentLength, 'Incomplete R2 receipt metadata');
      assert.equal(result.ETag, receiptEtag(bytes), 'R2 receipt metadata ETag mismatch');
      assert.equal(result.ContentType, RECEIPT_JSON_CONTENT_TYPE, 'Unexpected R2 receipt metadata content type');
      assert.equal(result.CacheControl, 'no-store', 'Unexpected R2 receipt metadata cache policy');
      assert.ok(result.ContentEncoding === undefined || result.ContentEncoding === 'identity', 'Encoded receipt metadata is unsupported');
      const httpMetadata: ReceiptMetadataHeaders = { contentType: result.ContentType!, cacheControl: result.CacheControl!,
        ...(result.ContentEncoding === undefined ? {} : { contentEncoding: result.ContentEncoding }),
        ...(result.ContentDisposition === undefined ? {} : { contentDisposition: result.ContentDisposition }),
        ...(result.ContentLanguage === undefined ? {} : { contentLanguage: result.ContentLanguage }),
        ...(result.Expires === undefined ? {} : { expires: result.Expires.toISOString() }),
        ...(result.WebsiteRedirectLocation === undefined ? {} : { websiteRedirectLocation: result.WebsiteRedirectLocation }) };
      return { key, body: new TextDecoder('utf-8', { fatal: true }).decode(bytes), etag: result.ETag!,
        sha256: receiptSha256(bytes), httpMetadata, customMetadata: result.Metadata ?? {} };
    }, this.dependencies);
  }

  async put(write: ReceiptMetadataWrite): Promise<void> {
    requireMetadataKey(write.key, true);
    const bytes = Buffer.from(write.body);
    assert.ok(bytes.length <= RECEIPT_METADATA_MAX_BYTES && /^"[a-f0-9]{32}"$/.test(write.expectedEtag), 'Invalid conditional metadata write');
    assert.equal(write.httpMetadata.contentType, RECEIPT_JSON_CONTENT_TYPE);
    assert.equal(write.httpMetadata.cacheControl, 'no-store');
    assert.equal(write.customMetadata.sha256, receiptSha256(bytes));
    const headers = write.httpMetadata;
    const result = await this.client.send(new PutObjectCommand({ Bucket: bucket, Key: write.key, Body: bytes,
      ContentLength: bytes.length, IfMatch: write.expectedEtag,
      ContentMD5: createHash('md5').update(bytes).digest('base64'), Metadata: write.customMetadata,
      ContentType: headers.contentType, CacheControl: headers.cacheControl,
      ContentEncoding: headers.contentEncoding, ContentDisposition: headers.contentDisposition,
      ContentLanguage: headers.contentLanguage, Expires: headers.expires === undefined ? undefined : new Date(headers.expires),
      WebsiteRedirectLocation: headers.websiteRedirectLocation }), { abortSignal: AbortSignal.timeout(20_000) });
    assert.equal(result.ETag, receiptEtag(bytes), 'Conditional receipt metadata write checksum mismatch');
  }

  close(): void { this.client.destroy(); }
}

export async function createReceiptMetadataStorage(options: ReadDependencies & {
  directory?: string; environment?: NodeJS.ProcessEnv; fetch?: typeof fetch;
} = {}): Promise<ReceiptMetadataStorage> {
  const directory = options.directory ?? repositoryRoot;
  const environment = options.environment ?? process.env;
  loadD1Credentials(directory, environment);
  for (const filename of ['.env.local', '.env']) {
    let contents: string;
    try { contents = await readFile(resolve(directory, filename), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const values = parseEnv(contents);
    for (const key of ['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_SESSION_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
      if (environment[key] === undefined && values[key] !== undefined) environment[key] = values[key];
    }
  }
  const config = JSON.parse(await readFile(resolve(directory, 'cloud/workers/api/wrangler.jsonc'), 'utf8')) as { account_id: string };
  const account = environment.CLOUDFLARE_ACCOUNT_ID ?? config.account_id;
  assert.equal(account, config.account_id, 'Receipt R2 account differs from the repository configuration');
  assert.match(account, /^[a-f0-9]{32}$/);
  const endpoint = `https://${account}.r2.cloudflarestorage.com`;
  assert.ok(environment.R2_ENDPOINT === undefined || new URL(environment.R2_ENDPOINT).href === `${endpoint}/`, 'Unexpected R2 endpoint');
  assert.ok(environment.R2_BUCKET === undefined || environment.R2_BUCKET === bucket, 'Unexpected receipt metadata bucket');
  let accessKeyId = environment.R2_ACCESS_KEY_ID;
  let secretAccessKey = environment.R2_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    assert.ok(!accessKeyId && !secretAccessKey, 'Both R2 access credentials are required');
    const token = environment.CLOUDFLARE_API_TOKEN ?? environment.CF_API_TOKEN;
    assert.ok(token, 'Set R2 credentials or a Cloudflare API token');
    const response = await readReceiptResource(`https://api.cloudflare.com/client/v4/accounts/${account}/tokens/verify`, {
      ...options, maximumBytes: 64 * 1024, headers: { Authorization: `Bearer ${token}` } });
    const body = JSON.parse(response.bytes.toString('utf8')) as { success?: boolean; result?: { id?: string; status?: string } };
    assert.ok(body.success && body.result?.status === 'active' && /^[a-f0-9]{32}$/.test(body.result.id ?? ''), 'R2 credential verification failed');
    accessKeyId = body.result!.id!;
    secretAccessKey = receiptSha256(token);
  }
  const client = new S3Client({ region: 'auto', endpoint,
    credentials: { accessKeyId, secretAccessKey, sessionToken: environment.R2_SESSION_TOKEN },
    requestHandler: { httpsAgent: new Agent({ keepAlive: true, maxSockets: 4 }) }, maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  return new S3ReceiptMetadataStorage(client, options);
}
