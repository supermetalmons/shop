import assert from 'node:assert/strict';
import type { AuthenticatedApiPath } from '../../shared/api/contracts.ts';
import { requestProfileApi, type AuthenticatedApiCall } from '../../src/api/transport.ts';

export function workerApiCall(
  credential: { authSubject: string; token?: string },
  dispatch: (path: AuthenticatedApiPath, request: Request) => Promise<{ response: Response }>,
): AuthenticatedApiCall {
  return ({ path, timeoutMs }, body, capture, options) => requestProfileApi(path, body, {
    origin: () => 'https://api.mons.shop',
    getCredential: async () => credential,
    timeoutMs,
    fetch: async (url, init) => {
      const request = new Request(url, init);
      request.headers.set('Origin', 'https://mons.shop');
      assert.equal(new URL(request.url).pathname, path);
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.get('X-Mons-CSRF'), '1');
      return (await dispatch(path, request)).response;
    },
  }, capture, options);
}
