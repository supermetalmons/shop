import { Component, Suspense, useLayoutEffect, type ReactNode } from 'react';
import { RouteLoadError, scheduleRouteReload } from '../lib/routeLoading';

function RouteRecovery({ blocked }: { blocked: boolean }) {
  useLayoutEffect(() => {
    if (!blocked) return scheduleRouteReload();
  }, [blocked]);
  return null;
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
