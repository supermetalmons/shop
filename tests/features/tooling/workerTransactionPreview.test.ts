import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerPreviewClient } from '../../../scripts/ops/worker-transaction/preview.ts';
import { WORKER_SIGNER_RUNTIME, type TemporaryWorkerVersion, type WorkerSnapshot } from '../../../scripts/ops/worker-transaction/cloudflare.ts';

const SOURCE = '11111111-1111-1111-1111-111111111111';
const OPERATION = 'abcd1234-1234-1234-1234-123456789abc';
const MESSAGE_SHA256 = 'a'.repeat(64);
const API_TOKEN = 'private-api-token';
const SESSION_TOKEN = 'preview-session-token';
const CAPABILITY = 'private-preview-capability';
const target = { accountId: 'b'.repeat(32), workerName: 'test-worker' };
const snapshot: WorkerSnapshot = {
  deploymentId: '22222222-2222-2222-2222-222222222222', versionId: SOURCE, latestVersionId: SOURCE,
  previewSuffix: 'test-worker.test-account.workers.dev', compatibilityDate: '2026-08-08',
  compatibilityFlags: ['nodejs_compat'], secretNames: ['COSIGNER_SECRET', 'UNRELATED_SECRET'],
};

function envelope(result: unknown): Response {
  return Response.json({ success: true, result });
}

function expiredResponse(hash = MESSAGE_SHA256): Response {
  return Response.json({ error: 'expired' }, { status: 410, headers: { 'X-Worker-Transaction-Message-Sha256': hash } });
}

function expiredCapabilityResponse(): Response {
  return new Response('<html><head><title>Invalid Workers Preview configuration</title></head><body></body></html>', {
    status: 400, headers: { 'Content-Type': 'text/html; charset=UTF-8' },
  });
}

function expiredVersion(): TemporaryWorkerVersion {
  return { id: OPERATION, operationId: OPERATION, url: `https://${snapshot.previewSuffix}`,
    preview: { token: CAPABILITY, expiresAt: Date.now() - 1000, messageSha256: MESSAGE_SHA256 } };
}

type FetchHandler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function fixture(handler?: FetchHandler) {
  const events: string[] = [];
  const state = { activeChecks: 0, latestChecks: 0, failActiveAt: 0, failLatestAt: 0, requests: 0,
    preservationReads: 0, failPreservationAt: 0, productionUnchanged: true,
    saved: undefined as TemporaryWorkerVersion | undefined, changes: [] as boolean[] };
  const versionClient = {
    snapshot: async () => snapshot,
    assertUnchanged: async (value: WorkerSnapshot) => {
      assert.equal(value, snapshot); events.push('active'); state.activeChecks++;
      if (state.activeChecks === state.failActiveAt) throw new Error('Production identity changed.');
    },
    assertLatestUnchanged: async (value: WorkerSnapshot) => {
      assert.equal(value, snapshot); events.push('latest'); state.latestChecks++;
      if (state.latestChecks === state.failLatestAt) throw new Error('Latest identity changed.');
    },
    productionUnchanged: async (value: WorkerSnapshot) => {
      assert.equal(value, snapshot); events.push('preservation'); state.preservationReads++;
      if (state.preservationReads === state.failPreservationAt) throw new Error('Production metadata unavailable.');
      return state.productionUnchanged;
    },
  } as unknown as Parameters<typeof createWorkerPreviewClient>[0]['versionClient'];
  const api = createWorkerPreviewClient({ versionClient, token: API_TOKEN, target, signerBinding: 'COSIGNER_SECRET',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const options = init ?? {};
      state.requests++;
      events.push(`${options.method ?? 'GET'} ${url.pathname}`);
      assert.equal(options.redirect, 'error');
      const headers = new Headers(options.headers);
      if (url.origin === 'https://api.cloudflare.com') {
        assert.equal(headers.get('Authorization'), `Bearer ${API_TOKEN}`);
        assert.ok(url.pathname.startsWith(`/client/v4/accounts/${target.accountId}/workers/scripts/${target.workerName}/`));
      } else {
        assert.equal(headers.has('Authorization'), false);
        assert.equal(headers.has('cf-preview-upload-config-token'), false);
        assert.equal(JSON.stringify([...headers]).includes(API_TOKEN), false);
      }
      if (handler) return handler(url, options);
      if (url.pathname.endsWith('/subdomain/edge-preview')) return envelope({ token: SESSION_TOKEN });
      if (url.pathname.endsWith('/edge-preview')) return envelope({ preview_token: CAPABILITY });
      assert.equal(url.href, `https://${snapshot.previewSuffix}/sign`);
      return expiredResponse();
    },
  });
  const options = () => ({ snapshot, bundle: 'export default {};', operationId: OPERATION,
    expiresAt: Date.now() + 60_000, messageSha256: MESSAGE_SHA256,
    onUploadChange: (started: boolean) => { state.changes.push(started); events.push(`marker:${started}`); },
    onVersionCreated: (version: TemporaryWorkerVersion) => { state.saved = structuredClone(version); events.push('saved'); },
  });
  return { api, state, events, options };
}

