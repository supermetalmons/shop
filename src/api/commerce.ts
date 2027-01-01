import { commerceRoutes, type AdminIrlRedeemFinalizeRequest } from '../../shared/api/commerce.ts';
import { isDeliveryId, parseRevealDudesSubmissionUnknownDetails } from '../../shared/commerceResponses.ts';
import {
  DMX_CHECKOUT_GUEST_HEADER, DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_QUOTE_HEADER, isDmxStripeDropId,
} from '../../shared/ethereum/dmxStripe';
import type {
  AdminIrlRedeemFinalizeResult,
  AdminIrlRedeemPreparedTxResponse,
  DeliverySelection,
  IssueReceiptsResult,
  PrepareDeliveryResponse,
  PrepareIrlClaimResponse,
  PrepareReceiptTransferRequest,
  PrepareReceiptTransferResponse,
  RecoverDeliveryOrdersArgs,
  RecoverDeliveryOrdersResult,
  RevealDudesResponse,
  RevealDudesSubmissionUnknownDetails,
  StripeCheckoutSessionRequest,
  StripeCheckoutSessionResponse,
  StripeReceiptClaimResult,
} from '../types';
import { normalizeDropId } from '../../shared/deploymentCore.ts';
import { requireStripeReceiptClaimCode } from '../../shared/stripeReceiptClaims.ts';
import {
  STRIPE_RECEIPT_CLAIM_OVERALL_TIMEOUT_MS,
  STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS,
  STRIPE_RECEIPT_CLAIM_REQUEST_HEADER,
  type StripeReceiptClaimOperationId,
} from '../../shared/stripeReceiptClaimWorkflow.ts';
import {
  ADMIN_IRL_REDEEM_FINALIZE_OVERALL_TIMEOUT_MS,
  ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
  ADMIN_IRL_REDEEM_FINALIZE_RECOVERY,
  createAdminIrlRedeemFinalizeOperationId,
  STRIPE_CHECKOUT_OPERATION_HEADER,
  type AdminIrlRedeemFinalizeOperationId,
  type AdminIrlRedeemFinalizeStatusRequest,
  type AdminIrlRedeemPrepareRequest,
  type StripeReceiptClaimRequest,
} from '../../shared/contracts.ts';
import { canonicalWalletAddress } from '../../shared/walletLifecycle.ts';
import { endpoint } from './endpoint';
import {
  callProfileApi as defaultCallProfileApi,
  ProfileApiError,
  type AuthenticatedApiCall,
  type AuthenticatedApiCallOptions,
} from './transport';

export function revealDudesSubmissionUnknownDetails(
  error: unknown,
  dropId: string,
): RevealDudesSubmissionUnknownDetails | null {
  if (!(error instanceof ProfileApiError)) return null;
  return parseRevealDudesSubmissionUnknownDetails(error.details, dropId);
}

function stripeCheckoutRequestQuantity(quantity: StripeCheckoutSessionRequest['quantity']): number | undefined {
  if (quantity === undefined) return undefined;
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new Error('Stripe checkout quantity must be a positive integer');
  }
  return quantity;
}

type CheckoutIntent = StripeCheckoutSessionRequest & { expectedUnitAmountCents?: number };

function stripeCheckoutSessionPayload(args: StripeCheckoutSessionRequest): StripeCheckoutSessionRequest {
  const payload: StripeCheckoutSessionRequest = {
    dropId: args.dropId,
  };
  if (typeof args.variantKey === 'string' && args.variantKey.trim()) {
    payload.variantKey = args.variantKey.trim();
  }
  const quantity = stripeCheckoutRequestQuantity(args.quantity);
  if (quantity !== undefined) {
    payload.quantity = quantity;
  }
  if (typeof args.returnUrl === 'string' && args.returnUrl.trim()) {
    payload.returnUrl = args.returnUrl.trim();
  } else if (args.dropId === DMX_MAINNET_STRIPE_DROP_ID && typeof window !== 'undefined') {
    payload.returnUrl = window.location.origin;
  }
  return payload;
}

export type StripeCheckoutOperationState = {
  authSubject: string | null;
  key: string;
  operationId: string;
  request: CheckoutIntent;
};

