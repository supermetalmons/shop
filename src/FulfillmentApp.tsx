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
import { useFigureMetadataSnapshot, useFigureMetadataTargets } from './hooks/useFigureMetadata';
import { resolveDropContent } from './lib/dropContent';
import { fulfillmentOrderLooseFigureIds } from './lib/fulfillmentCodes';
import { FulfillmentOrderCard } from './fulfillment/FulfillmentOrderCard';
import { FulfillmentOrdersSection } from './fulfillment/FulfillmentOrdersSection';
import { FulfillmentManualReviewMenu } from './fulfillment/FulfillmentManualReviewMenu';
import { FulfillmentFigureTiles } from './fulfillment/FulfillmentMedia';
import { FulfillmentStatusModal } from './fulfillment/FulfillmentStatusModal';
import { FulfillmentAddressModal } from './fulfillment/FulfillmentAddressModal';
import { FulfillmentShipStationModal } from './fulfillment/FulfillmentShipStationModal';
import { useFulfillmentOrders } from './fulfillment/useFulfillmentOrders';
import { useFulfillmentManualReview } from './fulfillment/useFulfillmentManualReview';
import { useFulfillmentDuplicates } from './fulfillment/useFulfillmentDuplicates';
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
  type FrontendDeploymentConfig,
} from './config/deployment';
import { hasFulfillmentAddressAdminAccess, listAllowedFulfillmentDropIds } from './lib/fulfillmentAccess';
import { fulfillmentOrderKey, groupFulfillmentOrders } from './fulfillment/orders';
import type { StatusSaveResult } from './fulfillment/orderTracking';
import {
  collectFulfillmentFigureMetadataTargets,
} from './fulfillment/figureMetadata';
import { listFulfillmentProducts } from '../shared/fulfillmentProducts';
import { LITTLE_SWAG_BOXES_DROP_ID } from '../shared/fulfillmentDuplicates';