test('uploads only the pinned signer and selected inherited key without changing production resources', async () => {
  const f = fixture(async (url, init) => {
    if (url.pathname.endsWith('/subdomain/edge-preview')) {
      assert.equal(init.method, 'GET');
      return envelope({ token: SESSION_TOKEN });
    }
    assert.ok(url.pathname.endsWith('/edge-preview'));
    assert.equal(init.method, 'POST');
    assert.deepEqual(f.state.changes, [true]);
    assert.equal(new Headers(init.headers).get('cf-preview-upload-config-token'), SESSION_TOKEN);
    assert.ok(init.body instanceof FormData);
    assert.deepEqual([...init.body.keys()].sort(), ['metadata', 'worker-transaction-signer.js', 'wrangler-session-config']);
    const metadata = JSON.parse(String(init.body.get('metadata')));
    assert.deepEqual(metadata, { main_module: 'worker-transaction-signer.js', ...WORKER_SIGNER_RUNTIME,
      bindings: [{ name: 'COSIGNER_SECRET', type: 'inherit' }], logpush: false });
    assert.deepEqual(JSON.parse(String(init.body.get('wrangler-session-config'))), { workers_dev: true, minimal_mode: true });
    const module = init.body.get('worker-transaction-signer.js');
    assert.ok(module instanceof File);
    assert.equal(module.type, 'application/javascript+module');
    assert.equal(await module.text(), 'export default {};');
    return envelope({ preview_token: CAPABILITY });
  });
  const options = f.options();
  const version = await f.api.upload(options);
  assert.deepEqual(version, { id: OPERATION, operationId: OPERATION, url: `https://${snapshot.previewSuffix}`,
    preview: { token: CAPABILITY, expiresAt: options.expiresAt, messageSha256: MESSAGE_SHA256 } });
  assert.deepEqual(f.state.saved, version);
  assert.deepEqual(f.events.slice(-3), ['saved', 'active', 'latest']);
  assert.equal(f.state.requests, 2);
});

test('exchanges a session capability only on the account preview host without forwarding the API bearer', async () => {
  const exchange = 'https://exchange.test-account.workers.dev/cdn-cgi/workers/preview/?token=session';
  let exchangeReads = 0;
  const f = fixture((url, init) => {
    if (url.pathname.endsWith('/subdomain/edge-preview')) return envelope({ token: SESSION_TOKEN, exchange_url: exchange });
    if (url.origin !== 'https://api.cloudflare.com') {
      exchangeReads++;
      assert.equal(url.href, exchange);
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      return Response.json({ token: 'expanded-session-token' });
    }
    assert.equal(new Headers(init.headers).get('cf-preview-upload-config-token'), 'expanded-session-token');
    return envelope({ preview_token: CAPABILITY });
  });
  await f.api.upload(f.options());
  assert.equal(exchangeReads, 1);
});

