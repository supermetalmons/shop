import { apiResponse } from '../../cloud/workers/api/src/httpResponse.ts';
import { bindRequestSchema } from '../../cloud/workers/api/src/authenticatedRequest.ts';
import { z } from 'zod';
import { commerceRoutes } from '../../shared/api/commerce.ts';
import type { ApiRequest, ApiResult } from '../../shared/api/contracts.ts';
import { endpoint } from '../../src/api/endpoint.ts';
import { requestProfileApi, type AuthenticatedApiCall, type ProfileApiClientDependencies } from '../../src/api/transport.ts';

declare const call: AuthenticatedApiCall;
declare const dependencies: ProfileApiClientDependencies;
declare const selected: typeof commerceRoutes.checkout | typeof commerceRoutes.adminPrepare;
const checkout = { dropId: 'card_nft_2' };
const decodeCheckout = () => ({ id: 'cs_test_1', url: 'https://example.com', livemode: false });

// @ts-expect-error The selected route could require an admin preparation request.
call(selected, checkout);
// @ts-expect-error Raw transport also requires a single path.
requestProfileApi(selected.path, checkout, dependencies);
// @ts-expect-error Endpoint binding requires a single route.
endpoint(selected);
if (selected.path === commerceRoutes.checkout.path) {
  requestProfileApi(selected.path, checkout, dependencies);
  endpoint(selected)(call, checkout);
  // @ts-expect-error The route owns its decoder.
  endpoint(selected, decodeCheckout);
  // @ts-expect-error Checkout requires a drop.
  endpoint(selected)(call, { requestId: '1' });
}

const bound = bindRequestSchema(commerceRoutes.checkout, z.object({ dropId: z.string() }));
bound.parse(checkout).respond(decodeCheckout());
// @ts-expect-error Worker schemas must produce the selected route's request.
bindRequestSchema(commerceRoutes.checkout, z.object({ wallet: z.string() }));
// @ts-expect-error The response must belong to this route.
bound.parse(checkout).respond({ wallet: 'example' });
// @ts-expect-error The request must belong to this route.
apiResponse(commerceRoutes.checkout, { wallet: 'example' }, decodeCheckout());
// @ts-expect-error A successful checkout needs a URL and mode.
apiResponse(commerceRoutes.checkout, checkout, { id: 'cs_test_1' });

type Recovery = ApiRequest<typeof commerceRoutes.recover.path>;
const target = { dropId: 'card_nft_2', deliveryId: 7 };
target satisfies Recovery;
({ cursor: null }) satisfies Recovery;
({ dropId: target.dropId, cursor: 'next', force: true }) satisfies Recovery;
// @ts-expect-error The first page requires an explicit null cursor.
({}) satisfies Recovery;
// @ts-expect-error Targeted recovery requires a drop.
({ deliveryId: 7 }) satisfies Recovery;
// @ts-expect-error Targeted recovery cannot include a cursor.
({ ...target, cursor: null }) satisfies Recovery;

type Issue = ApiResult<typeof commerceRoutes.issue.path>;
type Finalize = Extract<ApiResult<typeof commerceRoutes.adminFinalize.path>, { processed: boolean }>;
type Claim = Extract<ApiResult<typeof commerceRoutes.stripeClaim.path>, { processed: boolean }>;
declare const issued: Issue;
declare const finalized: Finalize;
declare const claimed: Claim;
// @ts-expect-error Issuance success must include the receipt data.
({ processed: true, deliveryId: 7 }) satisfies Issue;
// @ts-expect-error Finalization success must include the request and redemption details.
({ processed: true }) satisfies Finalize;
// @ts-expect-error Claim success must include the delivery and transaction details.
({ processed: true }) satisfies Claim;
// @ts-expect-error A failed issuance is not a completion.
({ ...issued, processed: false }) satisfies Issue;
// @ts-expect-error A failed finalization is not a completion.
({ ...finalized, processed: false }) satisfies Finalize;
// @ts-expect-error A failed claim is not a completion.
({ ...claimed, processed: false }) satisfies Claim;
