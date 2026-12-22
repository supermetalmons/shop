import React from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import App from './App';
import { BackgroundBlurPortal } from './components/BackgroundBlurLayer';
import { ModalFocusScope } from './components/ModalFocusScope';
import { WalletContextProvider } from './wallet/WalletContext';
import { navigate } from './navigation';
import type { ShopRouteProps } from './shop/ui/ShopLayout';
import { walletVisibleShopRoute, type ShopWipExperience } from './routes';
import { routeLoader } from './lib/routeLoading';
import { readStaffWalletSession, subscribeStaffWalletSession } from './lib/staffWalletSession';

const PackWipApp = React.lazy(routeLoader(() => import('./WipApp')));
const DogeDay2026WipApp = React.lazy(routeLoader(() => import('./dogeDay2026/DogeDay2026WipApp')));
const ClearCardWipApp = React.lazy(routeLoader(() => import('./ClearCardWipApp')));
const MiNoteCardsWipApp = React.lazy(routeLoader(() => import('./MiNoteCardsWipApp')));
const MiNoteCardsDemoWipApp = React.lazy(routeLoader(() => import('./MiNoteCardsDemoWipApp')));

type WipRouteShellProps = {
  experience: ShopWipExperience;
};

function WipRouteShell({ experience }: WipRouteShellProps) {
  const clearCard = experience === 'clear_cards';
  const miNoteCardsDemo = experience === 'mi_note_cards_demo';
  const handleClose = () => navigate('/');

  return (
    <ModalFocusScope
      ariaLabel={clearCard ? 'Clear card sample' : miNoteCardsDemo ? 'Mi Note Cards demo' : 'Card pack preview'}
      onEscape={handleClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1110,
        overflow: 'hidden',
        touchAction: 'none',
        outline: 'none',
      }}
    >
      <button
        type="button"
        className="wip-close-btn"
        onClick={handleClose}
        aria-label={clearCard ? 'Close clear card viewer' : miNoteCardsDemo ? 'Close Mi Note Cards demo' : 'Close card pack preview'}
      >
        Close
      </button>
    </ModalFocusScope>
  );
}

type WipRouteErrorBoundaryProps = {
  experience: ShopWipExperience;
  children: React.ReactNode;
};

type WipRouteErrorBoundaryState = {
  failed: boolean;
};

class WipRouteErrorBoundary extends React.Component<
  WipRouteErrorBoundaryProps,
  WipRouteErrorBoundaryState
> {
  state: WipRouteErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): WipRouteErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('[mons] failed to load a WIP experience', error);
  }

  render() {
    if (this.state.failed) {
      return <WipRouteShell experience={this.props.experience} />;
    }
    return this.props.children;
  }
}

function WipForeground({
  children,
}: {
  children: React.ReactNode;
}) {
  const { visible, setVisible } = useWalletModal();

  React.useLayoutEffect(() => {
    if (visible) setVisible(false);
  }, [setVisible, visible]);

  return (
    <BackgroundBlurPortal open active>
      {visible ? null : children}
    </BackgroundBlurPortal>
  );
}

const staffWalletSnapshot = () => readStaffWalletSession()?.wallet ?? null;

function WalletScopedShopRoute({ route: requestedRoute, ...layout }: ShopRouteProps) {
  const wallet = useWallet();
  const staffWallet = React.useSyncExternalStore(subscribeStaffWalletSession, staffWalletSnapshot, staffWalletSnapshot);
  const route = walletVisibleShopRoute(requestedRoute, wallet.connected ? wallet.publicKey?.toBase58() : null, staffWallet);
  const redirectHome = route !== requestedRoute;
  React.useEffect(() => {
    if (redirectHome) navigate('/', { replace: true });
  }, [redirectHome]);
  const { wipExperience } = route;
  const isWipRoute = route.kind === 'wip';

  React.useEffect(() => {
    if (!isWipRoute) return undefined;
    const html = document.documentElement;
    const body = document.body;
    html.classList.add('wip-scroll-lock');
    body.classList.add('wip-scroll-lock');
    return () => {
      html.classList.remove('wip-scroll-lock');
      body.classList.remove('wip-scroll-lock');
    };
  }, [isWipRoute]);

  const app = <App route={route} suspended={isWipRoute} {...layout} />;
  const wip = wipExperience ? (
    <WipRouteErrorBoundary key={wipExperience} experience={wipExperience}>
      <React.Suspense fallback={<WipRouteShell experience={wipExperience} />}>
        {wipExperience === 'clear_cards' ? (
          <ClearCardWipApp />
        ) : wipExperience === 'mi_note_cards' ? (
          <MiNoteCardsWipApp />
        ) : wipExperience === 'mi_note_cards_demo' ? (
          <MiNoteCardsDemoWipApp />
        ) : wipExperience === 'doge_day_2026' ? (
          <DogeDay2026WipApp />
        ) : (
          <PackWipApp dropId={wipExperience} />
        )}
      </React.Suspense>
    </WipRouteErrorBoundary>
  ) : null;

  return (
    <>
      {app}
      {wip ? <WipForeground>{wip}</WipForeground> : null}
    </>
  );
}

export default function ShopRoute(props: ShopRouteProps) {
  return (
    <WalletContextProvider cluster={props.route.walletCluster}>
      <WalletScopedShopRoute {...props} />
    </WalletContextProvider>
  );
}
