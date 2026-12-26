import type { commerceRoutes } from './commerce.ts';
import type { dmxOrdersRoute } from './dmxOrders.ts';
import type { fulfillmentRoutes } from './fulfillment.ts';
import type { preorderRoutes } from './preorders.ts';
import type { profileRoutes } from './profile.ts';
import type { ApiRoute } from './validatedRoute.ts';

type Values<T> = T[keyof T];
type Route = Values<typeof commerceRoutes> | typeof dmxOrdersRoute | Values<typeof fulfillmentRoutes> |
  Values<typeof preorderRoutes> | Values<typeof profileRoutes>;
type Contracts = { [R in Route as R['path']]: R['decode'] };
export type AuthenticatedApiPath = keyof Contracts;
export type SingleApiPath<P extends AuthenticatedApiPath> = { [K in P]: [P] extends [K] ? K : never }[P];
export type ApiRequest<P extends AuthenticatedApiPath> = Parameters<Contracts[P]>[1];
export type ApiResult<P extends AuthenticatedApiPath> = NonNullable<ReturnType<Contracts[P]>>;
export type AuthenticatedRoute<P extends AuthenticatedApiPath> = ApiRoute<SingleApiPath<P>, ApiRequest<P>, ApiResult<P>>;
