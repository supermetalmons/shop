import { dmxFulfillmentCardImage, dmxFulfillmentCardLabel } from '../../shared/fulfillmentProducts';
import { ShopShipmentList } from '../shop/ui/ShopShipmentList';
import { ShipmentHistoryContinuation } from '../shop/ui/ShipmentHistoryContinuation';
import type { useDmxRedemption } from './useDmxRedemption';

export function DmxRedemptionShipments({ redemption, showEmptyState = true }: {
  redemption: ReturnType<typeof useDmxRedemption>; showEmptyState?: boolean;
}) {
  if (!redemption.scope) return null;
  const orderId = redemption.journal?.prepared?.orderId ?? redemption.journal?.status?.orderId;
  const inHistory = redemption.history.orders.some(order => order.deliveryId === orderId && order.dropId === redemption.session?.dropId);
  const pending = redemption.journal?.attempted && !redemption.journal.status?.orderPublished && !inHistory;
  return <>
    {redemption.error ? <div className="muted small" role="status">{redemption.error}</div> : null}
    {redemption.failure ? <div className="muted small" role="status">{redemption.failure}</div> : null}
    {!redemption.session ? <div className="muted small">
      <button type="button" className="link small" disabled={redemption.busy} onClick={() => { void redemption.signIn(); }}>
        {redemption.busy ? 'Signing in…' : 'Sign in to view shipments'}
      </button>
    </div> : <>
      {pending ? <div className="delivery-list"><div className="delivery-row">
        <div className="delivery-row__head">
          <div className="delivery-row__title">{redemption.journal!.tokenIds.length} {redemption.journal!.tokenIds.length === 1 ? 'card' : 'cards'}</div>
          <div className="delivery-status" role="status">Confirming shipment…</div>
        </div>
        <div className="muted small">You can close this page. Your shipment will keep processing.</div>
      </div></div> : null}
      <ShopShipmentList orders={redemption.history.orders} renderItems={order => <div className="figure-grid shipment-item-grid">
        {order.items.map(item => <div className="figure-tile shipment-item-tile" key={item.refId}>
          <img src={dmxFulfillmentCardImage(item.refId)} alt={dmxFulfillmentCardLabel(item.refId)}
            loading="lazy" className="figure-image dmx-card--listed" draggable={false} />
          <span className="muted small">{dmxFulfillmentCardLabel(item.refId)}</span>
        </div>)}
      </div>} />
      {showEmptyState && !pending && !redemption.error && !redemption.failure && !redemption.history.orders.length && redemption.historyReady
        ? <div className="muted small">No shipments yet.</div> : null}
      {redemption.historyError || redemption.statusError ? <div className="muted small" role="status">
        Could not load your shipment status. <button type="button" className="link small" onClick={redemption.refresh}>Check order status again</button>
      </div> : null}
      <ShipmentHistoryContinuation {...redemption.history} />
    </>}
  </>;
}
