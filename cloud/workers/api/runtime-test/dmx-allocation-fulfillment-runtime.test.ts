import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.ts';
import { createStripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.ts';
import { dmxStripeAllocatorName } from '../src/dmxStripeAllocation.ts';

test('a DMX allocator alarm resumes the original fulfillment job through the native queue', { timeout: 30_000 }, async t => {
  const name = 'dmx-allocation-runtime';
  const queue = 'test-stripe-fulfillment';
  const objectName = dmxStripeAllocatorName(1);
  const source = `
    export { DmxStripeAllocatorObject } from './cloud/workers/api/src/dmxStripeAllocatorObject.ts';
    export default {
      async fetch(request, env) {
        const { input, job } = await request.json();
        return Response.json(await env.DMX_STRIPE_ALLOCATOR.getByName('${objectName}').allocate(input, job));
      },
      async queue(batch, env) {
        for (const message of batch.messages) {
          await env.RECEIVED.prepare('INSERT INTO received VALUES (?)').bind(JSON.stringify(message.body)).run();
        }
      }
    };
  `;
  const bundle = await build({ stdin: { contents: source, resolveDir: resolve('.') }, bundle: true,
    write: false, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers', 'node:*'] });
  const runtime = new Miniflare({ unsafeInspectDurableObjects: true, workers: [{ config: {
    name, compatibilityDate: '2026-08-08', compatibilityFlags: ['nodejs_compat'],
    manifest: { mainModule: 'dmx.mjs', modulesRoot: resolve('.'), modules: {
      'dmx.mjs': { type: 'esm', contents: bundle.outputFiles[0].text },
    } },
    triggers: [{ type: 'queue', name: queue, maxBatchSize: 1, maxBatchTimeout: 1 }],
    env: {
      DMX_STRIPE_ALLOCATOR: { type: 'durable-object', worker: name, exportName: 'DmxStripeAllocatorObject' },
      STRIPE_FULFILLMENT_QUEUE: { type: 'queue', name: queue },
      RECEIVED: { type: 'd1', id: 'received' },
    },
    exports: { DmxStripeAllocatorObject: { type: 'durable-object', storage: 'sqlite' } },
  }, dev: { outboundService: { type: 'fetcher', handler: () => assert.fail('Unknown controllers must fail before any RPC') } } }] });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('RECEIVED', name);
  await db.prepare('CREATE TABLE received(body TEXT NOT NULL)').run();
  const { dropId, collectionAddress } = dmxStripeNetwork(1);
  const input = { chainId: 1, collectionAddress, controllerAddress: `0x${'12'.repeat(20)}`, sessionId: 'cs_live_runtime', quantity: 1 };
  const job = createStripeCheckoutFulfillmentJobV1({ dropId, sessionId: input.sessionId,
    stripeEventId: 'evt_runtime', stripeEventType: 'checkout.session.completed', enqueuedAtMs: 1 });
  const allocate = async () => {
    const response = await runtime.dispatchFetch('https://dmx.test/', { method: 'POST', body: JSON.stringify({ input, job }) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  assert.deepEqual(await allocate(), { status: 'pending', fulfillmentScheduled: true });
  let delivered: string | null = null;
  for (let attempt = 0; !delivered && attempt < 200; attempt++) {
    await sleep(50);
    delivered = await db.prepare('SELECT body FROM received').first<string>('body');
  }
  assert.ok(delivered);
  const message = JSON.parse(delivered);
  assert.ok(message.enqueuedAtMs > job.enqueuedAtMs);
  assert.deepEqual({ ...message, enqueuedAtMs: job.enqueuedAtMs }, job);
  const storage = await runtime.unsafeGetDurableObjectStorage(name, 'DmxStripeAllocatorObject', { name: objectName });
  assert.deepEqual(await storage.exec('SELECT order_id FROM allocation_fulfillment'), []);
  await runtime.unsafeEvictDurableObject(name, 'DmxStripeAllocatorObject', { name: objectName });
  assert.deepEqual(await allocate(), { status: 'failed', reason: 'This payment identifies an unknown DMX sale.' });
});