test('rejects off-account, malformed and non-HTTPS exchange locations before upload', async () => {
  for (const exchange_url of [
    'https://exchange.other-account.workers.dev/cdn-cgi/workers/preview/',
    'https://exchange.test-account.workers.dev.example/cdn-cgi/workers/preview/',
    'https://nested.exchange.test-account.workers.dev/cdn-cgi/workers/preview/',
    'http://exchange.test-account.workers.dev/cdn-cgi/workers/preview/',
    'https://user:password@exchange.test-account.workers.dev/cdn-cgi/workers/preview/',
    'https://exchange.test-account.workers.dev:8443/cdn-cgi/workers/preview/',
    'https://exchange.test-account.workers.dev/cdn-cgi/workers/preview/#fragment',
    'https://exchange.test-account.workers.dev/sign',
    null,
  ]) {
    const f = fixture((url, init) => {
      assert.ok(url.pathname.endsWith('/subdomain/edge-preview'));
      assert.equal(init.method, 'GET');
      return envelope({ token: SESSION_TOKEN, exchange_url });
    });
    await assert.rejects(f.api.upload(f.options()), /exchange URL is invalid/);
    assert.equal(f.state.requests, 1);
    assert.deepEqual(f.state.changes, []);
  }
});

test('does not follow redirects from the API or forward credentials through an exchange redirect', async () => {
  const denied = fixture(() => { throw new TypeError('redirect to https://untrusted.example rejected'); });
  await assert.rejects(denied.api.upload(denied.options()), /Cloudflare preview request failed/);
  assert.deepEqual(denied.state.changes, []);
  const exchanged = fixture((url, init) => {
    if (url.pathname.endsWith('/subdomain/edge-preview')) return envelope({ token: SESSION_TOKEN,
      exchange_url: 'https://exchange.test-account.workers.dev/cdn-cgi/workers/preview/' });
    if (url.origin !== 'https://api.cloudflare.com') throw new TypeError('redirect blocked');
    assert.equal(new Headers(init.headers).get('cf-preview-upload-config-token'), SESSION_TOKEN);
    return envelope({ preview_token: CAPABILITY });
  });
  await exchanged.api.upload(exchanged.options());
  assert.equal(exchanged.state.requests, 3);
});

test('validates the Worker host, message digest, short expiration and selected key before any request', async () => {
  const f = fixture(() => assert.fail('Invalid configuration made a request.'));
  for (const changes of [
    { snapshot: { ...snapshot, previewSuffix: 'another-worker.test-account.workers.dev' } },
    { snapshot: { ...snapshot, previewSuffix: `${snapshot.previewSuffix}.example` } },
    { snapshot: { ...snapshot, secretNames: ['UNRELATED_SECRET'] } },
    { messageSha256: 'not-a-message-hash' },
    { operationId: 'invalid-operation' },
    { expiresAt: Date.now() - 1 },
    { expiresAt: Date.now() + 121_000 },
    { expiresAt: Number.NaN },
    { bundle: '' },
  ]) await assert.rejects(f.api.upload({ ...f.options(), ...changes }), /configuration is invalid|host does not match/);
  assert.equal(f.state.requests, 0);
  assert.deepEqual(f.state.changes, []);
});

test('production and staged-version drift stop before upload, including drift after session creation', async () => {
  for (const check of ['failActiveAt', 'failLatestAt'] as const) {
    for (const iteration of [1, 2]) {
      const f = fixture();
      f.state[check] = iteration;
      await assert.rejects(f.api.upload(f.options()), /identity changed/);
      assert.equal(f.state.requests, iteration === 1 ? 0 : 1);
      assert.deepEqual(f.state.changes, []);
      assert.equal(f.state.saved, undefined);
    }
  }
});

