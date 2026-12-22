import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceDmxSaleQueue, captureDmxMintWallet, idleDmxQueue, type DmxSaleIntent } from '../src/ethereum/dmxSaleIntent.ts';

const disconnected = { status: 'disconnected', address: null, provider: null, error: null } as const;
const connected = { status: 'connected', address: '0x' + '1'.repeat(40), provider: { request: async () => [] }, error: null } as const;
const mint = Object.freeze({
  kind: 'mint', mintAction: 'mint', chainId: 1, quantity: 3, priceWei: '123', opener: null, wallet: captureDmxMintWallet(disconnected),
} satisfies DmxSaleIntent);

test('a queued mint can bind its wallet once without changing its original quote', () => {
  assert.equal(advanceDmxSaleQueue(mint, disconnected, false).next, mint);
  const { next: connecting } = advanceDmxSaleQueue(mint, { ...disconnected, status: 'choosing' }, false);
  assert.deepEqual(connecting, { ...mint, wallet: { stage: 'connecting' } });
  const { next: bound } = advanceDmxSaleQueue(connecting, connected, false);
  assert.deepEqual(bound, { ...mint, wallet: { stage: 'bound', address: connected.address, provider: connected.provider } });
  assert.equal(advanceDmxSaleQueue(bound, connected, false).next, bound);
  const changed = advanceDmxSaleQueue(bound, { ...connected, provider: { ...connected.provider } }, false);
  assert.equal(changed.next, idleDmxQueue);
  assert.match(changed.error ?? '', /wallet changed/);
  assert.equal(advanceDmxSaleQueue(changed.next, connected, false).next, idleDmxQueue);
});

test('a cancelled connection still stops a queued mint after restoration and leaves checkout alone', () => {
  const { next } = advanceDmxSaleQueue(mint, { ...disconnected, status: 'connecting' }, false);
  const restoring = { ...disconnected, status: 'restoring' } as const;
  assert.equal(advanceDmxSaleQueue(next, restoring, false).next, next);
  const cancelled = { ...disconnected, error: 'Connection cancelled' };
  assert.deepEqual(advanceDmxSaleQueue(next, cancelled, false), { next: idleDmxQueue, error: cancelled.error });
  const checkout: DmxSaleIntent = { kind: 'checkout', quantity: 2, unitAmountCents: 19900, authSubject: null };
  assert.equal(advanceDmxSaleQueue(checkout, cancelled, false).next, checkout);
  assert.equal(advanceDmxSaleQueue(checkout, cancelled, true).next, idleDmxQueue);
});
