import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { isDmxStripeDropId } from '../../shared/ethereum/dmxStripe';
import { consumeStripeCheckoutReturnFromUrl, useStripeCheckoutPath } from '../lib/stripeCheckoutReturn';
import { createStripeRecoveryController, visibleStripeRecovery, type StripeRecoveryInput } from '../shop/purchase/stripeRecoveryController';
import { browserStripeRecoveryRuntime } from '../shop/purchase/stripeRecoveryRuntime';

export function useStripeCheckoutRecovery(input: StripeRecoveryInput & { routePath?: string }) {
  const client = useQueryClient();
  const controller = useMemo(() => createStripeRecoveryController(browserStripeRecoveryRuntime(client)), [client]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const path = useStripeCheckoutPath();

  useLayoutEffect(() => controller.detach, [controller]);
  useLayoutEffect(() => {
    if (!path || (input.routePath && input.routePath !== path)) controller.update(input);
    else if (isDmxStripeDropId(path.slice(1))) controller.update(input, { status: 'cancel' });
    else controller.update(input, consumeStripeCheckoutReturnFromUrl());
  });

  return { ...visibleStripeRecovery(state, input), rememberCheckoutStarted: controller.rememberCheckoutStarted };
}
