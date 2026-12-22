import { useLayoutEffect, useMemo, useState } from 'react';
import { createStripeCheckout } from '../shop/purchase/stripeCheckout';

export function useStripeCheckoutLaunch(activeDropId?: string) {
  const checkout = useMemo(() => createStripeCheckout(activeDropId === undefined ? 'storefront' : 'drop'), [activeDropId]);
  const [view, setView] = useState(checkout.getView);
  useLayoutEffect(() => checkout.attach(setView), [checkout]);
  return { launch: checkout.launch, ...view };
}
