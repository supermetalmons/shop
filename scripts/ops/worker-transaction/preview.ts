import {
  WORKER_SIGNER_RUNTIME,
  type createWorkerVersionClient,
  type TemporaryWorkerVersion,
  type WorkerSnapshot,
} from './cloudflare.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BINDING_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_LIFETIME_MS = 120_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TOKEN_BYTES = 256 * 1024;
const MESSAGE_HEADER = 'X-Worker-Transaction-Message-Sha256';

type VersionClient = ReturnType<typeof createWorkerVersionClient> & {
  assertLatestUnchanged(snapshot: WorkerSnapshot): Promise<void>;
};

type PreviewVersion = TemporaryWorkerVersion & {
  preview: { token: string; expiresAt: number; messageSha256: string };
};

type UploadOptions = {
  snapshot: WorkerSnapshot;
  bundle: string;
  operationId: string;
  expiresAt: number;
  messageSha256: string;
  onUploadChange: (started: boolean) => void;
  onVersionCreated?: (version: TemporaryWorkerVersion) => void;
};

type PreviewOptions = { snapshot: WorkerSnapshot; version: TemporaryWorkerVersion };

class PreviewRequestRejectedError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function previewToken(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > MAX_TOKEN_BYTES || /[^\x21-\x7e]/.test(value)) {
    throw new Error('Cloudflare returned an invalid preview capability.');
  }
  return value;
}

