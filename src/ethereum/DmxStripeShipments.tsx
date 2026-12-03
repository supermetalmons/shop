import { DmxPendingShipment, DmxShipmentItems } from '../shop/ui/DmxShipmentItems';
import { ShopShipmentList } from '../shop/ui/ShopShipmentList';
import { ShipmentHistoryContinuation } from '../shop/ui/ShipmentHistoryContinuation';
import type { useDmxStripeCheckout } from './useDmxStripeCheckout';
import type { ShopRevealController } from '../shop/reveal/useShopReveal';
import { dmxStripeNetwork, type DmxStripeChainId } from '../../shared/ethereum/dmxStripe';

export function DmxStripeShipments({ checkout, showRecovery, chainId, openImageViewer }: {
  checkout: ReturnType<typeof useDmxStripeCheckout>; showRecovery: boolean;
  chainId: DmxStripeChainId;
  openImageViewer?: ShopRevealController['openImageViewer'];
}) {
  const pending = checkout.orders.filter(order => order.provisionalCardIds?.length &&
    !checkout.deliveries.some(delivery => delivery.stripeCheckoutSessionId === order.sessionId));
  return <>
    {pending.length || checkout.deliveries.length ? <ShopShipmentList orders={checkout.deliveries}
      renderItems={order => <DmxShipmentItems cardIds={order.items.map(item => item.refId)}
        dropId={order.dropId} shipmentId={order.deliveryId} openImageViewer={openImageViewer} />}>
      {pending.map(order => <DmxPendingShipment key={order.sessionId} cardIds={order.provisionalCardIds!}
        dropId={dmxStripeNetwork(chainId).dropId} shipmentId={order.sessionId} openImageViewer={openImageViewer} />)}
    </ShopShipmentList> : null}
    {showRecovery ? <div className="muted small" role="status">
      Order status is unavailable. <button type="button" className="link small" onClick={checkout.refresh}>Check order status again</button>
    </div> : null}
    <ShipmentHistoryContinuation {...checkout.history} />
  </>;
}
