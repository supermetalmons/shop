import assert from 'node:assert/strict';
import test from 'node:test';
import { passkeyWalletRoutes } from '../../../../shared/api/passkeyWallet.ts';
import { tarotPasskeyRoutes } from '../../../../shared/api/tarot.ts';
import { activateLocalCommerce, initializeLocalCommerce } from '../../../../scripts/shared/localCommerce.ts';
import { createD1RuntimeServer } from './d1Runtime.ts';

test('the local passkey fixture reaches request validation on Commerce-gated routes', async t => {
  const server = await createD1RuntimeServer();
  t.after(() => server.close());
  await server.listen();
  const worker = server.getWorker<Env>('mons-shop-api');
  const { COMMERCE_DB: db } = await worker.getEnv();
  await initializeLocalCommerce(db);
  assert.equal(await db.prepare('SELECT 1 FROM commerce_authority_control_lease').first(), null);
  await assert.rejects(activateLocalCommerce(db), /freshly migrated/);

  for (const { path } of [tarotPasskeyRoutes.claim, tarotPasskeyRoutes.submit,
    passkeyWalletRoutes['transfer/submit'], passkeyWalletRoutes['transfer/status']]) {
    const response = await worker.fetch(`https://api.mons.shop${path}`, {
      method: 'POST',
      headers: { Origin: 'https://mons.shop', 'X-Mons-CSRF': '1', 'CF-Connecting-IP': '192.0.2.42', 'Content-Type': 'application/json' },
      body: 'null',
    });
    assert.equal(response.status, 400, path);
    assert.equal((await response.json() as { error: { code: string } }).error.code, 'invalid-argument', path);
  }
});
