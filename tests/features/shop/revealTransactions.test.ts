import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import type { RevealReconciliationOutcome } from '../../../src/shop/reveal.ts';
import type { ShopRevealOptions } from '../../../src/shop/reveal/contracts.ts';

const dropId = 'mi_note_cards';
const publicKey = new PublicKey(new Uint8Array(32).fill(7));
const connection = {};
const options = {
  publicKey,
  getDropConnection: (id: string) => { assert.equal(id, dropId); return connection; },
} as ShopRevealOptions;
const submission = { signature: 'pending' };
const unknown = new Error('submission unknown');
const runtime = {
  revealDudes: async () => { throw unknown; },
  revealDudesSubmissionUnknownDetails: (error: unknown, id: string) =>
    error === unknown && id === dropId ? { submission } : null,
  reconcileSubmittedTransaction: async (): Promise<RevealReconciliationOutcome> => 'confirmed',
};
const bridge = '__revealTransactionsTest';
Object.defineProperty(globalThis, bridge, { configurable: true, value: runtime });
const mockModule = `
  const runtime = globalThis.${bridge};
  export const { revealDudesSubmissionUnknownDetails, recoverAlreadyProcessedAccounts } = runtime;
  export const revealDudes = (...args) => runtime.revealDudes(...args);
  export const reconcileSubmittedTransaction = (...args) => runtime.reconcileSubmittedTransaction(...args);
`;
const imports = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/shop/reveal/transactions.ts') &&
      (specifier === '../../api/commerce' || specifier === '../../lib/solana')) {
      return { url: `data:text/javascript,${encodeURIComponent(mockModule)}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { requestBoxReveal } = await import('../../../src/shop/reveal/transactions.ts');
imports.deregister();
Reflect.deleteProperty(globalThis, bridge);

for (const outcome of ['failed', 'expired', 'unknown'] as const) {
  test(`reconciliation reporting ${outcome} preserves the original error without another reveal`, async t => {
    const reveal = t.mock.method(runtime, 'revealDudes');
    const recovery = t.mock.method(runtime, 'reconcileSubmittedTransaction', async () => outcome);
    const { signal } = new AbortController();
    await assert.rejects(requestBoxReveal(options, 'box', dropId, { signal, isCurrent: () => true }), error => error === unknown);
    assert.equal(reveal.mock.callCount(), 1);
    assert.deepEqual(reveal.mock.calls[0].arguments, [publicKey.toBase58(), 'box', dropId]);
    assert.deepEqual(recovery.mock.calls[0].arguments, [connection, submission, { signal, detectExpiry: false, timeoutMs: 75_000 }]);
  });
}

test('an abort during reconciliation suppresses acknowledgement even after confirmation', async t => {
  const controller = new AbortController();
  const reveal = t.mock.method(runtime, 'revealDudes');
  t.mock.method(runtime, 'reconcileSubmittedTransaction', async () => {
    controller.abort();
    return 'confirmed';
  });
  assert.equal(await requestBoxReveal(options, 'box', dropId, { signal: controller.signal, isCurrent: () => true }), null);
  assert.equal(reveal.mock.callCount(), 1);
});

for (const stale of [true, false]) {
  test(`a second ambiguous response from a ${stale ? 'stale' : 'current'} request stops recovery`, async t => {
    let current = true;
    const reveal = t.mock.method(runtime, 'revealDudes');
    reveal.mock.mockImplementationOnce(async () => { current = !stale; throw unknown; }, 1);
    const recovery = t.mock.method(runtime, 'reconcileSubmittedTransaction');
    const { signal } = new AbortController();
    const response = requestBoxReveal(options, 'box', dropId, { signal, isCurrent: () => current });
    if (stale) assert.equal(await response, null);
    else await assert.rejects(response, error => error === unknown);
    assert.equal(reveal.mock.callCount(), 2);
    assert.equal(recovery.mock.callCount(), 1);
  });
}
