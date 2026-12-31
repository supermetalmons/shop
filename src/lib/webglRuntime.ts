import { WebGLRenderer } from 'three';

type ViewerEvents = WindowEventMap & DocumentEventMap & HTMLElementEventMap & { webglcontextlost: Event };
type CanvasTarget = ({ host: HTMLElement } | { canvas: HTMLCanvasElement }) & {
  powerPreference?: WebGLPowerPreference;
};

function release(action: () => void) {
  try { action(); } catch (error) { console.error('[mons] WebGL cleanup failed', error); }
}

export function createWebGLRuntime() {
  const controller = new AbortController();
  const { signal } = controller;
  const cleanup: (() => void)[] = [];
  let renderer: WebGLRenderer | undefined;
  let ownedCanvas: HTMLCanvasElement | undefined;

  function onDispose(action: () => void) {
    if (signal.aborted) release(action);
    else cleanup.push(action);
  }

  function listen<K extends keyof ViewerEvents>(target: EventTarget, type: K, callback: (event: ViewerEvents[K]) => void) {
    if (signal.aborted) return;
    const handler = callback as EventListener;
    target.addEventListener(type, handler);
    onDispose(() => target.removeEventListener(type, handler));
  }

  function mount(target: CanvasTarget, onContextLost: () => void) {
    if (renderer || signal.aborted) throw new Error('Cannot remount a WebGL runtime.');
    const canvas = 'canvas' in target ? target.canvas : undefined;
    renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: target.powerPreference });
    if ('host' in target) {
      ownedCanvas = renderer.domElement;
      target.host.append(ownedCanvas);
    }
    let lost = false;
    listen(renderer.domElement, 'webglcontextlost', event => {
      event.preventDefault();
      if (signal.aborted || lost) return;
      lost = true;
      onContextLost();
    });
    return renderer;
  }

  function observeSize(element: HTMLElement, resize: () => void, options?: { includeWindow: boolean }) {
    if (signal.aborted) return;
    if (typeof ResizeObserver !== 'function') return listen(window, 'resize', resize);
    if (options?.includeWindow) listen(window, 'resize', resize);
    const observer = new ResizeObserver(() => { if (!signal.aborted) resize(); });
    onDispose(() => observer.disconnect());
    observer.observe(element);
  }

  function frame(render: FrameRequestCallback) {
    let id: number | null = null;
    function run(now: number) {
      if (id === null || signal.aborted) return;
      id = null;
      render(now);
    }
    function request() {
      if (!signal.aborted && id === null) id = window.requestAnimationFrame(run);
    }
    function cancel() {
      if (id !== null) window.cancelAnimationFrame(id);
      id = null;
    }
    onDispose(cancel);
    return { request, cancel, get pending() { return id !== null; } };
  }

  function dispose() {
    if (signal.aborted) return;
    controller.abort();
    for (const action of cleanup.reverse()) release(action);
    cleanup.length = 0;
    if (!ownedCanvas) {
      release(() => {
        if (renderer && !renderer.getContext().isContextLost()) renderer.resetState();
      });
    }
    release(() => renderer?.dispose());
    if (ownedCanvas) {
      release(() => {
        if (renderer && !renderer.getContext().isContextLost()) renderer.forceContextLoss();
      });
      ownedCanvas.remove();
    }
    ownedCanvas = undefined;
    renderer = undefined;
  }

  return { signal, mount, listen, observeSize, frame, onDispose, dispose };
}

export type WebGLRuntime = ReturnType<typeof createWebGLRuntime>;
