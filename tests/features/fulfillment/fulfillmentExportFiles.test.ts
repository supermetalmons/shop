import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import JSZip from 'jszip';
import QRCode from 'qrcode';
import { buildSecretCodePngBlob, buildSecretCodesZipBlob } from '../../../src/fulfillment/exportFiles.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
after(() => dom.window.close());

const entry = {
  orderId: 'drop:1', filename: '1-1.png', claimUrl: 'https://example.test/claim', secretCode: 'TEST',
  previewImages: [{ src: 'https://example.test/preview.png' }],
};

function fixture(t: TestContext, png = () => 'png') {
  const images: HTMLImageElement[] = [];
  const started = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'Image', function () {
    const image = document.createElement('img');
    Object.defineProperties(image, {
      src: { value: '', writable: true }, complete: { value: false },
      naturalWidth: { value: 64 }, naturalHeight: { value: 64 },
    });
    images.push(image);
    started.resolve();
    return image;
  });
  t.mock.method(QRCode, 'toCanvas', (async () => {}) as never);
  const canvas = dom.window.HTMLCanvasElement.prototype;
  t.mock.method(canvas, 'getContext', (() => ({
    drawImage() {}, fillRect() {}, fillText() {}, save() {}, restore() {}, measureText: () => ({ width: 10 }),
  })) as never);
  t.mock.method(canvas, 'toBlob', (callback: BlobCallback) => callback(new Blob([png()])));
  return { images, started: started.promise };
}

test('cancelling a ZIP releases all active preview images and skips later entries', async t => {
  const { images, started } = fixture(t);
  const controller = new AbortController();
  const previews = [...entry.previewImages, { src: 'https://example.test/other.png' }];
  const pending = buildSecretCodesZipBlob([{ ...entry, previewImages: previews }, entry], undefined, controller.signal);
  await started;
  assert.equal(images.length, 2);
  controller.abort();
  await assert.rejects(pending, controller.signal.reason);
  for (const image of images) {
    assert.equal(image.src, '');
    assert.equal(image.onload, null);
    assert.equal(image.onerror, null);
  }
  assert.equal(images.length, 2);
});

test('cancelling a single PNG during retry backoff clears the timer without fetching again', async t => {
  const { images, started } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clear = t.mock.method(window, 'clearTimeout');
  const controller = new AbortController();
  const pending = buildSecretCodePngBlob(entry, controller.signal);
  await started;
  images[0].dispatchEvent(new window.Event('error'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(clear.mock.callCount(), 1);
  controller.abort(new Error('selection changed'));
  await assert.rejects(pending, controller.signal.reason);
  assert.equal(clear.mock.callCount(), 2);
  t.mock.timers.tick(60_000);
  assert.equal(images.length, 1);
});

test('a transient preview failure still retries and the ZIP reuses the successful image', async t => {
  const { images, started } = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = buildSecretCodesZipBlob([entry, { ...entry, filename: '2-1.png' }]);
  await started;
  images[0].dispatchEvent(new window.Event('error'));
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(400);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(images.length, 2);
  images[1].dispatchEvent(new window.Event('load'));
  const zip = await JSZip.loadAsync(await (await pending).arrayBuffer());
  assert.deepEqual(Object.keys(zip.files), ['1-1.png', '2-1.png']);
  assert.equal(images.length, 2);
});

test('an abort during final ZIP assembly rejects instead of returning an archive', async t => {
  fixture(t);
  const controller = new AbortController();
  const pending = buildSecretCodesZipBlob([{ ...entry, previewImages: [] }], percent => {
    if (percent > 95) controller.abort();
  }, controller.signal);
  await assert.rejects(pending, { name: 'AbortError' });
});

function entries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...entry, filename: `${index + 1}.png`, previewImages: [],
  }));
}

async function contents(blob: Blob) {
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  return Promise.all(Object.values(zip.files).map(async file => [file.name, await file.async('string')]));
}

test('ZIPs split by rendered bytes and keep exact-boundary entries, filenames and global progress', async t => {
  const pngs = ['aa', 'bbbb', 'ccccc', 'dd', 'eee'];
  let rendered = 0;
  fixture(t, () => pngs[rendered++]);
  const progress: number[] = [];
  const parts: string[][][] = [];
  const completed: number[] = [];
  const last = await buildSecretCodesZipBlob(entries(pngs.length), percent => progress.push(percent), undefined, {
    maxPngBytes: 6,
    async onPart(blob, through) {
      completed.push(through);
      parts.push(await contents(blob));
      assert.equal(rendered, through + 1);
    },
  });
  parts.push(await contents(last));
  assert.deepEqual(completed, [2, 3]);
  assert.deepEqual(parts, [
    [['1.png', 'aa'], ['2.png', 'bbbb']],
    [['3.png', 'ccccc']],
    [['4.png', 'dd'], ['5.png', 'eee']],
  ]);
  assert.equal(rendered, pngs.length);
  assert.equal(progress[0], 0);
  assert.equal(progress.at(-1), 100);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
});

test('ZIP overflow fails before emitting an oversized image or silently dropping a part', async t => {
  fixture(t);
  assert.equal((await contents(await buildSecretCodesZipBlob(entries(2), undefined, undefined, { maxPngBytes: 6 }))).length, 2);
  await assert.rejects(buildSecretCodesZipBlob(entries(3), undefined, undefined, { maxPngBytes: 6 }), /single ZIP/);
  await assert.rejects(buildSecretCodesZipBlob(entries(1), undefined, undefined, {
    maxPngBytes: 2, onPart: async () => assert.fail('Unexpected empty part'),
  }), /single PNG/);
});

test('cancellation or failure while saving a completed ZIP prevents later parts', async t => {
  let rendered = 0;
  fixture(t, () => { rendered++; return 'png'; });
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const pending = buildSecretCodesZipBlob(entries(5), undefined, controller.signal, {
    maxPngBytes: 3,
    onPart: async () => { ready.resolve(); return new Promise<void>(() => {}); },
  });
  await ready.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(rendered, 2);
  await assert.rejects(buildSecretCodesZipBlob(entries(5), undefined, undefined, {
    maxPngBytes: 3, onPart: async () => { throw new Error('Save failed'); },
  }), /Save failed/);
  assert.equal(rendered, 4);
});
