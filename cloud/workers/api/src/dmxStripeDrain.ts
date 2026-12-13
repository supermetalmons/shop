import v2 from '../../../../releases/dmx-sale-mainnet-v2/deployment.json' with { type: 'json' };
import type { DmxDrainPage } from '../../../../shared/ethereum/dmxDrain.js';
import { DMX_MAINNET_STRIPE_DROP_ID, isDmxStripeSessionId } from '../../../../shared/ethereum/dmxStripe.js';
import { validateDmxStripeSessionIdentity } from '../../../../shared/stripeWebhook.js';
import { stripeClientForKey } from './stripeCheckout/provider.js';
import { isStripeCredentialError, stripeKeysForMode, type StripeProviderEnv } from './stripeProviderConfig.js';

export async function readDmxStripeDrainPage(env: StripeProviderEnv, cursor: string | null,
  getClient = stripeClientForKey): Promise<DmxDrainPage> {
  if (cursor !== null && !isDmxStripeSessionId(cursor, 1)) throw new Error('Invalid checkout cursor.');
  for (const key of stripeKeysForMode(env, 'live')) {
    try {
      const stripe = await getClient(key, 'live');
      const page = await stripe.checkout.sessions.list({
        limit: 100, created: { gte: v2.latestClosedState.timestamp - 86_400 },
        ...(cursor && { starting_after: cursor }),
      }, { timeout: 20_000, maxNetworkRetries: 0 });
      const sessions: DmxDrainPage['sessions'] = [];
      for (const item of page.data) {
        const metadata = item.metadata ?? {};
        if (metadata.dropId !== DMX_MAINNET_STRIPE_DROP_ID && metadata.controllerAddress !== v2.controller) continue;
        validateDmxStripeSessionIdentity(metadata, { chainId: 1, collectionAddress: v2.collection, controllerAddress: v2.controller });
        if (!item.livemode || item.mode !== 'payment' || item.currency !== 'usd' || !isDmxStripeSessionId(item.id, 1) ||
          !item.status || !item.amount_subtotal || !/^([1-9]|1[0-5])$/.test(metadata.quantity)) throw new Error('Invalid DMX session.');
        sessions.push({ sessionId: item.id, status: item.status, paymentStatus: item.payment_status,
          quantity: Number(metadata.quantity), subtotal: item.amount_subtotal });
      }
      const nextCursor = page.has_more ? page.data.at(-1)?.id : null;
      if (typeof page.has_more !== 'boolean' || nextCursor !== null && (!nextCursor || !isDmxStripeSessionId(nextCursor, 1))) {
        throw new Error('Incomplete Stripe session page.');
      }
      return { sessions, nextCursor };
    } catch (error) {
      if (!isStripeCredentialError(error)) throw new Error('Cannot verify live DMX Stripe sessions.');
    }
  }
  throw new Error('Live DMX Stripe sessions unavailable.');
}
