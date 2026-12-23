import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';
import { WalletReadyState } from '@solana/wallet-adapter-base';
import { useWallet } from '@solana/wallet-adapter-react';
import { FiAlertTriangle, FiMoreHorizontal } from 'react-icons/fi';
import type { FulfillmentOrder } from './types';
import { useSolanaAuth } from './hooks/useSolanaAuth';
import { useDismissibleLayer } from './hooks/useDismissibleLayer';
import { updateFulfillmentStatus } from './api/fulfillment';
import { getMediaIdForFigureId } from './lib/figureMediaMap';
import { useFigureMetadataSnapshot, useFigureMetadataTargets } from './hooks/useFigureMetadata';
import { resolveDropContent } from './lib/dropContent';
import { fulfillmentOrderLooseFigureIds } from './lib/fulfillmentCodes';
import { FulfillmentOrderCard } from './fulfillment/FulfillmentOrderCard';
import { FulfillmentManualReviewMenu } from './fulfillment/FulfillmentManualReviewMenu';
import { FulfillmentFigureTiles } from './fulfillment/FulfillmentMedia';
import { FulfillmentStatusModal } from './fulfillment/FulfillmentStatusModal';
import { FulfillmentAddressModal } from './fulfillment/FulfillmentAddressModal';
import { FulfillmentShipStationModal } from './fulfillment/FulfillmentShipStationModal';
import { useFulfillmentOrders } from './fulfillment/useFulfillmentOrders';
import { FulfillmentExportMenu } from './fulfillment/FulfillmentExportMenu';
import { preventRepeatedActivation } from './fulfillment/exportFiles';
import { useFulfillmentExports } from './fulfillment/useFulfillmentExports';
import { ShopHeader } from './components/ShopHeader';
import { useHeaderWallet } from './shop/account/useHeaderWallet';
import { useShopSignIn } from './shop/account/useShopSignIn';
import { isUserRejectedError } from './shop/commerce/transactionSupport';
import { ShopWalletControl } from './shop/ui/ShopWalletControl';
import { ShopStatus } from './shop/ui/ShopStatus';
import { useShopFeedback } from './shop/ui/useShopFeedback';
import { Modal } from './components/Modal';
import {
  DEFAULT_FULFILLMENT_ORDER_VISIBILITY_FILTER,
  FULFILLMENT_ORDER_VISIBILITY_OPTIONS,
  filterFulfillmentOrdersByVisibility,
  isRedeemedForIrlFulfillmentOrder,
  type FulfillmentOrderVisibilityFilter,
} from './lib/fulfillmentOrderVisibility';
import {
  listFrontendDrops,
  normalizeDropId,
  type FigureMediaConfig,
  type FrontendDeploymentConfig,
} from './config/deployment';
import { hasFulfillmentAddressAdminAccess, listAllowedFulfillmentDropIds } from './lib/fulfillmentAccess';
import { fulfillmentOrderKey, groupFulfillmentOrders } from './fulfillment/orders';
import {
  collectFulfillmentFigureMetadataTargets,
} from './fulfillment/figureMetadata';
import { isDmxStripeDropId } from '../shared/ethereum/dmxStripe';
import { ETHEREUM_FULFILLMENT_PRODUCTS } from '../shared/fulfillmentProducts';

const LITTLE_SWAG_BOXES_DROP_ID = 'little_swag_boxes';

function listOrderFigureIds(order: FulfillmentOrder): number[] {
  return [...fulfillmentOrderLooseFigureIds(order), ...order.boxes.flatMap((box) => box.dudeIds)];
}

type DuplicateFigureSummary = {
  groupKey: string;
  figureId: number;
  labelId: string;
  count: number;
  sortValue: number;
};

