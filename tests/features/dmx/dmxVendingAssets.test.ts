import assert from 'node:assert/strict';
import test, { after, afterEach, type TestContext } from 'node:test';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
const { act, cleanup, renderHook } = await import('@testing-library/react');
const { useDmxVendingArt } = await import('../../../src/ethereum/useDmxVendingArt.tsx');
const { dmxAssetLoadTimeout } = await import('../../../src/ethereum/dmxVendingMedia.ts');
Object.defineProperty(dom.window.HTMLImageElement.prototype, 'decode', { configurable: true, writable: true, value: async () => {} });

afterEach(cleanup);
after(() => dom.window.close());

function captureDecodes(t: TestContext) {
  const decodes: Array<{ image: HTMLImageElement; request: PromiseWithResolvers<void> }> = [];
  t.mock.method(dom.window.HTMLImageElement.prototype, 'decode', function (this: HTMLImageElement) {
    const request = Promise.withResolvers<void>();
    decodes.push({ image: this, request });
    return request.promise;
  });
  return decodes;
}

test('artwork recovers automatically after repeated failures and offline pauses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  let online = true;
  t.mock.getter(dom.window.Navigator.prototype, 'onLine', () => online);
  const decodes = captureDecodes(t);
  const { result } = renderHook(() => useDmxVendingArt(63));
  await act(async () => {});
  await act(async () => decodes[0].request.reject(new Error('CDN unavailable')));

  online = false;
  await tick(500);
  assert.equal(decodes.length, 1);
  online = true;
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(decodes.length, 2);
  await act(async () => decodes[1].request.reject(new Error('CDN unavailable')));

  online = false;
  await tick(20_000);
  assert.equal(decodes.length, 2);
  online = true;
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(decodes.length, 3);
  await act(async () => decodes[2].request.reject(new Error('CDN unavailable')));
  assert.equal(result.current.failed, true);

  await tick(9_999);
  assert.equal(decodes.length, 3);
  await tick(1);
  assert.equal(decodes.length, 4);
  assert.match(decodes[3].image.src, /\/63\.webp\?retry=/);
  await act(async () => decodes[3].request.resolve());
  assert.equal(result.current.failed, false);
  assert.equal(result.current.face, decodes[3].image);
  await tick(60_000);
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(decodes.length, 4);
});

test('a hung artwork request recovers without accepting its late completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  const decodes = captureDecodes(t);
  const { result } = renderHook(() => useDmxVendingArt(63));
  await act(async () => {});
  await tick(dmxAssetLoadTimeout - 1);
  assert.equal(decodes.length, 1);
  assert.match(decodes[0].image.src, /\/63\.webp$/);
  await tick(1);
  assert.equal(decodes[0].image.hasAttribute('src'), false);
  await tick(1_000);
  assert.equal(decodes.length, 2);
  await act(async () => decodes[1].request.resolve());
  assert.equal(result.current.face, decodes[1].image);

  await act(async () => decodes[0].request.resolve());
  assert.equal(result.current.face, decodes[1].image);
  assert.equal(result.current.faces.get(63), decodes[1].image);
  await tick(60_000);
  assert.equal(decodes.length, 2);
  assert.equal(result.current.failed, false);
});

test('changing the artwork or unmounting cancels old requests and scheduled retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  const decodes = captureDecodes(t);
  const view = renderHook((id: number) => useDmxVendingArt(id), { initialProps: 63 });
  await act(async () => {});
  await act(async () => { view.rerender(27); });
  assert.equal(decodes.length, 2);
  assert.equal(decodes[0].image.hasAttribute('src'), false);
  await act(async () => decodes[0].request.resolve());
  assert.equal(view.result.current.face, undefined);
  assert.equal(view.result.current.faces.has(63), false);

  await act(async () => decodes[1].request.reject(new Error('CDN unavailable')));
  await act(async () => { view.rerender(52); });
  assert.equal(decodes.length, 3);
  await act(async () => decodes[2].request.resolve());
  await tick(60_000);
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(decodes.length, 3);
  assert.deepEqual([...view.result.current.faces.keys()], [52]);

  await act(async () => { view.rerender(75); });
  assert.equal(decodes.length, 4);
  await act(async () => decodes[3].request.reject(new Error('CDN unavailable')));
  view.unmount();
  await tick(60_000);
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(decodes.length, 4);
});