export function stripeCheckoutOperationState(
  current: StripeCheckoutOperationState | null,
  args: CheckoutIntent,
  authSubject: string | null,
  createOperationId: () => string = () => crypto.randomUUID(),
): StripeCheckoutOperationState {
  const payload = stripeCheckoutSessionPayload(args);
  const normalizedAuthSubject = authSubject?.trim() || null;
  const key = JSON.stringify([
    payload.dropId,
    payload.variantKey ?? null,
    payload.quantity ?? null,
    payload.returnUrl?.split('#', 1)[0] ?? null,
    ...(args.expectedUnitAmountCents === undefined ? [] : [args.expectedUnitAmountCents]),
  ]);
  if (current?.key === key) {
    if (current.authSubject === normalizedAuthSubject) return current;
    if (current.authSubject === null && normalizedAuthSubject !== null) {
      return { ...current, authSubject: normalizedAuthSubject };
    }
  }
  return { authSubject: normalizedAuthSubject, key, operationId: createOperationId(), request: { ...args } };
}

export function stripeCheckoutOperationAfterFailure(
  current: StripeCheckoutOperationState | null,
  error: unknown,
): StripeCheckoutOperationState | null {
  if (!current) return null;
  return error instanceof ProfileApiError && !error.retrySameOperation ? null : current;
}

export function stripeCheckoutOperationWithCredential(
  current: StripeCheckoutOperationState,
  authSubject: string,
): StripeCheckoutOperationState {
  const subject = authSubject.trim();
  if (!subject || (current.authSubject !== null && current.authSubject !== subject)) {
    throw new ProfileApiError({
      code: 'auth-subject-changed',
      message: 'Your checkout session changed. Choose Checkout again.',
    });
  }
  return { ...current, authSubject: subject };
}

class InvalidFinalizeResponse extends Error {}
const invalidFinalizeResponse = () => new InvalidFinalizeResponse('Invalid Admin IRL redeem finalization response');

const reveal = endpoint(commerceRoutes.reveal, 'Invalid reveal response');
const checkout = endpoint(commerceRoutes.checkout, 'Invalid Stripe checkout session response');
const deliveryPrepare = endpoint(commerceRoutes.deliveryPrepare, 'Invalid delivery preparation response');
const transferPrepare = endpoint(commerceRoutes.transferPrepare, 'Invalid receipt transfer transaction response');
const claimPrepare = endpoint(commerceRoutes.claimPrepare, 'Invalid IRL claim transaction response');
const adminPrepare = endpoint(commerceRoutes.adminPrepare, 'Invalid Admin IRL redeem preparation response');
const issue = endpoint(commerceRoutes.issue, 'Invalid receipt issuance response');
const recover = endpoint(commerceRoutes.recover, 'Invalid delivery recovery response');
const adminFinalize = endpoint(commerceRoutes.adminFinalize, invalidFinalizeResponse);
const adminFinalizeStatus = endpoint(commerceRoutes.adminFinalizeStatus, invalidFinalizeResponse);
const stripeClaim = endpoint(commerceRoutes.stripeClaim, 'Invalid Stripe receipt claim response');
const stripeClaimStatus = endpoint(commerceRoutes.stripeClaimStatus, 'Invalid Stripe receipt claim response');

type WorkflowPollingDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  overallTimeoutMs: number;
};

const defaultAdminIrlRedeemFinalizePollingDependencies: WorkflowPollingDependencies = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  overallTimeoutMs: ADMIN_IRL_REDEEM_FINALIZE_OVERALL_TIMEOUT_MS,
};

function isRawWorkflowTransportError(error: unknown): boolean {
  if (
    error instanceof ProfileApiError &&
    error.code === 'deadline-exceeded' &&
    error.status === undefined
  ) return error.retrySameOperation;
  if (error instanceof TypeError) return true;
  return error instanceof DOMException && (
    error.name === 'AbortError' ||
    error.name === 'NetworkError' ||
    error.name === 'TimeoutError'
  );
}

function adminIrlRedeemFinalizeRetryTarget(
  error: unknown,
): 'same-request' | 'start-request' | null {
  if (
    error instanceof ProfileApiError &&
    error.recovery === ADMIN_IRL_REDEEM_FINALIZE_RECOVERY
  ) return 'start-request';
  if (isRawWorkflowTransportError(error)) return 'same-request';
  if (error instanceof ProfileApiError) return error.retrySameOperation ? 'same-request' : null;
  return error instanceof Error && (error as Error & { code?: unknown }).code === 'unavailable'
    ? 'same-request'
    : null;
}

function adminIrlRedeemFinalizeDeadlineError(): ProfileApiError {
  return new ProfileApiError({
    code: 'deadline-exceeded',
    message: 'Profile API request timed out.',
    retrySameOperation: true,
  });
}

