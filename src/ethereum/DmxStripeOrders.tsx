import { resolveFulfillmentTrackingHref, normalizeOptionalFulfillmentTrackingCode } from '../../shared/fulfillmentTracking';
import { displayOrderStatus, formatOrderDate, shouldShowDeliveryTrackingCode } from '../shop/account/display';
import { ShipmentHistoryContinuation } from '../shop/ui/ShipmentHistoryContinuation';
import type { useDmxStripeCheckout } from './useDmxStripeCheckout';
import { dmxFulfillmentCardImage } from '../../shared/fulfillmentProducts';

export function DmxStripeOrders({ checkout }: { checkout: ReturnType<typeof useDmxStripeCheckout> }) {
  if (!checkout.hasSavedOrders && !checkout.deliveries.length && !checkout.history.hasMore && !checkout.error && !checkout.missingOrder) return null;
  const pending = checkout.orders.filter(order => order.state !== 'ready_to_ship' &&
    !checkout.deliveries.some(delivery => delivery.stripeCheckoutSessionId === order.sessionId));
  return <section className="app-section shipments-section" aria-label="DMX card orders">
    <div className="app-section__head"><div className="app-section__title">Card orders</div></div>
    <div className="delivery-list">
      {pending.map(order => <div className="delivery-row" key={order.sessionId}>
        <div className="delivery-row__head">
          <div className="delivery-row__title">{order.quantity} {order.quantity === 1 ? 'card' : 'cards'}</div>
          <div className="delivery-status" role="status">{order.state === 'manual_review' ? 'Payment received · Order needs attention'
            : order.state === 'allocating' ? 'Payment confirmed · Order received'
              : order.state === 'unavailable' ? 'Order status temporarily unavailable' : 'Awaiting payment confirmation'}</div>
        </div>
        {order.state === 'allocating' ? <>
          <div className="muted small">You can close this page. Your order will keep processing.</div>
          {order.provisionalCardIds ? <>
            <div className="muted small" role="status">Confirming assignment</div>
            <div className="figure-grid shipment-item-grid">{order.provisionalCardIds.map(tokenId => <div className="figure-tile shipment-item-tile" key={tokenId}>
              <img className="figure-image dmx-card--listed" src={dmxFulfillmentCardImage(tokenId)} alt={`Card #${tokenId}`} loading="lazy" />
              <div className="muted small">Card #{tokenId}</div>
            </div>)}</div>
          </> : null}
        </> : null}
        {order.state === 'manual_review' ? <div className="muted small">{order.retrying
          ? 'Your payment is recorded. We’re retrying your order.'
          : 'Your payment is recorded. Contact support for help with this order.'}</div> : null}
      </div>)}
      {checkout.deliveries.map(order => {
        const tracking = shouldShowDeliveryTrackingCode(order) ? normalizeOptionalFulfillmentTrackingCode(order.fulfillmentTrackingCode) : '';
        const href = resolveFulfillmentTrackingHref(tracking);
        return <div className="delivery-row" key={order.deliveryId}>
          <div className="delivery-row__head">
            <div><div className="delivery-row__title">DMX · Order {order.deliveryId}</div><div className="muted small">{formatOrderDate(order)}</div></div>
            <div className="delivery-status"><div>{displayOrderStatus(order)}</div>
              {tracking ? href ? <a className="tracking-link small" href={href} target="_blank" rel="noopener noreferrer">Tracking</a>
                : <div className="tracking-code-readout mono small">{tracking}</div> : null}
            </div>
          </div>
          <div className="figure-grid shipment-item-grid">{order.items.map(item => <div className="figure-tile shipment-item-tile" key={item.refId}>
            <img className="figure-image dmx-card--listed" src={dmxFulfillmentCardImage(item.refId)} alt={`Card #${item.refId}`} loading="lazy" />
            <div className="muted small">Card #{item.refId}</div>
          </div>)}</div>
          <div className="muted small">Use the link on each physical card to claim it when it arrives.</div>
        </div>;
      })}
    </div>
    {checkout.missingOrder
      ? <div className="muted small" role="status">{checkout.loading ? 'Checking your card orders…' : 'Your order status is not available yet.'}</div> : null}
    {checkout.error && !checkout.hasSavedOrders && !checkout.deliveries.length && !checkout.missingOrder
      ? <div className="muted small" role="status">Could not load your card orders. Try again.</div> : null}
    {checkout.error || pending.length || (checkout.missingOrder && !checkout.loading)
      ? <button type="button" className="link small" onClick={checkout.refresh}>Check order status again</button> : null}
    <ShipmentHistoryContinuation {...checkout.history} />
  </section>;
}