test('persists the exact preview capability before post-upload identity checks can fail', async () => {
  for (const check of ['failActiveAt', 'failLatestAt'] as const) {
    const f = fixture();
    f.state[check] = 3;
    const options = f.options();
    await assert.rejects(f.api.upload(options), /identity changed/);
    assert.deepEqual(f.state.changes, [true]);
    assert.deepEqual(f.state.saved?.preview, { token: CAPABILITY, expiresAt: options.expiresAt, messageSha256: MESSAGE_SHA256 });
    assert.equal(f.state.saved?.url, `https://${snapshot.previewSuffix}`);
    assert.ok(f.events.lastIndexOf('saved') < f.events.lastIndexOf(check === 'failActiveAt' ? 'active' : 'latest'));
  }
});

test('definitively rejected uploads clear their marker while ambiguous outcomes cannot be rediscovered or retried blindly', async () => {
  for (const status of [403, 429, 500, 408]) {
    const f = fixture(url => url.pathname.endsWith('/subdomain/edge-preview') ? envelope({ token: SESSION_TOKEN })
      : Response.json({ success: false, errors: [{ code: 10000, message: `do not expose ${API_TOKEN}` }] }, { status }));
    await assert.rejects(f.api.upload(f.options()), error => error instanceof Error &&
      error.message === `Cloudflare preview request failed with HTTP ${status} (codes 10000).`);
    assert.deepEqual(f.state.changes, status === 403 || status === 429 ? [true, false] : [true]);
    assert.equal(f.state.saved, undefined);
    const requests = f.state.requests;
    assert.deepEqual(await f.api.findOperation({ operationId: OPERATION, snapshot }), []);
    assert.equal(f.state.requests, requests);
  }
  for (const preview_token of [undefined, '', 'token\nheader', 'x'.repeat(256 * 1024 + 1)]) {
    const f = fixture(url => url.pathname.endsWith('/subdomain/edge-preview') ? envelope({ token: SESSION_TOKEN }) : envelope({ preview_token }));
    await assert.rejects(f.api.upload(f.options()), /invalid preview capability/);
    assert.deepEqual(f.state.changes, [true]);
    assert.equal(f.state.saved, undefined);
  }
  const lost = fixture(url => {
    if (url.pathname.endsWith('/subdomain/edge-preview')) return envelope({ token: SESSION_TOKEN });
    throw new Error('response lost after preview upload acceptance');
  });
  await assert.rejects(lost.api.upload(lost.options()), /Cloudflare preview request failed/);
  assert.deepEqual(lost.state.changes, [true]);
  assert.equal(lost.state.saved, undefined);
  assert.deepEqual(await lost.api.findOperation({ operationId: OPERATION, snapshot }), []);
  assert.equal(lost.state.requests, 2);
});

test('bounds and cancels unreadable API responses without leaking response bodies or transport credentials', async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { pulls++; assert.ok(pulls <= 5); controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const f = fixture(() => new Response(stream));
  await assert.rejects(f.api.upload(f.options()), /Cloudflare preview request failed or returned an unreadable response/);
  assert.equal(pulls, 5); assert.equal(cancelled, true); assert.equal(stream.locked, false);
  assert.deepEqual(f.state.changes, []);
  const broken = fixture(() => { throw new Error(`https://untrusted.example/?key=${API_TOKEN}`); });
  await assert.rejects(broken.api.upload(broken.options()), error => error instanceof Error &&
    !error.message.includes(API_TOKEN) && !error.message.includes('https://'));
});

test('expired cleanup probes only the saved capability and requires a matching message attestation', async () => {
  const f = fixture((url, init) => {
    assert.equal(url.href, `https://${snapshot.previewSuffix}/sign`);
    assert.equal(init.method, 'POST');
    assert.deepEqual([...new Headers(init.headers)], [['cf-workers-preview-token', CAPABILITY]]);
    return expiredResponse();
  });
  const version = expiredVersion();
  assert.deepEqual(await f.api.verifyRemoved({ snapshot, version }), { expired: true, previewStatus: 410, productionUnchanged: true });
  await f.api.remove({ snapshot, version });
  assert.equal(f.state.requests, 2);
  assert.equal(f.state.preservationReads, 2);
  assert.equal(f.state.activeChecks, 0);
  assert.equal(f.state.latestChecks, 0);
});

