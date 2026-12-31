import type { TarotClaimRuntime } from './tarotClaimRuntime';

type PollTurn = { current(): boolean; schedule(): void };

export function createTarotPoll(runtime: TarotClaimRuntime, retryAt: () => number) {
  let stop: (() => void) | undefined;

  function start(run: (turn: PollTurn) => Promise<void>, immediate = false) {
    if (stop) return;
    let cancel: (() => void) | undefined;
    function close() {
      cancel?.();
      stop = undefined;
    }
    stop = close;
    const current = () => stop === close;
    const schedule = () => {
      if (!current()) return;
      cancel?.();
      cancel = runtime.schedule(tick, Math.min(2_147_483_647, Math.max(4_000, retryAt() - runtime.now())));
    };
    function tick() {
      if (!current()) return;
      cancel = undefined;
      if (runtime.hidden()) schedule();
      else void run({ current, schedule });
    }
    if (immediate) queueMicrotask(tick);
    else schedule();
  }

  return { start, stop: () => stop?.() };
}