function adminIrlRedeemFinalizeRemainingMs(
  deadlineAt: number,
  dependencies: WorkflowPollingDependencies,
): number {
  const remainingMs = Math.ceil(deadlineAt - dependencies.now());
  if (remainingMs <= 0) throw adminIrlRedeemFinalizeDeadlineError();
  return remainingMs;
}

async function waitForAdminIrlRedeemFinalizePoll(
  deadlineAt: number,
  dependencies: WorkflowPollingDependencies,
  retryAfterMs = ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
): Promise<void> {
  const remainingMs = adminIrlRedeemFinalizeRemainingMs(deadlineAt, dependencies);
  const delayMs = Number.isFinite(retryAfterMs)
    ? Math.max(
        ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS,
        Math.min(60_000, Math.floor(retryAfterMs)),
      )
    : ADMIN_IRL_REDEEM_FINALIZE_POLL_INTERVAL_MS;
  if (remainingMs <= delayMs) {
    await dependencies.sleep(remainingMs);
    throw adminIrlRedeemFinalizeDeadlineError();
  }
  await dependencies.sleep(delayMs);
}

export function createCommerceApiClient(
  callProfileApi: AuthenticatedApiCall = defaultCallProfileApi,
  adminIrlRedeemFinalizePollingOverrides: Partial<WorkflowPollingDependencies> = {},
  stripeReceiptClaimPollingOverrides: Partial<WorkflowPollingDependencies> = {},
) {
  const adminIrlRedeemFinalizePolling = {
    ...defaultAdminIrlRedeemFinalizePollingDependencies,
    ...adminIrlRedeemFinalizePollingOverrides,
  };
  const stripeReceiptClaimPolling = {
    ...defaultAdminIrlRedeemFinalizePollingDependencies,
    overallTimeoutMs: STRIPE_RECEIPT_CLAIM_OVERALL_TIMEOUT_MS,
    ...stripeReceiptClaimPollingOverrides,
  };
  async function revealDudes(
    owner: string,
    boxAssetId: string,
    dropId: string,
  ): Promise<RevealDudesResponse> {
    return reveal(callProfileApi, { owner, boxAssetId, dropId: normalizeDropId(dropId) });
  }
  async function createStripeCheckoutSession(
    args: CheckoutIntent,
    operationId: string,
    onCredential?: (authSubject: string) => void,
  ): Promise<StripeCheckoutSessionResponse & { authSubject: string }> {
    const credential: { authSubject?: string } = {};
    const session = await checkout(
      callProfileApi,
      stripeCheckoutSessionPayload(args),
      credential,
      {
        headers: { [STRIPE_CHECKOUT_OPERATION_HEADER]: operationId,
          ...(args.expectedUnitAmountCents !== undefined && { [DMX_STRIPE_QUOTE_HEADER]: String(args.expectedUnitAmountCents) }) },
        ...(isDmxStripeDropId(args.dropId) && { dmxGuestIdentity: true, credentialSubjectHeader: DMX_CHECKOUT_GUEST_HEADER }),
        ...(onCredential ? { onCredential } : {}),
        replaySafe: true,
      },
    );
    if (!credential.authSubject) throw new Error('Invalid Stripe checkout session response');
    return { ...session, authSubject: credential.authSubject };
  }
  async function requestDeliveryTx(
    owner: string,
    selection: DeliverySelection,
    dropId: string,
    options?: Pick<AuthenticatedApiCallOptions, 'signal' | 'onDispatch'>,
  ): Promise<PrepareDeliveryResponse> {
    return deliveryPrepare(callProfileApi, {
      owner,
      dropId,
      itemIds: selection.itemIds,
      addressId: selection.addressId,
    }, undefined, options);
  }

  async function prepareReceiptTransferTx(args: PrepareReceiptTransferRequest): Promise<PrepareReceiptTransferResponse> {
    return transferPrepare(callProfileApi, { ...args });
  }

  async function prepareAdminIrlRedeemTx(
    args: AdminIrlRedeemPrepareRequest,
    options?: Pick<AuthenticatedApiCallOptions, 'onDispatch'>,
  ): Promise<AdminIrlRedeemPreparedTxResponse> {
    return adminPrepare(callProfileApi, { ...args, dropId: normalizeDropId(args.dropId) }, undefined, options);
  }

  async function finalizeAdminIrlRedeem(args: AdminIrlRedeemFinalizeRequest): Promise<AdminIrlRedeemFinalizeResult> {
    const startRequest = { ...args };
    const deadlineAt = adminIrlRedeemFinalizePolling.now() + adminIrlRedeemFinalizePolling.overallTimeoutMs;
    let operationId: AdminIrlRedeemFinalizeOperationId | undefined;
    let statusRequest: AdminIrlRedeemFinalizeStatusRequest | undefined;
    let authSubject: string | undefined;
    const onCredential = (nextAuthSubject: string) => {
      if (authSubject === undefined) {
        authSubject = nextAuthSubject;
      } else if (authSubject !== nextAuthSubject) {
        throw new ProfileApiError({
          code: 'auth-subject-changed',
          message: 'Authentication changed. Please retry.',
        });
      }
    };

    for (;;) {
      let response: Awaited<ReturnType<typeof adminFinalize>>;
      let responseStatus: number | undefined;
      try {
        const options: AuthenticatedApiCallOptions = {
          onCredential,
          onResponseStatus: (status) => { responseStatus = status; },
          replaySafe: true,
          timeoutMs: Math.min(
            commerceRoutes.adminFinalize.timeoutMs,
            adminIrlRedeemFinalizeRemainingMs(deadlineAt, adminIrlRedeemFinalizePolling),
          ),
        };
        response = statusRequest
          ? await adminFinalizeStatus(callProfileApi, statusRequest, undefined, options)
          : await adminFinalize(callProfileApi, startRequest, undefined, options);
      } catch (error) {
        if (error instanceof InvalidFinalizeResponse && (responseStatus === 200 || responseStatus === 202)) {
          await waitForAdminIrlRedeemFinalizePoll(deadlineAt, adminIrlRedeemFinalizePolling);
          continue;
        }
        const retryTarget = adminIrlRedeemFinalizeRetryTarget(error);
        if (!retryTarget) throw error;
        if (retryTarget === 'start-request') statusRequest = undefined;
        await waitForAdminIrlRedeemFinalizePoll(
          deadlineAt,
          adminIrlRedeemFinalizePolling,
          error instanceof ProfileApiError ? error.retryAfterMs : undefined,
        );
        continue;
      }

      if ('processed' in response) {
        if (
          responseStatus !== 200 ||
          response.dropId !== startRequest.dropId ||
          response.requestId !== startRequest.requestId
        ) {
          throw new Error('Invalid Admin IRL redeem finalization response');
        }
        return response;
      }

      if (responseStatus !== 202) {
        throw new Error('Invalid Admin IRL redeem finalization response');
      }
      if (operationId === undefined) {
        const staffWallet = canonicalWalletAddress(authSubject);
        const expectedOperationId = staffWallet
          ? await createAdminIrlRedeemFinalizeOperationId([
              startRequest.dropId,
              startRequest.requestId,
              startRequest.transferSignature,
              staffWallet,
            ])
          : undefined;
        if (response.operationId !== expectedOperationId) {
          throw new Error('Invalid Admin IRL redeem finalization response');
        }
      } else if (operationId !== response.operationId) {
        throw new Error('Invalid Admin IRL redeem finalization response');
      }
      operationId = response.operationId;
      statusRequest = { operationId };
      await waitForAdminIrlRedeemFinalizePoll(deadlineAt, adminIrlRedeemFinalizePolling);
    }
  }

  async function issueReceipts(
    owner: string,
    deliveryId: number,
    signature: string,
    dropId: string,
    signal?: AbortSignal,
  ): Promise<IssueReceiptsResult> {
    return issue(callProfileApi, { owner, deliveryId, signature, dropId }, undefined, { signal });
  }

  async function recoverMyDeliveryOrders(
    args: RecoverDeliveryOrdersArgs = {},
    options?: Pick<AuthenticatedApiCallOptions, 'onDispatch'>,
  ): Promise<RecoverDeliveryOrdersResult> {
    const dropId = args.dropId?.trim().toLowerCase();
    const force = args.force === true ? { force: true } : {};
    if (args.deliveryId !== undefined) {
      if (!dropId || args.cursor !== undefined || !isDeliveryId(args.deliveryId)) {
        throw new Error('Invalid targeted delivery recovery request');
      }
      return recover(callProfileApi, { dropId, deliveryId: args.deliveryId, ...force }, undefined, options);
    }
    return recover(callProfileApi, { ...(dropId ? { dropId } : {}), ...force, cursor: args.cursor ?? null }, undefined, options);
  }

  async function requestClaimTx(
    owner: string,
    code: string,
  ): Promise<PrepareIrlClaimResponse> {
    return claimPrepare(callProfileApi, { owner, code });
  }

  async function claimStripeReceipt(args: StripeReceiptClaimRequest): Promise<StripeReceiptClaimResult> {
    const recipient = canonicalWalletAddress(args.recipient.trim());
    if (!recipient) throw new Error('Invalid receiver address');
    const startRequest = Object.freeze({ code: requireStripeReceiptClaimCode(args.code), recipient });
    const startHeaders = Object.freeze({ [STRIPE_RECEIPT_CLAIM_REQUEST_HEADER]: crypto.randomUUID() });
    const deadlineAt = stripeReceiptClaimPolling.now() + stripeReceiptClaimPolling.overallTimeoutMs;
    let operationId: StripeReceiptClaimOperationId | undefined;
    let credentialRetryDelayMs: number = STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS;
    const remainingMs = () => {
      const remaining = Math.ceil(deadlineAt - stripeReceiptClaimPolling.now());
      if (remaining <= 0) {
        throw new ProfileApiError({
          code: 'deadline-exceeded',
          message: 'Claim is still processing. Retry with the same code and receiver.',
          retrySameOperation: true,
        });
      }
      return remaining;
    };
    const waitForPoll = async (retryAfterMs = STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS) => {
      const delayMs = Number.isFinite(retryAfterMs)
        ? Math.max(STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS, Math.floor(retryAfterMs))
        : STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS;
      await stripeReceiptClaimPolling.sleep(Math.min(delayMs, remainingMs()));
      remainingMs();
    };

    for (;;) {
      let response: Awaited<ReturnType<typeof stripeClaim>>;
      let responseStatus: number | undefined;
      const timeoutMs = Math.min(commerceRoutes.stripeClaim.timeoutMs, remainingMs());
      try {
        const options: AuthenticatedApiCallOptions = {
          onResponseStatus: (status) => { responseStatus = status; },
          replaySafe: true,
          timeoutMs,
        };
        response = operationId
          ? await stripeClaimStatus(callProfileApi, { ...startRequest, operationId }, undefined, options)
          : await stripeClaim(callProfileApi, startRequest, undefined, { ...options, headers: startHeaders });
      } catch (error) {
        const credentialError = error instanceof Error && !(error instanceof ProfileApiError)
          ? error as Error & { code?: string; retryAfterMs?: number } : undefined;
        const retryableCredential = credentialError?.code === 'unavailable' || credentialError?.code === 'resource-exhausted';
        const retryable = isRawWorkflowTransportError(error) || (error instanceof ProfileApiError
          ? error.retrySameOperation || (error.code === 'auth-subject-changed' && error.status === undefined)
          : retryableCredential);
        if (!retryable) throw error;
        const retryAfterMs = retryableCredential
          ? Math.max(credentialRetryDelayMs, credentialError?.retryAfterMs ?? 0)
          : error instanceof ProfileApiError ? error.retryAfterMs : undefined;
        if (retryableCredential) credentialRetryDelayMs = Math.min(60_000, credentialRetryDelayMs * 2);
        await waitForPoll(retryAfterMs);
        continue;
      }
      credentialRetryDelayMs = STRIPE_RECEIPT_CLAIM_POLL_INTERVAL_MS;
      if ('processed' in response) {
        if (responseStatus !== 200) throw new Error('Invalid Stripe receipt claim response');
        return response;
      }
      if (responseStatus !== 202 || (operationId !== undefined && response.operationId !== operationId)) {
        throw new Error('Invalid Stripe receipt claim response');
      }
      operationId = response.operationId;
      await waitForPoll(response.retryAfterMs);
    }
  }


  return {
    claimStripeReceipt,
    createStripeCheckoutSession,
    finalizeAdminIrlRedeem,
    issueReceipts,
    prepareAdminIrlRedeemTx,
    prepareReceiptTransferTx,
    recoverMyDeliveryOrders,
    requestClaimTx,
    requestDeliveryTx,
    revealDudes,
  };
}

const commerceApiClient = createCommerceApiClient();

export const {
  claimStripeReceipt,
  createStripeCheckoutSession,
  finalizeAdminIrlRedeem,
  issueReceipts,
  prepareAdminIrlRedeemTx,
  prepareReceiptTransferTx,
  recoverMyDeliveryOrders,
  requestClaimTx,
  requestDeliveryTx,
  revealDudes,
} = commerceApiClient;