test('an arbitrary 410, mismatched message or malformed expiry response cannot confirm cleanup', async () => {
  for (const response of [
    () => Response.json({ error: 'expired' }, { status: 200, headers: { 'X-Worker-Transaction-Message-Sha256': MESSAGE_SHA256 } }),
    () => expiredResponse('b'.repeat(64)),
    () => Response.json({ error: 'expired' }, { status: 410 }),
    () => Response.json({ error: 'expired', extra: true }, { status: 410, headers: { 'X-Worker-Transaction-Message-Sha256': MESSAGE_SHA256 } }),
    () => Response.json({ error: 'unrelated' }, { status: 410, headers: { 'X-Worker-Transaction-Message-Sha256': MESSAGE_SHA256 } }),
    () => new Response('expired', { status: 410, headers: { 'X-Worker-Transaction-Message-Sha256': MESSAGE_SHA256 } }),
  ]) {
    const f = fixture(response);
    await assert.rejects(f.api.verifyRemoved({ snapshot, version: expiredVersion() }), /expiration is not confirmed|Could not verify/);
    assert.equal(f.state.activeChecks, 0);
    assert.equal(f.state.latestChecks, 0);
    assert.equal(f.state.preservationReads, 0);
  }
});

test('cleanup rejects unexpired or changed preview identities before making a request', async () => {
  const f = fixture(() => assert.fail('Invalid cleanup identity made a request.'));
  const valid = expiredVersion();
  for (const version of [
    { ...valid, id: SOURCE },
    { ...valid, url: 'https://untrusted.example' },
    { ...valid, preview: { ...valid.preview!, token: '' } },
    { ...valid, preview: { ...valid.preview!, messageSha256: 'invalid' } },
    { ...valid, preview: { ...valid.preview!, expiresAt: 0 } },
    { ...valid, preview: { ...valid.preview!, expiresAt: Date.now() + 121_000 } },
    { ...valid, preview: { ...valid.preview!, expiresAt: Date.now() + 60_000 } },
  ]) await assert.rejects(f.api.verifyRemoved({ snapshot, version }), /identity or expiration is invalid|invalid preview capability|has not expired/);
  assert.equal(f.state.requests, 0);
});

test('expired signer cleanup records deployment drift and tolerates unrelated staged uploads', async () => {
  for (const productionUnchanged of [true, false]) {
    const f = fixture();
    f.state.productionUnchanged = productionUnchanged;
    f.state.failActiveAt = 1;
    f.state.failLatestAt = 1;
    assert.deepEqual(await f.api.verifyRemoved({ snapshot, version: expiredVersion() }), {
      expired: true, previewStatus: 410, productionUnchanged,
    });
    assert.equal(f.state.requests, 1);
    assert.equal(f.state.preservationReads, 1);
    assert.equal(f.state.activeChecks, 0);
    assert.equal(f.state.latestChecks, 0);
  }
});

test('cleanup resumes after provider capability expiration without creating a new preview', async () => {
  for (const productionUnchanged of [true, false]) {
    const f = fixture((url, init) => {
      assert.equal(url.href, `https://${snapshot.previewSuffix}/sign`);
      assert.equal(init.method, 'POST');
      assert.equal(init.body, undefined);
      assert.deepEqual([...new Headers(init.headers)], [['cf-workers-preview-token', CAPABILITY]]);
      return expiredCapabilityResponse();
    });
    f.state.productionUnchanged = productionUnchanged;
    const version = expiredVersion();
    version.preview!.expiresAt = Date.now() - 2 * 60 * 60_000;
    assert.deepEqual(await f.api.verifyRemoved({ snapshot, version }), { expired: true, previewStatus: 400, productionUnchanged });
    await f.api.remove({ snapshot, version });
    assert.equal(f.state.requests, 2);
    assert.equal(f.state.preservationReads, 2);
    assert.equal(f.state.activeChecks, 0);
    assert.equal(f.state.latestChecks, 0);
    assert.deepEqual(f.state.changes, []);
    assert.equal(f.state.saved, undefined);
  }
});

