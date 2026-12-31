import type { WebGLRuntime } from '../lib/webglRuntime';

export function createMiNoteFrameLoop(
  runtime: WebGLRuntime,
  active: () => boolean,
  render: (now: number, deltaSeconds: number) => boolean | void,
) {
  let lastTime = 0;
  let lastRenderTime = 0;
  const frame = runtime.frame(now => {
    if (!active() || document.hidden) return;
    const elapsed = lastTime ? now - lastTime : Math.min(now - lastRenderTime, 16.67);
    const deltaSeconds = Math.min(elapsed / 1000, 0.05);
    lastTime = lastRenderTime = now;
    const moving = render(now, deltaSeconds);
    if (moving) invalidate();
    else if (moving === false) lastTime = 0;
  });

  function invalidate() {
    if (active() && !document.hidden) frame.request();
  }

  return { invalidate, stop: frame.cancel, resetClock: () => { lastTime = 0; } };
}
