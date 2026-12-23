import { lazy, type ReactNode } from 'react';
import { LazyRoute } from '../../components/LazyRoute';
import { NfcPage } from '../../components/NfcPage';
import { ShopHeaderSpacer } from '../../components/ShopHeader';
import DmxSaleRoute from '../../ethereum/DmxSaleRoute';
import type { EthereumWallet } from '../../ethereum/useEthereumWallet';
import type { ResolvedAppRoute } from '../../routes';
import { loadEthereum111kPage } from '../productPages';
import type { ShopRevealController } from '../reveal/useShopReveal';
import { ShopInventorySection, type ShopProductInventory } from './ShopInventorySection';
import type { DmxPurchaseNotices } from './useShopFeedback';

const Ethereum111kPage = lazy(loadEthereum111kPage);

type ProductProps = {
  route: ResolvedAppRoute;
  inventory: ShopProductInventory;
  clearSolanaSelection: () => void;
  reveal: Pick<ShopRevealController, 'viewItem' | 'openImageViewer'>;
  wallet: EthereumWallet;
  headerWalletOpen: boolean;
  headerWalletConnecting?: boolean;
  onModalOpenChange: (open: boolean) => void;
  onWalletBusyChange: (busy: boolean) => void;
  onStripeBusyChange: (busy: boolean) => void;
  recoveryBlocked: boolean;
  blocked: boolean;
  suspended: boolean;
  statusUiSuspended: boolean;
  showToast: (message: string) => void;
  purchaseNotices: DmxPurchaseNotices | null;
  additionalShipments: ReactNode;
  children: ReactNode;
};

export function ShopProductPage(props: ProductProps) {
  const { route, inventory, reveal, wallet, onModalOpenChange, recoveryBlocked, suspended, blocked, showToast } = props;
  const header = <ShopHeaderSpacer showXLink />;
  if (route.kind === 'nfc') {
    return <div className="drop-page-frame">
      <NfcPage key={route.nfcLink!.key} link={route.nfcLink!} header={header} wallet={wallet}
        recoveryBlocked={recoveryBlocked} suspended={suspended} headerWalletOpen={props.headerWalletOpen}
        onModalOpenChange={onModalOpenChange} />
    </div>;
  }

  if (route.ethereum) {
    const common = {
      header, inventory, wallet, suspended, onModalOpenChange,
      clearSolanaSelection: props.clearSolanaSelection, onWalletBusyChange: props.onWalletBusyChange,
    };
    if (route.ethereum.page === 'dmx') {
      return <DmxSaleRoute {...common} key={route.ethereum.chainId} chainId={route.ethereum.chainId}
        recoveryBlocked={recoveryBlocked} blocked={blocked} showToast={showToast} purchaseNotices={props.purchaseNotices}
        onViewCard={reveal.viewItem} openImageViewer={reveal.openImageViewer}
        additionalShipments={props.additionalShipments} onStripeBusyChange={props.onStripeBusyChange} />;
    }
    return <LazyRoute fallback={header} recoveryBlocked={recoveryBlocked}>
      <Ethereum111kPage {...common} headerWalletConnecting={props.headerWalletConnecting}
        onSolanaView={reveal.viewItem} externalBusy={blocked} showToast={props.statusUiSuspended ? undefined : showToast} />
    </LazyRoute>;
  }

  const frame = route.shopPath === '/' ? 'drop-page-frame--active drop-page-frame--drops-panel'
    : route.drop || route.upcoming ? 'drop-page-frame--active' : '';
  return <>
    {route.kind !== 'home' && <div className={`drop-page-frame ${frame}`.trim()}>{header}{props.children}</div>}
    <ShopInventorySection {...inventory} />
  </>;
}