test('provider rejection cannot confirm cleanup before the saved signer deadline', async () => {
  const f = fixture(() => expiredCapabilityResponse());
  const version = expiredVersion();
  version.preview!.expiresAt = Date.now() + 60_000;
  await assert.rejects(f.api.verifyRemoved({ snapshot, version }), /has not expired/);
  assert.equal(f.state.requests, 0);
  assert.equal(f.state.preservationReads, 0);
});

test('generic errors and unrelated provider responses cannot confirm capability expiration', async () => {
  const body = '<html>Invalid Workers Preview configuration</html>';
  for (const response of [
    () => new Response('<html>Bad Request</html>', { status: 400, headers: { 'Content-Type': 'text/html' } }),
    () => new Response('<html>error code: 1031</html>', { status: 400, headers: { 'Content-Type': 'text/html' } }),
    () => new Response(body, { status: 400, headers: { 'Content-Type': 'text/plain' } }),
    () => new Response(body, { status: 400, headers: { 'Content-Type': 'application/json' } }),
    () => new Response(new TextEncoder().encode(body), { status: 400 }),
    () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    () => new Response(body, { status: 404, headers: { 'Content-Type': 'text/html' } }),
    () => new Response(body, { status: 410, headers: { 'Content-Type': 'text/html' } }),
    () => new Response(body, { status: 500, headers: { 'Content-Type': 'text/html' } }),
    () => Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'X-Worker-Transaction-Message-Sha256': MESSAGE_SHA256 } }),
  ]) {
    const f = fixture(response);
    await assert.rejects(f.api.verifyRemoved({ snapshot, version: expiredVersion() }), /expiration is not confirmed|Could not verify/);
    assert.equal(f.state.requests, 1);
    assert.equal(f.state.preservationReads, 0);
  }
});

test('cleanup bounds and cancels oversized provider error bodies before accepting their expiry marker', async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  chunk.set(new TextEncoder().encode('<html>Invalid Workers Preview configuration</html>'));
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { pulls++; assert.ok(pulls <= 5); controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const f = fixture(() => new Response(stream, { status: 400, headers: { 'Content-Type': 'text/html' } }));
  await assert.rejects(f.api.verifyRemoved({ snapshot, version: expiredVersion() }), /Could not verify/);
  assert.equal(pulls, 5);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
  assert.equal(f.state.preservationReads, 0);
});

test('cleanup retries after network or production metadata failures without accepting unverified evidence', async () => {
  const network = fixture(() => {
    if (network.state.requests === 1) throw new Error(`Unavailable preview ${CAPABILITY}`);
    return expiredCapabilityResponse();
  });
  const options = { snapshot, version: expiredVersion() };
  await assert.rejects(network.api.verifyRemoved(options), error => error instanceof Error &&
    /Could not verify/.test(error.message) && !error.message.includes(CAPABILITY));
  assert.equal(network.state.preservationReads, 0);
  assert.deepEqual(await network.api.verifyRemoved(options), { expired: true, previewStatus: 400, productionUnchanged: true });
  for (const response of [expiredResponse, expiredCapabilityResponse]) {
    const f = fixture(() => response());
    f.state.failPreservationAt = 1;
    await assert.rejects(f.api.verifyRemoved(options), /Production metadata unavailable/);
    assert.equal(f.state.preservationReads, 1);
    assert.deepEqual(await f.api.verifyRemoved(options), {
      expired: true, previewStatus: response === expiredResponse ? 410 : 400, productionUnchanged: true,
    });
    assert.equal(f.state.requests, 2);
    assert.equal(f.state.preservationReads, 2);
  }
});
