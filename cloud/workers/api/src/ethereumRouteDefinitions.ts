import { ethereumCommerceRoutes as orders } from '../../../../shared/api/ethereumCommerce.js';
import { ethereumProfileRoutes as profile } from '../../../../shared/api/ethereumProfile.js';
import { ethereumPublicRoutes as storefront } from '../../../../shared/api/ethereumPublic.js';
import { ethereumRevealRoutes as reveal } from '../../../../shared/api/ethereumReveal.js';
import { ethereumAuth } from './ethereumAuth.js';
import { ethereumCheckout } from './ethereumCheckout.js';
import { ethereumCommerce } from './ethereumCommerce.js';
import { ethereumProfile } from './ethereumProfile.js';
import { ethereumPublicRequest } from './ethereumPublic.js';
import { ethereumRelics } from './ethereumRelics.js';
import { ethereumReveal } from './ethereumReveal.js';
import { ethereumOwnerHatching } from './ethereumOwnerHatching.js';
import { ethereumConfig, type EthereumContext, type EthereumRequestContext } from './ethereumRuntime.js';
import type { DeferredWork } from './deferredWork.js';

export type EthereumRequestDependencies = {
  nowMs?: () => number; fetch?: typeof fetch;
  cache?: Pick<Cache, 'match' | 'put'> | null; defer?: DeferredWork;
};

const contracts = [
  ...Object.values(storefront), ...Object.values(orders), ...Object.values(profile), ...Object.values(reveal),
];
type Contract = typeof contracts[number];
type EthereumResult = NonNullable<ReturnType<Contract['decode']>>;

type EthereumRouteDefinition = Readonly<{
  methods: readonly ('GET' | 'POST')[];
  handler: (request: Request, context: EthereumRequestContext, path: string, dependencies: EthereumRequestDependencies) => Promise<EthereumResult>;
  commerceMutation: boolean;
  originPolicy: 'profile' | 'checkout-status' | 'reveal' | 'public-read' | 'public-confirm';
  publicRateLimit: boolean;
}>;

function configuredHandler(handler: (request: Request, context: EthereumContext, path: string) => Promise<EthereumResult>): EthereumRouteDefinition['handler'] {
  return (request, context, path) => handler(request, { ...context, config: ethereumConfig(context.env) }, path);
}

const commerce = configuredHandler(ethereumCommerce);
const checkout = configuredHandler(ethereumCheckout);

export function unregisteredEthereumHandler(path: string): EthereumRouteDefinition['handler'] {
  if (path.startsWith('/ethereum/111k/checkout/')) return checkout;
  if (path.startsWith('/ethereum/auth/')) return ethereumAuth;
  return commerce;
}

const profilePolicy = { commerceMutation: false, originPolicy: 'profile', publicRateLimit: false } as const;
const publicRead = { handler: ethereumPublicRequest, commerceMutation: false, originPolicy: 'public-read', publicRateLimit: true } as const;
const checkoutWrite = { ...profilePolicy, handler: checkout, commerceMutation: true };
const deliveryWrite = { ...profilePolicy, handler: commerce, commerceMutation: true };
const revealRead = { ...profilePolicy, handler: ethereumReveal, originPolicy: 'reveal' } as const;

const policies = {
  [reveal.ready.path]: { ...profilePolicy, handler: ethereumOwnerHatching, originPolicy: 'public-read' },
  [reveal.hatch.path]: { ...profilePolicy, handler: ethereumOwnerHatching, originPolicy: 'public-confirm' },
  [reveal.transaction.path]: revealRead,
  [reveal.tokens.path]: revealRead,
  [storefront.config.path]: publicRead,
  [storefront.stats.path]: publicRead,
  [storefront.relics.path]: { ...publicRead, handler: ethereumRelics, originPolicy: 'checkout-status' },
  [storefront.inventory.path]: publicRead,
  [storefront.metadata.path]: publicRead,
  [storefront.transactionsConfirm.path]: { ...publicRead, originPolicy: 'public-confirm' },
  [profile.authChallenge.path]: { ...profilePolicy, handler: ethereumAuth },
  [profile.authVerify.path]: { ...profilePolicy, handler: ethereumAuth },
  [profile.authLogout.path]: { ...profilePolicy, handler: ethereumAuth },
  [profile.profile.path]: { ...profilePolicy, handler: ethereumProfile },
  [profile.addresses.path]: { ...profilePolicy, handler: ethereumProfile },
  [profile.shipments.path]: { ...profilePolicy, handler: ethereumProfile },
  [orders.deliveryPrepare.path]: deliveryWrite,
  [orders.deliveryConfirm.path]: deliveryWrite,
  [orders.claimPrepare.path]: deliveryWrite,
  [orders.claimConfirm.path]: deliveryWrite,
  [orders.create.path]: checkoutWrite,
  [orders.status.path]: { ...profilePolicy, handler: checkout, originPolicy: 'checkout-status' },
  [orders.prepare.path]: checkoutWrite,
  [orders.submission.path]: checkoutWrite,
  [orders.refresh.path]: checkoutWrite,
} satisfies Record<Contract['path'], Omit<EthereumRouteDefinition, 'methods'>>;

const routes = new Map<string, EthereumRouteDefinition>();
for (const { path, method } of contracts) {
  const methods = routes.get(path)?.methods ?? [];
  if (!methods.includes(method)) routes.set(path, { ...policies[path], methods: [...methods, method] });
}

export const ethereumRouteDefinitions: ReadonlyMap<string, EthereumRouteDefinition> = routes;

export function ethereumRouteDefinition(path: string): EthereumRouteDefinition | undefined {
  return routes.get(path);
}
