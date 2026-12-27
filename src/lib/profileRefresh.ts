import type { GetProfileStateResponse } from '../types';
import { isRetryableApiError } from './apiErrors';

type RefreshOperation = {
  contextGeneration: number;
  sessionRevision: number;
  isCurrent: () => boolean;
  ensureAuthSubject: () => Promise<string>;
  applyProfileState: (response: GetProfileStateResponse, subject: string) => boolean;
  onError: (error: unknown) => void | Promise<void>;
};

type RefreshRuntime = {
  currentAuthSubject: () => string | null;
  loadProfileState: () => Promise<GetProfileStateResponse>;
};

type RefreshRun = {
  contextGeneration: number;
  sessionRevision: number;
  promise: Promise<boolean>;
  attempt: Promise<boolean>;
  queued: boolean;
};

export function createProfileRefreshController() {
  let active: RefreshRun | null = null;

  function refresh(operation: RefreshOperation, runtime: RefreshRuntime): Promise<boolean> {
    const { contextGeneration, sessionRevision } = operation;
    if (active && active.contextGeneration === contextGeneration && active.sessionRevision === sessionRevision) {
      active.queued = true;
      return active.promise;
    }

    // Bootstrapping the subject can synchronously start a replacement refresh.
    let settle!: (result: Promise<boolean>) => void;
    const promise = new Promise<boolean>(resolve => { settle = resolve; });
    const run: RefreshRun = { contextGeneration, sessionRevision, queued: false, promise, attempt: promise };
    active = run;
    const isCurrent = () => active === run && operation.isCurrent();

    async function execute() {
      try {
        const subject = await operation.ensureAuthSubject();
        if (!isCurrent() || runtime.currentAuthSubject() !== subject) return true;
        const response = await runtime.loadProfileState();
        if (!isCurrent() || runtime.currentAuthSubject() !== subject) return true;
        return operation.applyProfileState(response, subject);
      } catch (error) {
        if (!isCurrent()) return true;
        const handled = operation.onError(error);
        if (handled) await handled;
        throw error;
      }
    }

    async function drain() {
      try {
        let complete: boolean;
        do {
          run.queued = false;
          run.attempt = execute();
          complete = await run.attempt;
        } while (run.queued && isCurrent());
        return complete;
      } finally {
        if (active === run) active = null;
      }
    }

    settle(drain());
    return promise;
  }

  return {
    refresh,
    getCurrentRun: (): Readonly<RefreshRun> | null => active,
    invalidate: () => { active = null; },
  };
}

type TimerRuntime = {
  setTimer: (callback: () => void, delay: number) => unknown;
  clearTimer: (timer: unknown) => void;
};

type PollingRuntime = TimerRuntime & {
  subscribeRefreshEvents: (listener: () => void) => () => void;
  isPageVisible: () => boolean;
};

const PERSISTENT_RETRY_DELAYS_MS = [400, 800, 1_600, 5_000] as const;
const PROFILE_REFRESH_INTERVAL_MS = 60_000;
const PROFILE_REFRESH_RETRY_DELAYS_MS = [...PERSISTENT_RETRY_DELAYS_MS, 30_000, PROFILE_REFRESH_INTERVAL_MS] as const;

function retryDelay(delays: readonly [number, ...number[]], retryCount: number): number {
  return delays[Math.min(retryCount, delays.length - 1)];
}

export function persistentRetryDelay(retryCount: number) {
  return retryDelay(PERSISTENT_RETRY_DELAYS_MS, retryCount);
}

export function startProfilePolling(runtime: PollingRuntime, refreshProfileState: () => Promise<boolean>) {
  let cancelled = false;
  let pending: Promise<boolean> | undefined;
  let timer: unknown = null;
  let retryCount = 0;

  function clearTimer() {
    if (timer === null) return;
    runtime.clearTimer(timer);
    timer = null;
  }

  function schedule(request: Promise<boolean>, retry: boolean) {
    if (cancelled || pending !== request) return;
    pending = undefined;
    const delay = retry ? retryDelay(PROFILE_REFRESH_RETRY_DELAYS_MS, retryCount) : PROFILE_REFRESH_INTERVAL_MS;
    retryCount = retry ? retryCount + 1 : 0;
    if (!runtime.isPageVisible()) return;
    timer = runtime.setTimer(() => {
      timer = null;
      if (runtime.isPageVisible()) run();
    }, delay);
  }

  function run() {
    if (cancelled) return;
    clearTimer();
    const request = refreshProfileState();
    if (request === pending) return;
    pending = request;
    void request.then(
      complete => schedule(request, !complete),
      error => schedule(request, isRetryableApiError(error)),
    );
  }

  const unsubscribe = runtime.subscribeRefreshEvents(run);
  run();
  return () => {
    cancelled = true;
    clearTimer();
    unsubscribe();
  };
}

export function startProfileReconciliation(runtime: TimerRuntime, reconcileProfile: () => Promise<unknown>) {
  let cancelled = false;
  let timer: unknown = null;
  let retryCount = 0;

  function run() {
    if (cancelled) return;
    timer = null;
    void reconcileProfile().catch(error => {
      if (cancelled) return;
      if (!isRetryableApiError(error)) {
        console.warn('[mons] failed to reconcile profile state', error);
        return;
      }
      timer = runtime.setTimer(run, persistentRetryDelay(retryCount++));
    });
  }

  run();
  return () => {
    cancelled = true;
    if (timer !== null) runtime.clearTimer(timer);
  };
}
