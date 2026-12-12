import assert from 'node:assert/strict';

const MAX_METADATA_BYTES = 1024 * 1024;
class MetadataSizeError extends Error {}

async function readBoundedBody(response: Response): Promise<Buffer> {
  const length = Number(response.headers.get('content-length') || 0);
  if (length > MAX_METADATA_BYTES) { await response.body?.cancel(); throw new MetadataSizeError('Metadata response exceeds its size bound'); }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.length;
      if (received > MAX_METADATA_BYTES) { await reader.cancel(); throw new MetadataSizeError('Metadata response exceeds its size bound'); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export async function fetchMetadataBytes(url: string, fetchImpl: typeof fetch = fetch, sleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds))): Promise<Buffer> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: { accept: 'application/json', 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(20000), redirect: 'error' });
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(250 * 2 ** attempt); continue;
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await response.body?.cancel(); await sleep(250 * 2 ** attempt); continue;
    }
    assert(response.status === 200 && response.headers.get('content-type')?.toLowerCase().includes('application/json'), `Metadata is unavailable or not JSON: ${url}`);
    let bytes: Buffer;
    try { bytes = await readBoundedBody(response); }
    catch (error) {
      if (error instanceof MetadataSizeError || attempt === 3) throw error;
      await sleep(250 * 2 ** attempt); continue;
    }
    const value = JSON.parse(bytes.toString('utf8'));
    assert(value && typeof value === 'object' && !Array.isArray(value), 'Metadata must be a JSON object');
    return bytes;
  }
  throw new Error('Metadata retries exhausted');
}
