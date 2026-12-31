import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import * as THREE from 'three';
import { disposeObject3D } from '../../../src/lib/disposeObject3D.ts';
import { createWebGLRuntime } from '../../../src/lib/webglRuntime.ts';
import { setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
after(() => dom.window.close());

test('each frame coalesces requests, accepts handle zero and can schedule its next draw', t => {
  const pending = new Map<number, FrameRequestCallback>();
  let handle = 0;
  t.mock.method(window, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
    pending.set(handle, callback);
    return handle++;
  });
  t.mock.method(window, 'cancelAnimationFrame', (id: number) => { pending.delete(id); });
  const runtime = createWebGLRuntime();
  const times: number[] = [];
  const draw = runtime.frame(now => {
    times.push(now);
    draw.request();
  });
  const calibration = runtime.frame(() => assert.fail('Cancelled calibration ran'));
  draw.request();
  draw.request();
  calibration.request();
  assert.deepEqual([...pending.keys()], [0, 1]);
  calibration.cancel();
  const first = pending.get(0)!;
  pending.delete(0);
  first(16.5);
  assert.deepEqual([...pending.keys()], [2]);
  assert.equal(draw.pending, true);
  const queued = pending.get(2)!;
  runtime.dispose();
  draw.request();
  queued(33);
  assert.equal(draw.pending, false);
  assert.equal(pending.size, 0);
  assert.deepEqual(times, [16.5]);
});

test('teardown aborts work before releasing resources, including models that arrive late', t => {
  const runtime = createWebGLRuntime();
  const calls: string[] = [];
  const reported = t.mock.method(console, 'error', () => {});
  runtime.signal.addEventListener('abort', () => calls.push('abort'));
  runtime.listen(window, 'resize', () => calls.push('resize'));
  runtime.onDispose(() => calls.push('model'));
  runtime.onDispose(() => {
    runtime.dispose();
    calls.push('scene');
    throw new Error('Scene cleanup failed');
  });
  window.dispatchEvent(new window.Event('resize'));
  runtime.dispose();
  assert.equal(reported.mock.callCount(), 1);
  window.dispatchEvent(new window.Event('resize'));
  runtime.onDispose(() => calls.push('late'));
  runtime.dispose();
  assert.deepEqual(calls, ['resize', 'abort', 'scene', 'model', 'late']);
});

test('model disposal closes shared images and releases each GPU resource once', () => {
  let closed = 0;
  const first = new THREE.Texture();
  first.source.data = { close() { closed++; } };
  const second = first.clone();
  const geometry = new THREE.BoxGeometry();
  const material = new THREE.MeshBasicMaterial({ map: first, alphaMap: second });
  const points = new THREE.PointsMaterial({ map: first });
  const group = new THREE.Group();
  group.add(new THREE.Mesh(geometry, [material, material]), new THREE.Points(geometry, points));
  const resources = [geometry, material, points, first, second];
  const counts = resources.map(() => 0);
  resources.forEach((resource, index) => resource.addEventListener('dispose', () => { counts[index]++; }));
  disposeObject3D(group);
  assert.deepEqual(counts, [1, 1, 1, 1, 1]);
  assert.equal(closed, 1);
});
