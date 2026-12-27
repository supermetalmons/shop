import { useEffect, useState } from 'react';
import { routeLoader, type RouteLoadError } from '../lib/routeLoading';

export function deferredModule<T extends object>(load: () => Promise<T>) {
  let loaded: T | undefined;
  let request: { download: Promise<T>; retry?: Promise<T> } | undefined;
  const attempts = new WeakMap<object, Promise<T>>();

  function preload(visit?: object) {
    const attempt = visit && attempts.get(visit);
    if (attempt && !loaded) return attempt;
    if (!request) {
      const download = routeLoader(load)().then(value => {
        loaded = value;
        return value;
      }, error => {
        request = undefined;
        throw error;
      });
      request = { download };
    }
    const shared = request.retry ?? request.download;
    if (visit) attempts.set(visit, shared);
    return shared;
  }

  function retryPreload(visit: object) {
    if (loaded || !attempts.has(visit)) return;
    if (request) request.retry ??= request.download.catch(() => preload());
    attempts.delete(visit);
    void preload(visit).catch(() => {});
  }

  function useModule({ enabled = true, visit }: { enabled?: boolean; visit?: object } = {}) {
    const [state, setState] = useState<{ module?: T; error?: RouteLoadError }>(() => ({ module: enabled ? loaded : undefined }));
    useEffect(() => {
      if (!enabled || state.module || state.error) return;
      let active = true;
      void preload(visit).then(
        module => { if (active) setState({ module }); },
        error => { if (active) setState({ error }); },
      );
      return () => { active = false; };
    }, [enabled, state, visit]);
    function retry() {
      if (visit) attempts.delete(visit);
      setState({});
    }
    return { ...state, retry };
  }

  return { preload, retryPreload, useModule };
}
