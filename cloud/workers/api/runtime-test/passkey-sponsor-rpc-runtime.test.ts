import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

test('workerd sponsor RPC preserves permanent rejections, retry budgets and safe public messages', { timeout: 30_000 }, async t => {
  const source = `
    import { DurableObject } from 'cloudflare:workers';
    import { EthereumApiError, ethereumErrorResponse } from './cloud/workers/api/src/ethereumError.ts';
    import { passkeySponsorRpc } from './cloud/workers/api/src/passkeySponsorRpc.ts';
    export class Sponsor extends DurableObject {
      async rejected({ code, message, name }) {
        const error = new EthereumApiError(code, message, { private: 'internal details' });
        if (name) error.name = name;
        throw error;
      }
    }
    export default { async fetch(request, env) {
      const input = await request.json();
      try {
        await passkeySponsorRpc(env, sponsor => sponsor.rejected(input));
        return new Response(null, { status: 200 });
      } catch (error) { return ethereumErrorResponse(error); }
    } };
  `;
  const bundle = await build({ stdin: { contents: source, resolveDir: resolve('.'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers'] });
  const runtime = new Miniflare({ workers: [{ config: {
    name: 'passkey-sponsor-rpc', compatibilityDate: '2026-08-08',
    manifest: { mainModule: 'test.mjs', modulesRoot: resolve('.'), modules: { 'test.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } } },
    env: { PASSKEY_SAFE_SPONSOR: { type: 'durable-object', worker: 'passkey-sponsor-rpc', exportName: 'Sponsor' } },
    exports: { Sponsor: { type: 'durable-object', storage: 'sqlite' } },
  } }] });
  t.after(() => runtime.dispose());
  for (const [status, code, sent, expected, name] of [
    [409, 'failed-precondition', 'This NFC claim already sponsored a wallet.', 'This NFC claim already sponsored a wallet.', 'EthereumApiError'],
    [429, 'resource-exhausted', 'The wallet sponsorship budget is temporarily unavailable.', 'The wallet sponsorship budget is temporarily unavailable.', 'EthereumApiError'],
    [409, 'failed-precondition', 'private backend details', 'The wallet could not complete this operation.', 'EthereumApiError'],
    [503, 'not-a-code', 'private backend details', 'Passkey wallet service is temporarily unavailable.', 'EthereumApiError'],
    [503, 'failed-precondition', 'private backend details', 'Passkey wallet service is temporarily unavailable.', 'UntrustedError'],
  ] as const) {
    const response = await runtime.dispatchFetch('https://test.invalid/', { method: 'POST', body: JSON.stringify({ code, message: sent, name }) });
    const publicError = (await response.json() as { error: { message: string } }).error;
    assert.equal(response.status, status, JSON.stringify(publicError));
    assert.deepEqual(publicError, { code: status === 503 ? 'unavailable' : code, message: expected });
    if (status === 429) assert.equal(response.headers.get('Retry-After'), '60');
  }
  const message = 'This sponsored claim failed. Connect an Ethereum wallet to try again.';
  const response = await runtime.dispatchFetch('https://test.invalid/',{method:'POST', body:JSON.stringify({
    code:'failed-precondition',message,name:'EthereumApiError',
  })});
  assert.equal(response.status,409);
  assert.deepEqual((await response.json() as {error:unknown}).error,{
    code:'failed-precondition',message,details:{kind:'sponsorship-limit',claimAccepted:false},
  });
});
