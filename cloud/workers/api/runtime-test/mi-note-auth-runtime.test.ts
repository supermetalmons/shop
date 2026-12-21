import { readApiHarnessConfig } from '../../../../scripts/shared/workerConfig.ts';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { privateKeyToAccount } from 'viem/accounts';
import { createTestHarness } from 'wrangler';
import {
  MI_NOTE_AUTH_CHALLENGE_PATH, MI_NOTE_AUTH_LOGOUT_PATH, MI_NOTE_AUTH_VERIFY_PATH, MI_NOTE_SESSION_HEADER,
  type MiNoteEthereumChallenge, type MiNoteEthereumSession,
} from '../../../../shared/miNoteAuth.ts';

test('Mi Note verification signs, consumes, scopes, and revokes proofs in workerd', { timeout: 60_000 }, async () => {
  const production = await readApiHarnessConfig();
  const config = {
    ...production, main: resolve('cloud/workers/api/src/index.ts'),
  };
  delete config.routes;
  delete config.secrets;
  delete config.services;
  const server = createTestHarness({ root: resolve('.'), workers: [{ config }] });
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('OPS_DB');
    const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const address = account.address.toLowerCase();
    const headers = { Origin: 'https://mons.shop', 'X-Mons-CSRF': '1', 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.2' };
    const post = (path: string, body: unknown, token?: string) => worker.fetch(`https://mons.shop${path}`, {
      method: 'POST', headers: { ...headers, ...(token ? { [MI_NOTE_SESSION_HEADER]: token } : {}) }, body: JSON.stringify(body),
    });
    const challengeResponse = await post(MI_NOTE_AUTH_CHALLENGE_PATH, { preorderId: 'mi_note_cards_devnet', address, chainId: 1 });
    assert.equal(challengeResponse.status, 200);
    assert.equal(challengeResponse.headers.get('Cache-Control'), 'no-store');
    const challenge = await challengeResponse.json() as MiNoteEthereumChallenge;
    const proof = { challengeId: challenge.challengeId, signature: await account.signMessage({ message: challenge.message }) };
    const results = await Promise.all([post(MI_NOTE_AUTH_VERIFY_PATH, proof), post(MI_NOTE_AUTH_VERIFY_PATH, proof)]);
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
    const session = await results.find((response) => response.ok)!.json() as MiNoteEthereumSession;
    assert.equal(session.address, address);
    const env = await worker.getEnv();
    assert.equal((await env.OPS_DB.prepare('SELECT COUNT(*) AS count FROM mi_note_auth_sessions').first<{ count: number }>())?.count, 1);
    const mismatched = await worker.fetch('https://mons.shop/mi-note-cards?preorderId=mi_note_cards', {
      headers: { ...headers, [MI_NOTE_SESSION_HEADER]: session.token },
    });
    assert.equal(mismatched.status, 401);
    const preflight = await worker.fetch('https://mons.shop/preorders/availability', { method: 'OPTIONS', headers });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('Access-Control-Allow-Headers') || '', /X-Mi-Note-Session/);
    assert.equal((await post(MI_NOTE_AUTH_LOGOUT_PATH, {}, session.token)).status, 200);
    assert.equal((await env.OPS_DB.prepare('SELECT COUNT(*) AS count FROM mi_note_auth_sessions').first<{ count: number }>())?.count, 0);
  } finally { await server.close(); }
});
