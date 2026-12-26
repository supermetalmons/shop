import { Component, type ReactNode, type SyntheticEvent } from 'react';
import { restoreViewportScrollPosition } from '../lib/viewportScroll';

type Props = {
  children: ReactNode;
  inert: boolean;
  showDuplicates: boolean;
  shipStationOpen: boolean;
};

type OrderPosition = { order: Element; top: number };

export class FulfillmentOrdersSection extends Component<Props, Record<string, never>, OrderPosition | null> {
  private activeOrder: Element | null = null;
  private lockedPosition: OrderPosition | null = null;

  private rememberOrder = (event: SyntheticEvent) => {
    if (event.target instanceof Element) this.activeOrder = event.target.closest('.fulfillment-order-section');
  };

  getSnapshotBeforeUpdate(previous: Props): OrderPosition | null {
    const order = this.activeOrder;
    if (previous.showDuplicates || !this.props.showDuplicates || !order?.isConnected) return null;
    const { top, bottom } = order.getBoundingClientRect();
    return bottom > 0 && top < window.innerHeight ? { order, top } : null;
  }

  componentDidUpdate(previous: Props, _state: unknown, snapshot: OrderPosition | null) {
    if (this.props.showDuplicates || !this.activeOrder?.isConnected) this.activeOrder = null;
    // ShipStation restores the pre-dialog scroll offset when it releases its scroll lock.
    const unlocking = previous.shipStationOpen && !this.props.shipStationOpen;
    const position = snapshot ?? (unlocking ? this.lockedPosition : null);
    if (snapshot || unlocking) this.lockedPosition = this.props.shipStationOpen ? snapshot : null;
    if (!position?.order.isConnected || !this.props.showDuplicates) return;
    const delta = position.order.getBoundingClientRect().top - position.top;
    if (Math.abs(delta) >= 1) restoreViewportScrollPosition({ left: window.scrollX, top: window.scrollY + delta });
  }

  render() {
    return (
      <section
        className="orders"
        inert={this.props.inert}
        onPointerDownCapture={this.rememberOrder}
        onFocusCapture={this.rememberOrder}
        onClickCapture={this.rememberOrder}
      >
        {this.props.children}
      </section>
    );
  }
}