function summarizeDuplicateFigures(args: {
  orders: FulfillmentOrder[];
  previewMode: 'media_map_folder' | 'metadata_stills';
  figureMedia?: FigureMediaConfig;
  minimumCount?: number;
}): DuplicateFigureSummary[] {
  const { orders, previewMode, figureMedia, minimumCount = 2 } = args;
  const grouped = new Map<string, DuplicateFigureSummary>();

  orders.forEach((order) => {
    listOrderFigureIds(order).forEach((figureIdRaw) => {
      const figureId = Math.floor(Number(figureIdRaw));
      if (!Number.isFinite(figureId) || figureId <= 0) return;

      const mediaId = previewMode === 'media_map_folder' ? getMediaIdForFigureId(figureId, figureMedia) : null;
      const key = mediaId ? `media:${mediaId}` : `figure:${figureId}`;
      const labelId = mediaId ? String(mediaId) : String(figureId);
      const sortValue = mediaId ?? figureId;
      const existing = grouped.get(key);

      if (existing) {
        existing.count += 1;
        if (figureId < existing.figureId) {
          existing.figureId = figureId;
        }
        return;
      }

      grouped.set(key, {
        groupKey: key,
        figureId,
        labelId,
        count: 1,
        sortValue,
      });
    });
  });

  return Array.from(grouped.values())
    .filter((entry) => entry.count >= minimumCount)
    .sort((a, b) => b.count - a.count || a.sortValue - b.sortValue || a.figureId - b.figureId);
}

type FulfillmentAppProps = {
  selectedDropId: string;
  onSelectedDropIdChange: (dropId: string) => void;
  orderVisibilityFilter: FulfillmentOrderVisibilityFilter;
  onOrderVisibilityFilterChange: (filter: FulfillmentOrderVisibilityFilter) => void;
};

