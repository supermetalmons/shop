import { Component, Suspense, useLayoutEffect, type ReactNode } from 'react';
import { hasInMemoryNfcCodes, hasUnsavedNfcScan } from '../ethereum/nfcScan';
import { RouteLoadError, scheduleRouteReload } from '../lib/routeLoading';

export function RouteRecovery({ blocked = false }: { blocked?: boolean }) {
  const preserveScan = hasUnsavedNfcScan(window);
  useLayoutEffect(() => {
    if (!blocked && !preserveScan) return scheduleRouteReload();
  }, [blocked, preserveScan]);
  return null;
}

export function RouteRetry({ label, retry, recoveryBlocked = false }: {
  label: string; retry: () => void; recoveryBlocked?: boolean;
}) {
  return <div className="shop-loading">
    <RouteRecovery blocked={recoveryBlocked || hasInMemoryNfcCodes(window)} />
    <p role="alert">Couldn’t load {label}.</p>
    <button type="button" onClick={retry}>Retry</button>
  </div>;
}

export class LazyRoute extends Component<{ children: ReactNode; fallback?: ReactNode; recoveryBlocked?: boolean }, { failed: boolean; recover: boolean }> {
  state = { failed: false, recover: false };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, recover: error instanceof RouteLoadError };
  }

  render() {
    if (this.state.failed) return <>{this.state.recover && <RouteRecovery blocked={Boolean(this.props.recoveryBlocked)} />}{this.props.fallback ?? null}</>;
    return <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>;
  }
}
