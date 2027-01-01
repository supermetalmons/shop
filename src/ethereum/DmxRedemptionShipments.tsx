import { DmxPendingShipment, DmxShipmentItems } from '../shop/ui/DmxShipmentItems';
import { ShopShipmentList } from '../shop/ui/ShopShipmentList';
import { ShipmentHistoryContinuation } from '../shop/ui/ShipmentHistoryContinuation';
import type { useDmxRedemption } from './useDmxRedemption';
import type { ShopRevealController } from '../shop/reveal/useShopReveal';

export function DmxRedemptionShipments({ redemption, showEmptyState = true, openImageViewer }: {
  redemption: ReturnType<typeof useDmxRedemption>; showEmptyState?: boolean;
  openImageViewer?: ShopRevealController['openImageViewer'];
}) {
  if (!redemption.scope) return null;
  const orderId = redemption.journal?.prepared?.orderId ?? redemption.journal?.status?.orderId;
  const inHistory = redemption.history.orders.some(order => order.deliveryId === orderId && order.dropId === redemption.session?.dropId);
  const orders = redemption.history.orders.filter(order => order.items.some(item => item.kind === 'dude'));
  const pending = redemption.journal?.attempted && redemption.journal.tokenIds.length > 0 && !redemption.journal.status?.orderPublished && !inHistory;
  return <>
    {redemption.error ? <div className="muted small" role="status">{redemption.error}</div> : null}
    {redemption.failure ? <div className="muted small" role="status">{redemption.failure}</div> : null}
    {!redemption.session ? <div className="muted small">
      <button type="button" className="link small" disabled={redemption.busy} onClick={() => { void redemption.signIn(); }}>
        {redemption.busy ? 'Signing in…' : 'Sign in to view shipments'}
      </button>
    </div> : <>
      {pending || orders.length ? <ShopShipmentList orders={orders} renderItems={order =>
        <DmxShipmentItems cardIds={order.items.filter(item => item.kind === 'dude').map(item => item.refId)}
          dropId={order.dropId} shipmentId={order.deliveryId} openImageViewer={openImageViewer} />}>
        {pending ? <DmxPendingShipment cardIds={redemption.journal!.tokenIds.map(Number)}
          dropId={redemption.session.dropId} shipmentId={redemption.journal!.requestId} openImageViewer={openImageViewer} /> : null}
      </ShopShipmentList> : null}
      {showEmptyState && !pending && !redemption.error && !redemption.failure && !orders.length && !redemption.history.hasMore && redemption.history.ready
        ? <div className="muted small">No shipments yet.</div> : null}
      {redemption.history.initialError || redemption.statusError ? <div className="muted small" role="status">
        Could not load your shipment status. <button type="button" className="link small" onClick={redemption.refresh}>Check order status again</button>
      </div> : null}
      <ShipmentHistoryContinuation {...redemption.history} />
    </>}
  </>;
}