export default function FulfillmentApp({
  selectedDropId,
  onSelectedDropIdChange,
  orderVisibilityFilter,
  onOrderVisibilityFilterChange,
}: FulfillmentAppProps) {
  const allDrops = useMemo(() => listFrontendDrops(), []);
  const walletAdapter = useWallet();
  const { publicKey } = walletAdapter;
  const { visible: walletModalVisible, setVisible: setWalletModalVisible } = useWalletModal();
  const auth = useSolanaAuth();
  const {
    sessionWallet,
    authenticated,
    loading: authLoading,
    error: authError,
    sessionResolution,
  } = auth;
  const connectedWallet = walletAdapter.connected ? publicKey?.toBase58() || '' : '';
  const authenticatedWallet = authenticated && sessionWallet ? sessionWallet : '';
  const walletAddress = connectedWallet || authenticatedWallet;
  const allowedDropIds = useMemo(
    () => listAllowedFulfillmentDropIds(walletAddress, [...allDrops.map((drop) => drop.dropId),
      ...ETHEREUM_FULFILLMENT_PRODUCTS.map(product => product.dropId)]),
    [allDrops, walletAddress],
  );
  const ethereumProducts = useMemo(() => ETHEREUM_FULFILLMENT_PRODUCTS.filter(product => allowedDropIds.includes(product.dropId)), [allowedDropIds]);
  const hasEthereumDropAccess = ethereumProducts.length > 0;
  const visibleDrops = useMemo(() => {
    const allowedDropIdsSet = new Set(allowedDropIds);
    return allDrops.filter((drop) => allowedDropIdsSet.has(drop.dropId));
  }, [allowedDropIds, allDrops]);
  const dropById = useMemo(() => new Map(visibleDrops.map((drop) => [drop.dropId, drop])), [visibleDrops]);
  const selectedDrop = useMemo(
    () => visibleDrops.find((drop) => drop.dropId === selectedDropId) || null,
    [visibleDrops, selectedDropId],
  );
  const selectedDrops = useMemo(() => {
    if (selectedDrop) return [selectedDrop];
    if (!selectedDropId) return visibleDrops;
    return [];
  }, [selectedDrop, selectedDropId, visibleDrops]);
  const selectedDropIds = useMemo(
    () => ethereumProducts.some(product => product.dropId === selectedDropId)
      ? [selectedDropId]
      : [...selectedDrops.map((drop) => drop.dropId),
        ...(!selectedDropId ? allowedDropIds.filter(isDmxStripeDropId) : [])],
    [selectedDrops, selectedDropId, ethereumProducts, allowedDropIds],
  );
  const duplicateDrop = useMemo(
    () => selectedDrops.find((drop) => normalizeDropId(drop.dropId) === LITTLE_SWAG_BOXES_DROP_ID) || null,
    [selectedDrops],
  );
  const duplicateDropContent = useMemo(() => (duplicateDrop ? resolveDropContent(duplicateDrop) : null), [duplicateDrop]);
  const duplicateFigureMediaBase = duplicateDropContent?.figures.fulfillmentMediaBaseUrl;
  const signedIn = Boolean(authenticatedWallet && authenticatedWallet === walletAddress);
  const walletHasFulfillmentAccess = visibleDrops.length > 0 || hasEthereumDropAccess;
  const hasFulfillmentAccess = walletHasFulfillmentAccess && signedIn;
  const canAdminEditFulfillmentAddress = signedIn && hasFulfillmentAddressAdminAccess(walletAddress);
  const walletBusy = walletAdapter.connecting || walletAdapter.disconnecting;
  const walletReadyState = walletAdapter.wallet?.readyState;
  const autoConnectPossible =
    Boolean(walletAdapter.wallet) &&
    walletAdapter.autoConnect &&
    (walletReadyState === WalletReadyState.Installed || walletReadyState === WalletReadyState.Loadable);

  const [manualReviewMenuOpen, setManualReviewMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const closeExportMenu = useCallback(() => setExportMenuOpen(false), []);
  const figureMetadataByKey = useFigureMetadataSnapshot();
  const [pendingStatusUpdates, setPendingStatusUpdates] = useState<{ orderKey: string }[]>([]);
  const pendingStatusKeys = useMemo(() => new Set(pendingStatusUpdates.map(({ orderKey }) => orderKey)), [pendingStatusUpdates]);
  const statusPending = pendingStatusKeys.size > 0;
  const [activeUpdateOrderKey, setActiveUpdateOrderKey] = useState<string | null>(null);
  const [activeAddressOrderKey, setActiveAddressOrderKey] = useState<string | null>(null);
  const [activeShipstationOrderKey, setActiveShipstationOrderKey] = useState<string | null>(null);
  const walletConnectingSeenRef = useRef(false);
  const [walletReady, setWalletReady] = useState(() => !walletAdapter.wallet || !autoConnectPossible);
  const authReady = sessionResolution === 'settled';
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  const manualReviewMenuRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const exportButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelExportRef = useRef<HTMLButtonElement | null>(null);

  useDismissibleLayer({
    open: manualReviewMenuOpen, rootRef: manualReviewMenuRef, setOpen: setManualReviewMenuOpen,
    touchStart: true, escapeBehavior: 'always',
  });
  useDismissibleLayer({
    open: exportMenuOpen, rootRef: exportMenuRef, setOpen: setExportMenuOpen,
    touchStart: true, escapeBehavior: 'always',
  });
  useEffect(() => {
    walletConnectingSeenRef.current = false;
    setWalletReady(!walletAdapter.wallet || !autoConnectPossible);
  }, [autoConnectPossible, walletAdapter.wallet]);

  useEffect(() => {
    if (!walletAdapter.wallet) return;
    if (!autoConnectPossible) {
      setWalletReady(true);
      return;
    }
    if (walletAdapter.connecting) {
      walletConnectingSeenRef.current = true;
      return;
    }
    if (publicKey || walletConnectingSeenRef.current) {
      setWalletReady(true);
    }
  }, [autoConnectPossible, publicKey, walletAdapter.connecting, walletAdapter.wallet]);

  useEffect(() => {
    if (!walletAddress) return;
    if (!visibleDrops.length && !hasEthereumDropAccess) {
      if (selectedDropId) onSelectedDropIdChange('');
      return;
    }
    if (selectedDropId && !ethereumProducts.some(product => product.dropId === selectedDropId) && !visibleDrops.some((drop) => drop.dropId === selectedDropId)) {
      onSelectedDropIdChange('');
    }
  }, [onSelectedDropIdChange, selectedDropId, visibleDrops, walletAddress, hasEthereumDropAccess, ethereumProducts]);

  const resetOrderUi = useCallback(() => {
    setExportMenuOpen(false);
    setManualReviewMenuOpen(false);
    setActiveUpdateOrderKey(null);
    setActiveAddressOrderKey(null);
    setActiveShipstationOrderKey(null);
  }, []);

  const {
    scopeVersion,
    orders,
    orderPageKeys,
    manualReviewCheckouts,
    manualReviewHasMore,
    manualReviewLoading,
    manualReviewError,
    loadMoreManualReview,
    loading,
    loadingMore,
    hasMore,
    ordersLoadError,
    ordersError,
    loadMore,
    setOrdersError,
    updateOrder,
    isCurrentScope,
  } = useFulfillmentOrders({
    walletAddress: authenticatedWallet,
    enabled: hasFulfillmentAccess && signedIn,
    dropIds: selectedDropIds,
    onReset: resetOrderUi,
  });

  const manualReviewVisible = manualReviewCheckouts.length > 0 || manualReviewHasMore || Boolean(manualReviewError);
  const manualReviewCount = `${manualReviewCheckouts.length}${manualReviewHasMore ? '+' : ''}`;
  useEffect(() => {
    if (!manualReviewVisible && manualReviewMenuOpen) {
      setManualReviewMenuOpen(false);
    }
  }, [manualReviewVisible, manualReviewMenuOpen]);

  const displayedOrders = useMemo(
    () => filterFulfillmentOrdersByVisibility(orders, orderVisibilityFilter),
    [orderVisibilityFilter, orders],
  );

  const groupedOrders = useMemo(
    () =>
      groupFulfillmentOrders({
        orders,
        pageOrderKeys: orderPageKeys,
        visibleOrderKeys: new Set(displayedOrders.map((order) => fulfillmentOrderKey(order))),
      }),
    [displayedOrders, orderPageKeys, orders],
  );

  const duplicateDropOrders = useMemo(() => {
    if (!duplicateDrop) return [];
    return filterFulfillmentOrdersByVisibility(orders, 'all').filter(
      (order) => normalizeDropId(order.dropId) === LITTLE_SWAG_BOXES_DROP_ID,
    );
  }, [duplicateDrop, orders]);

  const displayedDuplicateDropOrders = useMemo(() => {
    if (!duplicateDrop) return [];
    return displayedOrders.filter((order) => normalizeDropId(order.dropId) === LITTLE_SWAG_BOXES_DROP_ID);
  }, [displayedOrders, duplicateDrop]);

  const allDuplicateFigures = useMemo(() => {
    if (!duplicateDrop || !duplicateDropContent || !duplicateDropOrders.length) return [];
    return summarizeDuplicateFigures({
      orders: duplicateDropOrders,
      previewMode: duplicateDropContent.figures.fulfillmentPreviewMode,
      figureMedia: duplicateDrop.figureMedia,
    });
  }, [
    duplicateDrop,
    duplicateDrop?.figureMedia,
    duplicateDropContent,
    duplicateDropContent?.figures.fulfillmentPreviewMode,
    duplicateDropOrders,
  ]);

  const duplicateFigures = useMemo(() => {
    if (!duplicateDrop || !duplicateDropContent || orderVisibilityFilter !== 'not_shipped') return [];
    if (!displayedDuplicateDropOrders.length || !allDuplicateFigures.length) return [];

    const remainingDuplicates = summarizeDuplicateFigures({
      orders: displayedDuplicateDropOrders,
      previewMode: duplicateDropContent.figures.fulfillmentPreviewMode,
      figureMedia: duplicateDrop.figureMedia,
      minimumCount: 1,
    });
    const remainingCountByGroupKey = new Map(remainingDuplicates.map((entry) => [entry.groupKey, entry.count]));

    return allDuplicateFigures
      .map((entry) => {
        const remainingCount = remainingCountByGroupKey.get(entry.groupKey) ?? 0;
        if (remainingCount < 1) return null;
        const adjustedCount = remainingCount === entry.count ? remainingCount - 1 : remainingCount;
        if (adjustedCount < 1) return null;
        return { ...entry, count: adjustedCount };
      })
      .filter((entry): entry is DuplicateFigureSummary => Boolean(entry));
  }, [
    allDuplicateFigures,
    displayedDuplicateDropOrders,
    duplicateDrop,
    duplicateDrop?.figureMedia,
    duplicateDropContent,
    duplicateDropContent?.figures.fulfillmentPreviewMode,
    orderVisibilityFilter,
  ]);

  const duplicateFigureByFigureId = useMemo(
    () => new Map(duplicateFigures.map((entry) => [entry.figureId, entry])),
    [duplicateFigures],
  );

  const fulfillmentFigureMetadataTargets = useMemo(() => {
    const entries: Array<{ drop: FrontendDeploymentConfig; figureIds: number[] }> = [];
    displayedOrders.forEach((order) => {
      const drop = dropById.get(order.dropId);
      if (!drop) return;
      entries.push({ drop, figureIds: listOrderFigureIds(order) });
    });
    if (duplicateDrop) {
      entries.push({ drop: duplicateDrop, figureIds: duplicateFigures.map(({ figureId }) => figureId) });
    }
    return collectFulfillmentFigureMetadataTargets({ entries, figureMetadataByKey });
  }, [
    duplicateFigures,
    displayedOrders,
    dropById,
    duplicateDrop,
    figureMetadataByKey,
  ]);

  useFigureMetadataTargets(fulfillmentFigureMetadataTargets);

  useEffect(() => {
    if (!sentinel || !hasMore || loading || loadingMore || ordersLoadError) return;
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries.some((entry) => entry.isIntersecting)) {
          void loadMore();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(sentinel);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [sentinel, hasMore, loading, loadingMore, ordersLoadError, loadMore]);

  const activeUpdateOrder = useMemo(
    () => orders.find((order) => fulfillmentOrderKey(order) === activeUpdateOrderKey) ?? null,
    [activeUpdateOrderKey, orders],
  );
  const handleOpenUpdateModal = useCallback((orderKey: string) => {
    setActiveUpdateOrderKey(orderKey);
  }, []);

  const activeShipstationOrder = useMemo(
    () => orders.find((order) => fulfillmentOrderKey(order) === activeShipstationOrderKey) ?? null,
    [activeShipstationOrderKey, orders],
  );
  const handleOpenShipstationModal = useCallback((orderKey: string) => {
    setActiveShipstationOrderKey(orderKey);
  }, []);
  const handleCloseShipstationModal = useCallback(() => {
    setActiveShipstationOrderKey(null);
  }, []);
  const handleCloseUpdateModal = useCallback(() => setActiveUpdateOrderKey(null), []);

  const activeAddressOrder = useMemo(
    () => orders.find((order) => fulfillmentOrderKey(order) === activeAddressOrderKey) ?? null,
    [activeAddressOrderKey, orders],
  );
  const handleOpenAddressModal = useCallback(
    (order: FulfillmentOrder) => {
      if (!canAdminEditFulfillmentAddress || isRedeemedForIrlFulfillmentOrder(order)) return;
      setActiveAddressOrderKey(fulfillmentOrderKey(order));
    },
    [canAdminEditFulfillmentAddress],
  );

  const handleCloseAddressModal = useCallback(() => setActiveAddressOrderKey(null), []);
  const statusApi = useMemo(() => ({
    updateFulfillmentStatus: async (...args: Parameters<typeof updateFulfillmentStatus>) => {
      const [deliveryId, , dropId] = args;
      const pending = { orderKey: fulfillmentOrderKey({ deliveryId, dropId }) };
      setPendingStatusUpdates((updates) => [...updates, pending]);
      try {
        return await updateFulfillmentStatus(...args);
      } finally {
        setPendingStatusUpdates((updates) => updates.filter((update) => update !== pending));
      }
    },
  }), []);

  const hasVisibleOrderCards = duplicateFigures.length > 0 || groupedOrders.length > 0;
  const showManualReviewDropId = selectedDropIds.length > 1;

  const orderExports = useFulfillmentExports({
    displayedOrders,
    selectedDropId,
    selectedDropIds,
    scopeVersion,
    isCurrentScope,
    orderVisibilityFilter,
    dropById,
    figureMetadataByKey,
    fulfillmentFigureMetadataTargets,
    statusPending,
    onMenuClose: closeExportMenu,
  });

  const exportProgress = orderExports.progress;
  const exportingPng = exportProgress?.stage === 'png';
  const fulfillmentSuspended = Boolean(activeUpdateOrder || activeAddressOrder || activeShipstationOrder || exportProgress);
  const headerSuspended = walletModalVisible || fulfillmentSuspended;
  const feedback = useShopFeedback(headerSuspended);
  const signIn = useShopSignIn({
    auth,
    connectedWallet: connectedWallet || undefined,
    publicKey,
    wallet: walletAdapter,
    walletModalVisible,
    setVisible: setWalletModalVisible,
    showToast: feedback.showToast,
    isUserRejectedError,
  });
  const closeHeaderCompanions = useCallback(() => {
    setManualReviewMenuOpen(false);
    setExportMenuOpen(false);
  }, []);
  const walletControl = useHeaderWallet({
    auth,
    wallet: walletAdapter,
    signIn: signIn.ensureSignedIn,
    joinPendingSignIn: signIn.joinPendingSignIn,
    mutationPending: statusPending,
    suspended: fulfillmentSuspended,
    walletModalVisible,
    scopeKey: `fulfillment:${selectedDropId}`,
    onBeforeOpen: closeHeaderCompanions,
    onBeforeDisconnect: () => {
      closeHeaderCompanions();
      setWalletModalVisible(false);
    },
    showToast: feedback.showToast,
  });
  const handleSolanaSignIn = () => { void walletControl.activate(); };

  return (
    <div className="page fulfillment-page">
      <ShopStatus feedback={feedback} suspended={headerSuspended} toastAboveModal={false} />
      <ShopHeader
        showXLink={false}
        scrollHomeToTop
        renderRight={({ interactive }) => <ShopWalletControl interactive={interactive} model={walletControl} />}
      />

      {!walletBusy && (walletReady || signedIn) && (walletAddress ? (!walletHasFulfillmentAccess || authReady) : authReady) ? (
        !walletAddress ? (
          <section className="card">
            <button type="button" onClick={handleSolanaSignIn} disabled={walletControl.buttonDisabled}>
              {authLoading ? 'Signing in…' : 'Sign in with Solana'}
            </button>
          </section>
        ) : !walletHasFulfillmentAccess ? (
          <section className="card">
            <div className="card__title">Access denied</div>
            <p className="muted small">This wallet is not authorized for fulfillment.</p>
          </section>
        ) : !signedIn ? (
          <section className="card">
            <button type="button" onClick={handleSolanaSignIn} disabled={walletControl.buttonDisabled}>
              {authLoading ? 'Signing in…' : 'Sign in with Solana'}
            </button>
          </section>
        ) : (
          <section className="orders" inert={Boolean(exportProgress)}>
            <div className="row fulfillment-orders-toolbar">
              <select
                id="fulfillment-drop-picker"
                className="fulfillment-drop-picker"
                aria-label="Drop"
                value={selectedDropId}
                onChange={(evt) => {
                  onOrderVisibilityFilterChange(DEFAULT_FULFILLMENT_ORDER_VISIBILITY_FILTER);
                  onSelectedDropIdChange(evt.target.value);
                }}
              >
                <option value="">All drops</option>
                {ethereumProducts.map(product => <option key={product.dropId} value={product.dropId}>
                  {product.displayName} · Ethereum {product.testnet ? 'testnet' : 'mainnet'}
                </option>)}
                {visibleDrops.map((drop) => (
                  <option key={drop.dropId} value={drop.dropId}>
                    {drop.dropId}
                  </option>
                ))}
              </select>
              {selectedDropIds.length ? (
                <select
                  id="fulfillment-orders-filter-picker"
                  className="fulfillment-drop-picker fulfillment-orders-filter-picker"
                  aria-label="Order filter"
                  value={orderVisibilityFilter}
                  onChange={(evt) => {
                    onOrderVisibilityFilterChange(evt.target.value as FulfillmentOrderVisibilityFilter);
                  }}
                >
                  {FULFILLMENT_ORDER_VISIBILITY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : null}
              {selectedDropIds.length ? (
                <div className="fulfillment-toolbar-actions">
                  {manualReviewVisible ? (
                    <div className="manual-review-menu-wrap" ref={manualReviewMenuRef}>
                      <button
                        type="button"
                        className="manual-review-button"
                        aria-label={`Needs manual review, ${manualReviewCount} ${
                          manualReviewCheckouts.length === 1 && !manualReviewHasMore ? 'checkout' : 'checkouts'
                        }`}
                        aria-haspopup="dialog"
                        aria-expanded={manualReviewMenuOpen}
                        title="Needs manual review"
                        onClick={() => {
                          setExportMenuOpen(false);
                          setManualReviewMenuOpen((open) => !open);
                        }}
                      >
                        <FiAlertTriangle aria-hidden="true" />
                        <span>{manualReviewCount}</span>
                      </button>
                      {manualReviewMenuOpen ? (
                        <FulfillmentManualReviewMenu
                          checkouts={manualReviewCheckouts}
                          showDropId={showManualReviewDropId}
                          hasMore={manualReviewHasMore}
                          loading={manualReviewLoading}
                          error={manualReviewError}
                          onLoadMore={loadMoreManualReview}
                        />
                      ) : null}
                    </div>
                  ) : null}
                  <div className="fulfillment-export-menu-wrap" ref={exportMenuRef}>
                    <button
                      ref={exportButtonRef}
                      type="button"
                      onKeyDown={preventRepeatedActivation}
                      className={`fulfillment-more-button${exportMenuOpen ? ' fulfillment-more-button--active' : ''}`}
                      aria-label="Fulfillment export menu"
                      aria-haspopup="menu"
                      aria-expanded={exportMenuOpen}
                      disabled={statusPending}
                      title={statusPending ? 'Waiting for order status changes to save' : 'More'}
                      onClick={() => {
                        setManualReviewMenuOpen(false);
                        setExportMenuOpen((open) => !open);
                      }}
                    >
                      <FiMoreHorizontal aria-hidden="true" />
                    </button>
                    {exportMenuOpen ? <FulfillmentExportMenu
                      model={orderExports}
                      returnFocusRef={exportButtonRef}
                      onClose={closeExportMenu}
                      loadedCount={displayedOrders.length}
                      showCodes={!isDmxStripeDropId(selectedDropId)}
                    /> : null}
                  </div>
                </div>
              ) : null}
            </div>
            {selectedDropIds.length && loading && !hasVisibleOrderCards ? <div className="muted small">Loading orders…</div> : null}
            {selectedDropIds.length && ordersError ? <div className="error" role="alert">{ordersError}</div> : null}
            {orderExports.error ? <div className="error" role="alert">{orderExports.error}</div> : null}
            {orderExports.notice ? <div className="muted small" role="status">{orderExports.notice}</div> : null}
            {selectedDropIds.length && hasVisibleOrderCards ? (
              <div className="order-list">
                {duplicateDrop && duplicateDropContent && duplicateFigures.length ? (
                  <div key={`${duplicateDrop.dropId}:duplicates`} className="card subtle">
                    <div className="card__head">
                      <div className="card__title">New Duplicates</div>
                    </div>
                    <div className="order-items">
                      <FulfillmentFigureTiles
                        dropId={duplicateDrop.dropId}
                        drop={duplicateDrop}
                        figureIds={duplicateFigures.map((entry) => entry.figureId)}
                        keyPrefix="duplicates"
                        figureNamePrefix={duplicateDrop.figureNamePrefix}
                        previewMode={duplicateDropContent.figures.fulfillmentPreviewMode}
                        figureMediaBase={duplicateFigureMediaBase}
                        figureMedia={duplicateDrop.figureMedia}
                        figureMetadataByKey={figureMetadataByKey}
                        labelOverride={({ figureId, mediaId }) => {
                          const duplicate = duplicateFigureByFigureId.get(figureId);
                          const labelId = duplicate?.labelId || (mediaId ? String(mediaId) : String(figureId));
                          const count = duplicate?.count || 0;
                          return `${labelId} x ${count}`;
                        }}
                      />
                    </div>
                  </div>
                ) : null}
                {groupedOrders.map((group) => (
                  <div
                    key={`${group.pageIndex}:${group.groupKey}`}
                    className="card subtle fulfillment-order-group"
                  >
                    {group.orders.map((order, index) => (
                      <FulfillmentOrderCard
                        key={fulfillmentOrderKey(order)}
                        order={order}
                        drop={dropById.get(order.dropId)}
                        figureMetadataByKey={figureMetadataByKey}
                        showContactInfo={!group.collapseSharedContact || index === 0}
                        showFullAddress={!group.collapseSharedContact || index === 0}
                        canAdminEditFulfillmentAddress={canAdminEditFulfillmentAddress}
                        secretCodeDownloadDisabled={orderExports.busy}
                        statusSaving={pendingStatusKeys.has(fulfillmentOrderKey(order))}
                        onEditAddress={handleOpenAddressModal}
                        onEditStatus={handleOpenUpdateModal}
                        onPrintLabel={handleOpenShipstationModal}
                        onDownloadSecretCode={orderExports.downloadSecretCodePng}
                      />
                    ))}
                  </div>
                ))}
              </div>
            ) : selectedDropIds.length && !loading && !ordersLoadError ? (
              <div className="muted small">
                {orderVisibilityFilter === 'all'
                  ? 'No orders.'
                  : orderVisibilityFilter === 'shipped'
                    ? 'No shipped orders.'
                    : orderVisibilityFilter === 'redeemed_for_irl'
                      ? 'No orders redeemed for IRL.'
                      : 'No unshipped orders.'}
              </div>
            ) : null}

            {selectedDropIds.length && loadingMore ? <div className="muted small">Loading more…</div> : null}
            {selectedDropIds.length && ordersLoadError ? (
              <div className="row">
                <span className="error" role="alert">{ordersLoadError}</span>
                <button type="button" className="secondary-light" onClick={() => void loadMore()}>
                  Retry loading orders
                </button>
              </div>
            ) : null}
            <div ref={setSentinel} />
          </section>
        )
      ) : null}

      <Modal
        open={Boolean(exportProgress)}
        title={exportingPng ? 'Preparing secret code PNG…'
          : exportProgress?.stage === 'reading' ? 'Loading all matching orders…' : 'Exporting Secret Codes ZIP'}
        ariaLabel="Export progress"
        className="fulfillment-export-progress__panel"
        overlayClassName="fulfillment-export-progress"
        showCloseButton={false}
        closeOnBackdropClick={false}
        suspended={walletModalVisible}
        returnFocusRef={exportProgress && !exportingPng ? exportButtonRef : undefined}
        onClose={orderExports.cancelExport}
      >
        {exportProgress && !exportingPng ? (
          <div role="status">
            {exportProgress.stage === 'reading' ? (
              <div className="muted small">{exportProgress.count} found</div>
            ) : exportProgress.stage === 'part' ? (
              <div className="small">
                {exportProgress.first === exportProgress.last
                  ? `PNG ${exportProgress.last}`
                  : `PNGs ${exportProgress.first}–${exportProgress.last}`} of {exportProgress.count}
              </div>
            ) : <>
              <div className="fulfillment-export-progress__percent">{exportProgress.percent}%</div>
              <div className="muted small">{exportProgress.count} {exportProgress.count === 1 ? 'PNG' : 'PNGs'}</div>
            </>}
          </div>
        ) : null}
        {exportProgress?.stage === 'part' ? (
          <button type="button" key={exportProgress.part} autoFocus onKeyDown={preventRepeatedActivation} onClick={() => {
            cancelExportRef.current?.focus({ preventScroll: true });
            exportProgress.save();
          }}>
            Download {exportProgress.last === exportProgress.count ? 'final ' : ''}part {exportProgress.part}
          </button>
        ) : null}
        <button ref={cancelExportRef} type="button" className="secondary-light"
          onKeyDown={preventRepeatedActivation} onClick={event => {
            if (event.detail <= 1) orderExports.cancelExport();
          }}>
          Cancel export
        </button>
      </Modal>

      <FulfillmentAddressModal
        key={`address:${scopeVersion}`}
        order={activeAddressOrder}
        canManage={canAdminEditFulfillmentAddress}
        suspended={walletModalVisible}
        isCurrentScope={isCurrentScope}
        onClose={handleCloseAddressModal}
        onOrderUpdated={updateOrder}
      />

      <FulfillmentShipStationModal
        key={`shipstation:${scopeVersion}`}
        order={activeShipstationOrder}
        canManage={hasFulfillmentAccess && signedIn}
        suspended={walletModalVisible}
        isCurrentScope={isCurrentScope}
        onClose={handleCloseShipstationModal}
        onOrderUpdated={updateOrder}
      />

      <FulfillmentStatusModal
        key={`status:${scopeVersion}`}
        order={activeUpdateOrder}
        canManage={hasFulfillmentAccess && signedIn}
        suspended={walletModalVisible}
        isCurrentScope={isCurrentScope}
        onClose={handleCloseUpdateModal}
        onOrderUpdated={updateOrder}
        onError={setOrdersError}
        api={statusApi}
      />

      {authError ? <div className="error">{authError}</div> : null}
    </div>
  );
}
