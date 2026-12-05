export function abortScope(sources: AbortSignal[], timeoutMs?: number) {
  if (typeof AbortSignal.any === 'function' && (timeoutMs === undefined || typeof AbortSignal.timeout === 'function')) {
    const signals = timeoutMs === undefined ? sources : [...sources, AbortSignal.timeout(timeoutMs)];
    return { signal: AbortSignal.any(signals), dispose() {} };
  }

  const controller = new AbortController();
  const onAbort = (event: Event) => controller.abort((event.target as AbortSignal).reason);
  for (const source of sources) {
    if (source.aborted) { controller.abort(source.reason); break; }
    source.addEventListener('abort', onAbort, { once: true });
  }
  const timer = timeoutMs === undefined ? undefined :
    setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);
  return { signal: controller.signal, dispose() {
    clearTimeout(timer);
    for (const source of sources) source.removeEventListener('abort', onAbort);
  } };
}
