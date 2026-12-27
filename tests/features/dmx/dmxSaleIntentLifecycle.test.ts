import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceDmxMint } from '../../../src/ethereum/dmxMint.ts';
import { captureDmxMintWallet, createDmxSaleSession, type DmxSaleIntent, type DmxSaleState } from '../../../src/ethereum/dmxSaleIntent.ts';

const disconnected = { status: 'disconnected', address: null, provider: null, error: null, ready: true, cancel() {}, connect() {} } as const;
const connected = { ...disconnected, status: 'connected', address: '0x' + '1'.repeat(40), provider: { request: async () => [] } } as const;
const mint = Object.freeze({
  kind: 'mint', chainId: 1, quantity: 3, priceWei: '123', opener: null, wallet: captureDmxMintWallet(disconnected),
} satisfies DmxSaleIntent);
const checkout = { kind: 'checkout', quantity: 2, unitAmountCents: 19900, authSubject: null } satisfies DmxSaleIntent;
const config = {
  chainId: 1, collectionAddress: 'collection', controllerAddress: 'controller', saleOpen: true,
  remaining: 10, maxQuantity: 15, storefrontVisible: true, priceWei: mint.priceWei,
} as const;
const context = { chainId: 1, config, wallet: connected, recoveryNeeded: false, offers: { selection: undefined, ready: () => true } } as const;

function fixture() {
  const phases: string[] = [];
  const session = createDmxSaleSession(state => phases.push(state.phase));
  function phase<T extends DmxSaleState['phase']>(expected: T) {
    const state = session.current;
    assert.equal(state.phase, expected);
    return state as DmxSaleState & { phase: T };
  }
  return { session, phases, phase };
}

test('a queued mint binds its first wallet without changing the original quote', () => {
  const { session, phase } = fixture();
  session.start(mint);
  const initial = phase('queued');
  session.observe(disconnected, false);
  assert.equal(session.current, initial);
  session.observe({ ...disconnected, status: 'choosing' }, false);
  assert.deepEqual(phase('queued').intent, { ...mint, wallet: { stage: 'connecting' } });
  session.observe(connected, false);
  const bound = phase('queued');
  assert.deepEqual(bound.intent, { ...mint, wallet: { stage: 'bound', address: connected.address, provider: connected.provider } });
  session.observe(connected, false);
  assert.equal(session.current, bound);
  assert.equal(session.wait(initial), false);
  const error = session.observe({ ...connected, provider: { ...connected.provider } }, false);
  assert.match(error || '', /wallet changed/);
  phase('idle');
  assert.equal(session.wait(bound), false);
});

test('a cancelled connection still stops a queued mint after restoration and leaves checkout alone', () => {
  const { session, phase } = fixture();
  session.start(mint);
  session.observe({ ...disconnected, status: 'connecting' }, false);
  const connecting = phase('queued');
  session.observe({ ...disconnected, status: 'restoring' }, false);
  assert.equal(session.current, connecting);
  const cancelled = { ...disconnected, error: 'Connection cancelled' };
  assert.equal(session.observe(cancelled, false), cancelled.error);
  phase('idle');
  session.start(checkout);
  session.observe(cancelled, false);
  assert.equal(phase('queued').intent, checkout);
  session.observe(cancelled, true);
  phase('idle');
});

test('the first loaded sale stays bound while the buyer connects', () => {
  const { session, phase } = fixture();
  session.start(mint);
  session.wait(phase('queued'));
  advanceDmxMint(session, phase('waiting'), { ...context, wallet: disconnected });
  session.observe(connected, false);
  const changed = { ...config, controllerAddress: 'replacement' };
  assert.match(advanceDmxMint(session, phase('waiting'), { ...context, config: changed })?.toString() ?? '', /sale changed/i);
  phase('idle');
});

for (const dispatched of [false, true]) {
  test(`departure ${dispatched ? 'preserves a dispatched mint' : 'aborts an unsent mint'} and ignores stale callbacks`, () => {
    const { session, phases, phase } = fixture();
    const intent = { ...mint, config, wallet: captureDmxMintWallet(connected) };
    assert.equal(session.start(intent), true);
    assert.equal(session.start(checkout), false);
    session.wait(phase('queued'));
    const waiting = phase('waiting');
    const attempt = advanceDmxMint(session, waiting, context);
    assert.ok(attempt && typeof attempt !== 'string');
    assert.equal(attempt.quote.quantity, mint.quantity);
    assert.equal(advanceDmxMint(session, waiting, context), undefined);
    if (dispatched) attempt.dispatch();
    session.cancel(connected);
    assert.equal(attempt.signal.aborted, !dispatched);
    assert.throws(attempt.dispatch);
    attempt.finish();
    assert.deepEqual(phases, ['queued', 'waiting', 'preparing', ...(dispatched ? ['dispatched'] : []), 'idle']);
    session.start(checkout);
    attempt.finish();
    assert.equal(phase('queued').intent, checkout);
  });
}

test('a late Stripe completion cannot release a new checkout after navigation', async () => {
  const { session, phase } = fixture();
  const previous = Promise.withResolvers<void>();
  session.start(checkout);
  session.checkout(phase('queued'), () => previous.promise);
  phase('checkout');
  session.cancel(connected);
  session.start(checkout);
  const pending = Promise.withResolvers<void>();
  session.checkout(phase('queued'), () => pending.promise);
  const second = phase('checkout');
  previous.resolve();
  await previous.promise;
  assert.equal(session.current, second);
  pending.resolve();
  await pending.promise;
  phase('idle');
});
