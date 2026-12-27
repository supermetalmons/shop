import { useLayoutEffect, useRef } from 'react';
import * as THREE from 'three';
import type { OverlayRect } from '../shop/reveal/types';
import type { CratePreviewAssets } from './crate/crateAssets';

export type RevealSceneProps = {
  assets: CratePreviewAssets | null;
  opening: boolean;
  active: boolean;
  closing?: boolean;
  suspended: boolean;
  reducedMotion: boolean;
  viewport: OverlayRect;
  onReady: () => void;
  onAssetsReady: () => void;
  onComplete: () => void;
  onError: (error: Error) => void;
  onFrame: () => void;
  inspectionTime?: number;
};

type RevealModel = { root: THREE.Group; dispose(): void };
type ReadyKey = 'crateReady' | 'warehouseReady';

export type RevealSceneContext<Props, Model> = {
  host: HTMLDivElement;
  props: () => Props;
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  model: Model;
  signal: AbortSignal;
  checkRenderer(message: string): void;
  present(camera: THREE.Camera, readyKey: ReadyKey): void;
};

type RevealScene = {
  targetRect(): OverlayRect;
  sync(): void;
  render(timeMs: number, elapsedMs: number): boolean | void;
  dispose(): void;
};

function mountRevealScene<Props extends RevealSceneProps, Model extends RevealModel>(
  host: HTMLDivElement,
  props: () => Props,
  loadModel: (options: { signal: AbortSignal }) => Promise<Model>,
  createScene: (context: RevealSceneContext<Props, Model>) => RevealScene,
) {
  const request = new AbortController();
  const { signal } = request;
  const scene = new THREE.Scene();
  let renderer: THREE.WebGLRenderer;
  let model: Model | undefined;
  let animation: RevealScene | undefined;
  let shaderFailed = false;
  let ready = false;
  let frame: number | null = null;
  let previousTime: number | null = null;
  let time = 0;
  let width = 0;
  let height = 0;
  let pixelRatio = 0;

  function canRender() {
    return !signal.aborted && width > 0 && height > 0 && props().active && !props().suspended && !document.hidden;
  }
  function pause() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    previousTime = null;
  }
  function invalidate() {
    if (!canRender()) pause();
    else if (animation && frame === null) frame = requestAnimationFrame(render);
  }
  function render(now: number) {
    frame = null;
    if (!animation || !canRender()) return pause();
    const elapsed = previousTime === null ? 0 : Math.max(0, now - previousTime);
    previousTime = now;
    time += elapsed;
    try {
      const animating = animation.render(time, elapsed);
      if (signal.aborted) return;
      host.dataset.drawCalls = String(renderer.info.render.calls);
      host.dataset.triangles = String(renderer.info.render.triangles);
      host.dataset.textures = String(renderer.info.memory.textures);
      host.dataset.animating = String(Boolean(animating));
      if (animating) invalidate();
      else previousTime = null;
    } catch (error) { fail(error); }
  }
  function sync() {
    if (signal.aborted || !animation) return;
    try {
      const { viewport } = props();
      const target = animation.targetRect();
      if (!viewport.width || !viewport.height || !target.width || !target.height) {
        width = height = 0;
        return pause();
      }
      const density = Math.min(Math.max(1, window.devicePixelRatio || 1), 2,
        Math.sqrt(3_000_000 / Math.max(1, viewport.width * viewport.height)));
      if (width !== viewport.width || height !== viewport.height || pixelRatio !== density) {
        width = viewport.width;
        height = viewport.height;
        pixelRatio = density;
        renderer.setDrawingBufferSize(width, height, pixelRatio);
      }
      animation.sync();
      invalidate();
    } catch (error) { fail(error); }
  }
  function checkRenderer(message: string) {
    if (shaderFailed || renderer.getContext().isContextLost()) throw new Error(message);
  }
  function present(camera: THREE.Camera, readyKey: ReadyKey) {
    renderer.render(scene, camera);
    if (signal.aborted) return;
    checkRenderer('The 3D display was interrupted.');
    if (!ready) {
      ready = true;
      host.dataset[readyKey] = 'true';
      props().onReady();
    }
    if (!signal.aborted) props().onFrame();
  }
  function dispose() {
    if (signal.aborted) return;
    request.abort();
    pause();
    document.removeEventListener('visibilitychange', invalidate);
    renderer?.domElement.removeEventListener('webglcontextlost', contextLost);
    animation?.dispose();
    model?.dispose();
    renderer?.dispose();
    if (renderer && !renderer.getContext().isContextLost()) renderer.forceContextLoss();
    renderer?.domElement.remove();
  }
  function fail(error: unknown) {
    if (signal.aborted) return;
    dispose();
    props().onError(error instanceof Error ? error : new Error('The 3D display was interrupted.'));
  }
  function contextLost(event: Event) {
    event.preventDefault();
    fail(new Error('The 3D display was interrupted.'));
  }

  try {
    renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.debug.onShaderError = () => { shaderFailed = true; };
    renderer.domElement.style.cssText = 'display:block;width:100%;height:100%';
    renderer.domElement.setAttribute('aria-hidden', 'true');
    renderer.domElement.addEventListener('webglcontextlost', contextLost);
    host.append(renderer.domElement);
    document.addEventListener('visibilitychange', invalidate);
    void loadModel({ signal }).then(value => {
      if (signal.aborted) { value.dispose(); return; }
      model = value;
      animation = createScene({ host, props, scene, renderer, model, signal, checkRenderer, present });
      scene.add(model.root);
      sync();
    }).catch(fail);
  } catch (error) { queueMicrotask(() => fail(error)); }
  return { sync, dispose };
}

export function useRevealScene<Props extends RevealSceneProps, Model extends RevealModel>(
  props: Props,
  loadModel: (options: { signal: AbortSignal }) => Promise<Model>,
  createScene: (context: RevealSceneContext<Props, Model>) => RevealScene,
) {
  const host = useRef<HTMLDivElement>(null);
  const current = useRef(props);
  const controller = useRef<ReturnType<typeof mountRevealScene> | null>(null);
  useLayoutEffect(() => {
    if (!host.current) return;
    const scene = mountRevealScene(host.current, () => current.current, loadModel, createScene);
    controller.current = scene;
    return () => { scene.dispose(); controller.current = null; };
  }, [loadModel, createScene]);
  useLayoutEffect(() => {
    current.current = props;
    controller.current?.sync();
  });
  const { left, top, width, height } = props.viewport;
  return {
    ref: host,
    style: { position: 'fixed', left, top, width, height, pointerEvents: 'none',
      visibility: (props.active || props.closing) && !props.suspended ? 'visible' : 'hidden' } as const,
  };
}