async function readText(response: Response): Promise<string> {
  if (!response.body) throw new Error('Cloudflare preview response is empty.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) throw new Error('Cloudflare preview response exceeds its limit.');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readJson(response: Response): Promise<unknown> {
  return JSON.parse(await readText(response));
}

export function createWorkerPreviewClient(args: {
  versionClient: VersionClient;
  token: string;
  target: { accountId: string; workerName: string };
  signerBinding: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const { versionClient, target: { accountId, workerName }, signerBinding } = args;
  const apiToken = args.token.trim();
  const providerFetch = args.fetch ?? fetch;
  const timeoutMs = args.timeoutMs ?? 30_000;
  if (!apiToken || !/^[0-9a-f]{32}$/i.test(accountId) || !DNS_LABEL.test(workerName) || !BINDING_NAME.test(signerBinding) ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Cloudflare preview client configuration is invalid.');
  const scriptPath = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}`;

  function previewUrl(snapshot: WorkerSnapshot): string {
    const parts = snapshot.previewSuffix.split('.');
    if (parts.length !== 4 || parts[0] !== workerName || !DNS_LABEL.test(parts[1]) || parts[2] !== 'workers' || parts[3] !== 'dev') {
      throw new Error('Cloudflare preview host does not match the Worker.');
    }
    return `https://${snapshot.previewSuffix}`;
  }

  function exchangeUrl(value: unknown, snapshot: WorkerSnapshot): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new Error('Cloudflare preview exchange URL is invalid.');
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('Cloudflare preview exchange URL is invalid.'); }
    const accountSuffix = snapshot.previewSuffix.split('.').slice(1).join('.');
    const parts = url.hostname.split('.');
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      parts.length !== 4 || !DNS_LABEL.test(parts[0]) || parts.slice(1).join('.') !== accountSuffix ||
      url.pathname !== '/cdn-cgi/workers/preview/') throw new Error('Cloudflare preview exchange URL is invalid.');
    return url.toString();
  }

  async function request(path: '/subdomain/edge-preview' | '/edge-preview', body?: FormData, sessionToken?: string): Promise<Record<string, unknown>> {
    let response: Response;
    let payload: unknown;
    try {
      response = await providerFetch(`${scriptPath}${path}`, {
        method: body ? 'POST' : 'GET', body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${apiToken}`, ...(sessionToken ? { 'cf-preview-upload-config-token': sessionToken } : {}) },
      });
      payload = await readJson(response);
    } catch {
      throw new Error('Cloudflare preview request failed or returned an unreadable response.');
    }
    if (!response.ok || !record(payload) || payload.success !== true) {
      const codes = record(payload) && Array.isArray(payload.errors)
        ? payload.errors.flatMap(error => record(error) && Number.isSafeInteger(error.code) ? [error.code] : []) : [];
      const message = `Cloudflare preview request failed with HTTP ${response.status}${codes.length ? ` (codes ${codes.join(', ')})` : ''}.`;
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && record(payload) && payload.success === false) {
        throw new PreviewRequestRejectedError(message);
      }
      throw new Error(message);
    }
    if (!record(payload.result)) throw new Error('Cloudflare preview response metadata is invalid.');
    return payload.result;
  }

  async function session(snapshot: WorkerSnapshot): Promise<string> {
    const result = await request('/subdomain/edge-preview');
    const token = previewToken(result.token);
    const url = exchangeUrl(result.exchange_url, snapshot);
    if (!url) return token;
    try {
      const response = await providerFetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        await response.body?.cancel();
        return token;
      }
      const expanded = await readJson(response);
      return record(expanded) ? previewToken(expanded.token) : token;
    } catch {
      return token;
    }
  }

  function checkedVersion(options: PreviewOptions): PreviewVersion {
    const { snapshot, version } = options;
    const preview = (version as Partial<PreviewVersion>).preview;
    if (!UUID.test(version.operationId) || version.id !== version.operationId || version.url !== previewUrl(snapshot) || !preview ||
      !Number.isSafeInteger(preview.expiresAt) || preview.expiresAt <= 0 || preview.expiresAt > Date.now() + MAX_LIFETIME_MS ||
      !SHA256.test(preview.messageSha256)) throw new Error('Temporary preview identity or expiration is invalid.');
    previewToken(preview.token);
    return version as PreviewVersion;
  }

  async function verifyRemoved(options: PreviewOptions): Promise<{ expired: true; previewStatus: number; productionUnchanged: boolean }> {
    const version = checkedVersion(options);
    if (Date.now() < version.preview.expiresAt) throw new Error('Temporary preview signer has not expired.');
    let response: Response;
    let body: string;
    try {
      response = await providerFetch(`${version.url}/sign`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'cf-workers-preview-token': version.preview.token },
      });
      body = await readText(response);
    } catch {
      throw new Error('Could not verify temporary preview signer expiration.');
    }
    const capabilityExpired = response.status === 400 && response.headers.get('content-type')?.startsWith('text/html') &&
      body.includes('Invalid Workers Preview configuration');
    let payload: unknown;
    if (response.status === 410) {
      try { payload = JSON.parse(body); } catch {}
    }
    const signerExpired = response.status === 410 && response.headers.get(MESSAGE_HEADER) === version.preview.messageSha256 &&
      record(payload) && Object.keys(payload).length === 1 && payload.error === 'expired';
    if (!capabilityExpired && !signerExpired) {
      throw new Error('Temporary preview signer expiration is not confirmed.');
    }
    return { expired: true, previewStatus: response.status,
      productionUnchanged: await versionClient.productionUnchanged(options.snapshot) };
  }

  return {
    ...versionClient,
    async upload(options: UploadOptions): Promise<PreviewVersion> {
      const { snapshot, bundle, operationId, expiresAt, messageSha256 } = options;
      const url = previewUrl(snapshot);
      if (!UUID.test(operationId) || !SHA256.test(messageSha256) || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now() || expiresAt > Date.now() + MAX_LIFETIME_MS ||
        !bundle || Buffer.byteLength(bundle) > 8 * 1024 * 1024 || !snapshot.secretNames.includes(signerBinding)) {
        throw new Error('Temporary preview signer configuration is invalid.');
      }
      await versionClient.assertUnchanged(snapshot);
      await versionClient.assertLatestUnchanged(snapshot);
      const sessionToken = await session(snapshot);
      await versionClient.assertUnchanged(snapshot);
      await versionClient.assertLatestUnchanged(snapshot);
      if (Date.now() >= expiresAt) throw new Error('Temporary preview signer expired before upload.');
      const form = new FormData();
      form.set('metadata', JSON.stringify({
        main_module: 'worker-transaction-signer.js', ...WORKER_SIGNER_RUNTIME,
        bindings: [{ name: signerBinding, type: 'inherit' }], logpush: false,
      }));
      form.set('worker-transaction-signer.js', new File([bundle], 'worker-transaction-signer.js', { type: 'application/javascript+module' }));
      form.set('wrangler-session-config', JSON.stringify({ workers_dev: true, minimal_mode: true }));
      options.onUploadChange(true);
      let result: Record<string, unknown>;
      try {
        result = await request('/edge-preview', form, sessionToken);
      } catch (error) {
        if (error instanceof PreviewRequestRejectedError) options.onUploadChange(false);
        throw error;
      }
      const version: PreviewVersion = { id: operationId, operationId, url,
        preview: { token: previewToken(result.preview_token), expiresAt, messageSha256 } };
      options.onVersionCreated?.(version);
      await versionClient.assertUnchanged(snapshot);
      await versionClient.assertLatestUnchanged(snapshot);
      return version;
    },
    async findOperation(_options: { operationId: string; snapshot: WorkerSnapshot }): Promise<TemporaryWorkerVersion[]> {
      return [];
    },
    async remove(options: PreviewOptions): Promise<void> {
      const version = checkedVersion(options);
      while (Date.now() < version.preview.expiresAt) {
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, version.preview.expiresAt - Date.now())));
      }
      await verifyRemoved(options);
    },
    verifyRemoved,
  };
}
