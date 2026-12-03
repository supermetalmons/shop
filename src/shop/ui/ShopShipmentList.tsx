import type { ReactNode } from 'react';
import type { DeliveryOrderSummary } from '../../types';
import { fulfillmentProductForDrop } from '../../../shared/fulfillmentProducts';
import { normalizeOptionalFulfillmentTrackingCode, resolveFulfillmentTrackingHref } from '../../../shared/fulfillmentTracking';
import { displayOrderStatus, formatOrderDate, shouldShowDeliveryTrackingCode } from '../account/display';

type Props = {
  orders: DeliveryOrderSummary[];
  renderItems: (order: DeliveryOrderSummary) => ReactNode;
  titleForDrop?: (dropId: string) => string | undefined;
  children?: ReactNode;
};

export function ShopShipmentList({ orders, renderItems, titleForDrop, children }: Props) {
  return <div className="delivery-list">
    {children}
    {orders.map(order => {
      const trackingCode = shouldShowDeliveryTrackingCode(order)
        ? normalizeOptionalFulfillmentTrackingCode(order.fulfillmentTrackingCode) : '';
      const trackingHref = resolveFulfillmentTrackingHref(trackingCode);
      return <div key={`${order.dropId}:${order.deliveryId}`} className="delivery-row">
        <div className="delivery-row__head">
          <div>
            <div className="delivery-row__title">{titleForDrop?.(order.dropId) || fulfillmentProductForDrop(order.dropId)?.displayName || order.dropId}</div>
            <div className="muted small">{formatOrderDate(order)}</div>
          </div>
          <div className="delivery-status">
            <div>{displayOrderStatus(order)}</div>
            {trackingCode ? trackingHref
              ? <a className="tracking-link small" href={trackingHref} target="_blank" rel="noopener noreferrer">Tracking</a>
              : <div className="tracking-code-readout mono small">{trackingCode}</div> : null}
          </div>
        </div>
        {order.items.length ? renderItems(order) : <div className="muted small">Items unavailable.</div>}
      </div>;
    })}
  </div>;
}