function listOrderFigureIds(order: FulfillmentOrder): number[] {
  return [...fulfillmentOrderLooseFigureIds(order), ...order.boxes.flatMap((box) => box.dudeIds)];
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
  const { visibleProducts, dropById } = useMemo(() => {
    const products = listFulfillmentProducts();
    const allowed = new Set(listAllowedFulfillmentDropIds(walletAddress, products.map(product => product.dropId)));
    const visibleProducts = products.filter(product => allowed.has(product.dropId));
    const dropById = new Map(listFrontendDrops().filter(drop => allowed.has(drop.dropId)).map(drop => [drop.dropId, drop]));
    return { visibleProducts, dropById };
  }, [walletAddress]);
  const selectedProducts = useMemo(
    () => visibleProducts.filter(product => selectedDropId ? product.dropId === selectedDropId : product.includeInAllDrops),
    [visibleProducts, selectedDropId],
  );
  const selectedDropIds = useMemo(() => selectedProducts.map(product => product.dropId), [selectedProducts]);
  const duplicateDrop = selectedDropIds.includes(LITTLE_SWAG_BOXES_DROP_ID) ? dropById.get(LITTLE_SWAG_BOXES_DROP_ID) : undefined;
  const duplicateDropContent = useMemo(() => (duplicateDrop ? resolveDropContent(duplicateDrop) : null), [duplicateDrop]);
  const duplicateFigureMediaBase = duplicateDropContent?.figures.fulfillmentMediaBaseUrl;
  const signedIn = Boolean(authenticatedWallet && authenticatedWallet === walletAddress);
  const walletHasFulfillmentAccess = visibleProducts.length > 0;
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
  const [pendingStatusUpdates, setPendingStatusUpdates] = useState<{
    orderKey: string; dropId: string; walletAddress: string; request: Promise<StatusSaveResult>;
  }[]>([]);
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
    if (walletAddress && selectedDropId && !selectedProducts.length) onSelectedDropIdChange('');
  }, [onSelectedDropIdChange, selectedDropId, selectedProducts, walletAddress]);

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
    orderVisibilityFilter,
    pendingStatusUpdates,
    onReset: resetOrderUi,
  });

  const review = useFulfillmentManualReview({
    walletAddress: authenticatedWallet, enabled: hasFulfillmentAccess, dropIds: selectedDropIds, open: manualReviewMenuOpen,
  });
  useEffect(() => {
    if (!review.visible && manualReviewMenuOpen) {
      setManualReviewMenuOpen(false);
    }
  }, [review.visible, manualReviewMenuOpen]);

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

  const {
    figures: duplicateFigures, loading: duplicatesLoading, refreshing: duplicatesRefreshing,
    failed: duplicatesFailed, refresh: refreshDuplicates,
  } = useFulfillmentDuplicates({
    enabled: Boolean(duplicateDrop) && orderVisibilityFilter === 'not_shipped',
    saving: pendingStatusUpdates.some(update => update.dropId === LITTLE_SWAG_BOXES_DROP_ID),
    isCurrentScope,
  });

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
  function trackStatusSave(order: FulfillmentOrder, request: Promise<StatusSaveResult>) {
    const pending = { orderKey: fulfillmentOrderKey(order), dropId: order.dropId, walletAddress: authenticatedWallet, request };
    setPendingStatusUpdates(updates => [...updates, pending]);
    const finish = () => {
      setPendingStatusUpdates(updates => updates.filter(update => update !== pending));
      if (pending.dropId === LITTLE_SWAG_BOXES_DROP_ID) refreshDuplicates();
    };
    void request.then(finish, finish);
  }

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
          <FulfillmentOrdersSection
            inert={Boolean(exportProgress)}
            showDuplicates={duplicateFigures.length > 0}
            shipStationOpen={Boolean(activeShipstationOrder) && !walletModalVisible}
          >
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
                {visibleProducts.filter(product => product.kind !== 'solana').map(product => <option key={product.dropId} value={product.dropId}>
                  {product.displayName} · Ethereum {product.testnet ? 'testnet' : 'mainnet'}
                </option>)}
                {visibleProducts.filter(product => product.kind === 'solana').map(product => (
                  <option key={product.dropId} value={product.dropId}>
                    {product.dropId}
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
                  {review.visible ? (
                    <div className="manual-review-menu-wrap" ref={manualReviewMenuRef}>
                      <button
                        type="button"
                        className="manual-review-button"
                        aria-label={review.count === undefined && review.paused ? 'Needs manual review, waiting for a connection' :
                          review.count === undefined ? 'Needs manual review, count unavailable' :
                          `Needs manual review, ${review.partial ? 'at least ' : ''}${review.count} ${review.count === 1 ? 'checkout' : 'checkouts'}`}
                        aria-haspopup="dialog"
                        aria-expanded={manualReviewMenuOpen}
                        title="Needs manual review"
                        onClick={() => {
                          setExportMenuOpen(false);
                          setManualReviewMenuOpen((open) => !open);
                        }}
                      >
                        <FiAlertTriangle aria-hidden="true" />
                        <span>{review.count ?? '?'}{review.partial && '+'}</span>
                      </button>
                      {manualReviewMenuOpen ? (
                        <FulfillmentManualReviewMenu
                          total={review.count}
                          checkouts={review.checkouts}
                          showDropId={showManualReviewDropId}
                          hasMore={review.hasMore}
                          loading={review.loading}
                          paused={review.paused}
                          error={review.error}
                          onLoadMore={review.loadMore}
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
                      showCodes={selectedProducts.some(product => product.claimCodes !== 'none')}
                    /> : null}
                  </div>
                </div>
              ) : null}
            </div>
            {selectedDropIds.length && loading && !groupedOrders.length ? <div className="muted small">Loading orders…</div> : null}
            {selectedDropIds.length && ordersError ? <div className="error" role="alert">{ordersError}</div> : null}
            {orderExports.error ? <div className="error" role="alert">{orderExports.error}</div> : null}
            {orderExports.notice ? <div className="muted small" role="status">{orderExports.notice}</div> : null}
            {duplicatesLoading && <div className="muted small">Loading duplicate counts…</div>}
            {duplicatesFailed && !duplicateFigures.length && (
              <div className="row">
                <span className="error" role="alert">Couldn’t load duplicate counts.</span>
                <button type="button" className="secondary-light" onClick={refreshDuplicates}>
                  Retry loading duplicate counts
                </button>
              </div>
            )}
            {selectedDropIds.length && hasVisibleOrderCards ? (
              <div className="order-list">
                {duplicateDrop && duplicateDropContent && duplicateFigures.length ? (
                  <div key={`${duplicateDrop.dropId}:duplicates`} className="card subtle">
                    <div className="card__head">
                      <div className="card__title">New Duplicates</div>
                      {duplicatesRefreshing && <span className="muted small" role="status">Updating…</span>}
                      {duplicatesFailed && (
                        <span className="small" role="alert">
                          Refresh failed.{' '}
                          <button type="button" className="link small" aria-label="Retry loading duplicate counts" onClick={refreshDuplicates}>
                            Retry
                          </button>
                        </span>
                      )}
                    </div>
                    <div className="order-items" aria-busy={duplicatesRefreshing}>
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
                        labelOverride={({ index }) => {
                          const { mediaId, count } = duplicateFigures[index];
                          return `${mediaId} x ${duplicatesRefreshing ? '…' : duplicatesFailed ? '—' : count}`;
                        }}
                      />
                    </div>
                  </div>
                ) : null}
                {groupedOrders.map((group) => (
                  <div
                    key={group.firstOrderKey}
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
            ) : selectedDropIds.length && !loading && !loadingMore && !hasMore && !ordersLoadError && !duplicatesLoading ? (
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
          </FulfillmentOrdersSection>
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
        key={JSON.stringify([authenticatedWallet, hasFulfillmentAccess, selectedDropIds])}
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
        onSaveStarted={trackStatusSave}
      />

      {authError ? <div className="error">{authError}</div> : null}
    </div>
  );
}
