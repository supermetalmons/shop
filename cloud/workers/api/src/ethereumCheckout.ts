import { z } from 'zod';
import { ethereumCommerceRoutes as routes } from '../../../../shared/api/ethereumCommerce.js';
import { validatedResult } from './httpResponse.js';
import {
  ETHEREUM_CHECKOUT_ID, ETHEREUM_MAX_CHECKOUT_CALLBACK_LENGTH, checkoutReturnUrl, normalizeCheckoutCallback,
  normalizeCheckoutState, normalizeCheckoutTokenIds, type EthereumCheckoutStatusResponse,
  type EthereumCheckoutSubmissionResponse,
} from '../../../../shared/ethereum/checkout.js';
import { decodeEventLogs, decodeReturn, encodeAbi, encodeCall, ETHEREUM_EVENT_TOPICS } from '../../../../shared/ethereum/abi.js';
import { ETHEREUM_111K_DROP_ID, ethereumHexQuantity, isEthereumDeliveryKind, type EthereumInventoryItem } from '../../../../shared/ethereum/protocol.js';
import { EthereumApiError, readEthereumBody } from './ethereumError.js';
import { ethereumRequestOrigin, limitEthereumRequest, verifyEthereumSession } from './ethereumAuth.js';
import { isAllowedProfileOrigin } from './profileReadSupport.js';
import { requireEthereum111kWrites } from './ethereumControl.js';
import {
  confirmEthereumDelivery, loadEthereumDelivery, prepareEthereumDeliveryQuote, requireMatchingDelivery,
  retireEthereumDelivery,
} from './ethereumCommerce.js';
import { findEthereumCheckoutQuote, matchesPublishedEthereumDelivery, type EthereumDeliveryRow } from './ethereumCommerceStore.js';
import {
  expireEthereumCheckoutAttempt, findEthereumCheckout, findEthereumCheckoutAttempt, findEthereumCheckoutRequest,
  findLatestEthereumCheckoutAttempt, hasExpiredEthereumCheckout, insertEthereumCheckout, insertEthereumCheckoutAttempt,
  matchesEthereumCheckoutFailure, readCheckoutStatusRows, recordEthereumCheckoutFailure, rejectEthereumCheckoutAttempt,
  replaceEthereumCheckoutAttempt, reportEthereumCheckoutAttempt, restoreSubmittedEthereumCheckoutAttempt,
  saveEthereumCheckoutProof, type EthereumCheckoutAttemptRow, type EthereumCheckoutRow,
} from './ethereumCheckoutStore.js';
import {
  ethereumBlockSnapshot, ethereumCall, ethereumRpc, ethereumTransactionHash, requireEthereumContract,
  rpcInteger, verifyEthereumBlockSnapshot, type EthereumTimedBlockSnapshot, type EthereumContext,
} from './ethereumRuntime.js';
import { ethereumInventoryItems, ethereumReceipt, ethereumTokenInfos, parseEthereumLog } from './ethereumRead.js';
import { isAllowedEthereumCheckoutStatusOrigin } from './ethereumCheckoutOrigin.js';
import { verifyCheckoutTransaction } from './ethereumCheckoutTransaction.js';
import { blockingEthereumCheckout, inspectEthereumCheckoutFailures, requireResolvedEthereumCheckoutFailures } from './ethereumCheckoutAttempts.js';

const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PREVIEW_BYTES = 1024 * 1024;
const idSchema = z.string().regex(ETHEREUM_CHECKOUT_ID);
const hashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
type CheckoutReceiptReader = (hash: string) => ReturnType<typeof ethereumReceipt>;

async function loadCheckout(context: EthereumContext, checkoutId: string): Promise<EthereumCheckoutRow> {
  const checkout = await findEthereumCheckout(context.env.COMMERCE_DB, checkoutId, context.config.chainId, context.config.contractAddress);
  if (!checkout) throw new EthereumApiError('not-found', 'Checkout not found.');
  return checkout;
}

async function latestCheckoutAttempt(context: EthereumContext, checkoutId: string,
  latest?: EthereumCheckoutAttemptRow | null): Promise<EthereumCheckoutAttemptRow | null> {
  if (latest === undefined) latest = await findLatestEthereumCheckoutAttempt(context.env.COMMERCE_DB, checkoutId);
  if (!latest || ['expired', 'started', 'submitted'].includes(latest.status)) return latest;
  return (await inspectEthereumCheckoutFailures(context, { checkoutId })).unresolved ?? latest;
}

function checkoutItems(checkout: EthereumCheckoutRow): EthereumInventoryItem[] {
  return JSON.parse(checkout.items_json) as EthereumInventoryItem[];
}

function checkoutError(error: unknown): never {
  throw error instanceof EthereumApiError ? error : new EthereumApiError('invalid-argument', error instanceof Error ? error.message : 'Invalid checkout.');
}

async function checkoutStatus(context: EthereumContext, checkout: EthereumCheckoutRow, includeReturn: boolean,
  readOwnership = true, readReceipt: CheckoutReceiptReader = hash => ethereumReceipt(context, hash, true)): Promise<EthereumCheckoutStatusResponse> {
  const { quote, latest } = await readCheckoutStatusRows(context.env.COMMERCE_DB, checkout.checkout_id);
  const attempt = await latestCheckoutAttempt(context, checkout.checkout_id, latest);
  const transactionHash = quote?.transaction_hash ?? attempt?.transaction_hash ?? null;
  let confirmations = 0;
  let failureCanonical = false;
  const verified = quote && transactionHash ? await readReceipt(transactionHash) : null;
  if (quote && verified) {
    const matching = verified.receipt?.status === '0x1' ? decodeEventLogs(verified.receipt.logs, quote.contract_address)
      .filter(event => event.name === 'DeliveryRedeemed' && event.orderId === quote.order_id) : [];
    if (matching.length === 1 && matching[0].name === 'DeliveryRedeemed') {
      requireMatchingDelivery(matching[0], quote);
      confirmations = verified.confirmations;
    }
    failureCanonical = Boolean(attempt && (attempt.status === 'failed' || attempt.status === 'reverted') &&
      verified.receipt?.transactionHash === attempt.transaction_hash && verified.receipt.blockHash === attempt.block_hash &&
      verified.confirmations >= context.config.confirmationBlocks &&
      await matchesEthereumCheckoutFailure(context.env.COMMERCE_DB, attempt, quote));
  }
  const success = Boolean(quote && quote.status === 'confirmed' && quote.published_at_ms !== null &&
    verified?.receipt?.transactionHash === quote.transaction_hash && verified.receipt.blockHash === quote.block_hash &&
    rpcInteger(verified.receipt.blockNumber) === quote.block_number && confirmations >= context.config.confirmationBlocks &&
    await matchesPublishedEthereumDelivery(context.env.COMMERCE_DB, quote));
  const pending = quote?.status === 'pending' || quote?.status === 'confirmed' || attempt?.status === 'submitted' ||
    attempt && (attempt.status === 'failed' || attempt.status === 'reverted') && !failureCanonical;
  const submitting = attempt?.status === 'started';
  const failed = attempt?.status === 'expired' || failureCanonical || !quote && checkout.expires_at_ms <= context.nowMs;
  const status = success ? 'success' : pending ? 'pending' : submitting ? 'submitting' : failed ? 'failed' : quote ? 'prepared' : 'ready';
  const tokenIds = JSON.parse(checkout.token_ids_json) as string[];
  let items = checkoutItems(checkout);
  if (readOwnership && (status === 'ready' || status === 'prepared')) {
    const current = new Map((await ethereumTokenInfos(context, tokenIds)).map(item => [item.tokenId, item]));
    items = items.flatMap(item => {
      const live = current.get(item.tokenId);
      return live && live.kind === item.kind && live.displayId === item.displayId ? [{ ...item, owner: live.owner }] : [];
    });
  }
  const available = new Set(items.map(item => item.tokenId));
  return {
    checkoutId: checkout.checkout_id, dropId: checkout.drop_id, chainId: checkout.chain_id,
    contractAddress: checkout.contract_address, config: context.config, tokenIds, items,
    unavailableTokenIds: tokenIds.filter(id => !available.has(id)), wallet: quote?.wallet ?? null,
    status, orderId: quote?.order_id ?? null, transactionHash, confirmations,
    requiredConfirmations: context.config.confirmationBlocks, quoteExpiresAtMs: quote ? quote.deadline * 1000 : null,
    attempt: attempt ? { attemptId: attempt.attempt_id,
      status: attempt.status === 'reverted' || attempt.status === 'superseded' || attempt.status === 'expired' ? 'failed' : attempt.status,
      transactionHash: attempt.transaction_hash } : null,
    ...(includeReturn ? { returnUrl: checkoutReturnUrl({ callbackUrl: checkout.callback_url, state: checkout.callback_state,
      checkoutId: checkout.checkout_id, chainId: checkout.chain_id, transactionHash,
      result: success ? 'success' : pending || submitting ? 'pending' : failed ? 'failed' : 'canceled' }) } : {}),
  };
}

async function createCheckout(request: Request, context: EthereumContext): Promise<EthereumCheckoutStatusResponse> {
  await requireEthereum111kWrites(context.env.COMMERCE_DB, context.config, context.signal);
  const body = await readEthereumBody(request, context.signal, z.object({ requestId: idSchema,
    dropId: z.literal(ETHEREUM_111K_DROP_ID), tokenIds: z.array(z.string()).min(1).max(50),
    callbackUrl: z.string().max(ETHEREUM_MAX_CHECKOUT_CALLBACK_LENGTH).optional(), state: z.string().max(512).optional() }).strict());
  const origin = ethereumRequestOrigin(request);
  let tokenIds: string[], callbackUrl: string, state: string | undefined;
  try {
    tokenIds = normalizeCheckoutTokenIds(body.tokenIds);
    callbackUrl = normalizeCheckoutCallback(body.callbackUrl, origin);
    state = normalizeCheckoutState(body.state);
  } catch (error) { return checkoutError(error); }
  const matches = (row: EthereumCheckoutRow) => row.origin === origin && row.drop_id === body.dropId &&
    row.chain_id === context.config.chainId && row.contract_address === context.config.contractAddress &&
    row.token_ids_json === JSON.stringify(tokenIds) && row.callback_url === callbackUrl && row.callback_state === (state ?? null);
  const load = () => findEthereumCheckoutRequest(context.env.COMMERCE_DB, body.requestId);
  let checkout = await load();
  if (checkout) {
    if (!matches(checkout)) throw new EthereumApiError('failed-precondition', 'This checkout request was already used for different details.');
    return validatedResult(routes.create, { ...body, origin }, await checkoutStatus(context, checkout, true));
  }
  if (callbackUrl.length > ETHEREUM_MAX_CHECKOUT_CALLBACK_LENGTH) {
    throw new EthereumApiError('invalid-argument', 'Invalid checkout return URL.');
  }
  const snapshot = await ethereumBlockSnapshot(context);
  const infos = (await ethereumTokenInfos(context, tokenIds, snapshot.blockHash)).filter(item => isEthereumDeliveryKind(item.kind));
  const items = await ethereumInventoryItems(context, infos);
  await verifyEthereumBlockSnapshot(context, snapshot);
  const itemsJson = JSON.stringify(items.map(({ attributes: _attributes, ...preview }) => preview));
  if (new TextEncoder().encode(itemsJson).length > MAX_PREVIEW_BYTES) throw new EthereumApiError('invalid-argument', 'This selection is too large to preview. Choose fewer items.');
  await insertEthereumCheckout(context.env.COMMERCE_DB, {
    checkout_id: crypto.randomUUID(), request_id: body.requestId, origin, drop_id: body.dropId,
    chain_id: context.config.chainId, contract_address: requireEthereumContract(context), token_ids_json: JSON.stringify(tokenIds),
    items_json: itemsJson, callback_url: callbackUrl, callback_state: state ?? null, created_block: snapshot.blockNumber,
    created_at_ms: context.nowMs, expires_at_ms: context.nowMs + DRAFT_TTL_MS,
  });
  checkout = await load();
  if (!checkout || !matches(checkout)) throw new EthereumApiError('failed-precondition', 'This checkout request was already used for different details.');
  return validatedResult(routes.create, { ...body, origin }, await checkoutStatus(context, checkout, true, false));
}

async function prepareCheckout(request: Request, context: EthereumContext) {
  await requireEthereum111kWrites(context.env.COMMERCE_DB, context.config, context.signal);
  const authentication = await verifyEthereumSession(request, context);
  await limitEthereumRequest(request, context, `checkout-prepare:${authentication.wallet}`, context.env.STAFF_AUTH_SESSION_RATE_LIMITER);
  const body = await readEthereumBody(request, context.signal, z.object({ checkoutId: idSchema,
    addressId: z.string().regex(/^[A-Za-z0-9]{20}$/).optional() }).strict());
  const checkout = await loadCheckout(context, body.checkoutId);
  const [existing, attempt] = await Promise.all([findEthereumCheckoutQuote(context.env.COMMERCE_DB, checkout.checkout_id), latestCheckoutAttempt(context, checkout.checkout_id)]);
  if (!existing && checkout.expires_at_ms <= context.nowMs) throw new EthereumApiError('failed-precondition', 'This checkout expired. Start a new checkout.');
  if (existing && existing.wallet !== authentication.wallet) throw new EthereumApiError('permission-denied', 'Connect the wallet that started this checkout.');
  if (attempt?.status === 'expired') throw new EthereumApiError('failed-precondition', 'This checkout expired without a redemption. Start a new checkout.');
  if (attempt && ['started', 'submitted'].includes(attempt.status)) throw new EthereumApiError('failed-precondition', 'Your earlier transaction is still being checked.');
  const addressId = body.addressId ?? existing?.address_id;
  if (!addressId) throw new EthereumApiError('invalid-argument', 'Enter a shipping address first.');
  const result = await prepareEthereumDeliveryQuote(context, authentication.wallet,
    { tokenIds: JSON.parse(checkout.token_ids_json), addressId, requestId: checkout.checkout_id },
    { checkoutId: checkout.checkout_id, items: checkoutItems(checkout) });
  return validatedResult(routes.prepare, {
    ...body, wallet: authentication.wallet, chainId: context.config.chainId, contractAddress: requireEthereumContract(context),
  }, result);
}

async function assertCheckoutOwner(request: Request, context: EthereumContext, checkoutId: string) {
  const authentication = await verifyEthereumSession(request, context);
  await limitEthereumRequest(request, context, `checkout-submission:${authentication.wallet}`, context.env.STAFF_AUTH_SESSION_RATE_LIMITER);
  const checkout = await loadCheckout(context, checkoutId);
  const quote = await findEthereumCheckoutQuote(context.env.COMMERCE_DB, checkoutId);
  if (!quote) throw new EthereumApiError('failed-precondition', 'Prepare this checkout before submitting a transaction.');
  if (quote.wallet !== authentication.wallet) throw new EthereumApiError('permission-denied', 'This checkout belongs to a different wallet.');
  return { checkout, quote };
}

async function submissionCheckout(request: Request, context: EthereumContext): Promise<EthereumCheckoutSubmissionResponse> {
  await requireEthereum111kWrites(context.env.COMMERCE_DB, context.config, context.signal);
  const body = await readEthereumBody(request, context.signal, z.discriminatedUnion('action', [
    z.object({ checkoutId: idSchema, attemptId: idSchema, action: z.literal('start'), quoteDeadline: z.number().int().positive() }).strict(),
    z.object({ checkoutId: idSchema, attemptId: idSchema, action: z.literal('reject') }).strict(),
    z.object({ checkoutId: idSchema, attemptId: idSchema, action: z.literal('report'), transactionHash: hashSchema }).strict(),
    z.object({ checkoutId: idSchema, attemptId: idSchema, action: z.literal('recover'), transactionHash: hashSchema }).strict(),
  ]));
  const { checkout, quote } = await assertCheckoutOwner(request, context, body.checkoutId);
  const existing = await findEthereumCheckoutAttempt(context.env.COMMERCE_DB, body.attemptId);
  if (existing && (existing.checkout_id !== checkout.checkout_id || existing.wallet !== quote.wallet || existing.order_id !== quote.order_id)) {
    throw new EthereumApiError('failed-precondition', 'This transaction attempt belongs to another checkout.');
  }
  let canSend = false;
  if (body.action === 'start') {
    if (body.quoteDeadline !== quote.deadline || existing && body.quoteDeadline !== existing.quote_deadline) {
      throw new EthereumApiError('failed-precondition', 'The checkout quote changed. Refresh it before sending this transaction.');
    }
    if (!existing) {
      if (quote.status !== 'prepared' || quote.deadline <= Math.floor(context.nowMs / 1000)) {
        throw new EthereumApiError('failed-precondition', 'Refresh the checkout before sending this transaction.');
      }
      const failures = await inspectEthereumCheckoutFailures(context, { wallet: quote.wallet, tokenIdsJson: quote.token_ids_json });
      requireResolvedEthereumCheckoutFailures(failures);
      const [used] = decodeReturn(['bool'], await ethereumCall(context, encodeCall('usedDeliveryOrders(uint256)', ['uint256'], [quote.order_id])));
      if (used) throw new EthereumApiError('failed-precondition', 'This redemption is already onchain. Wait for confirmation.');
      const selected = checkoutItems(checkout);
      const current = await ethereumTokenInfos(context, JSON.parse(quote.token_ids_json));
      if (current.length !== selected.length || current.some((item, index) => item.owner !== quote.wallet ||
        item.tokenId !== selected[index].tokenId || item.kind !== selected[index].kind || item.displayId !== selected[index].displayId)) {
        throw new EthereumApiError('failed-precondition', 'Your selected items changed ownership or are no longer available. Refresh this checkout.');
      }
      const nonce = await ethereumRpc(context, 'eth_getTransactionCount', [quote.wallet, 'pending']);
      if (typeof nonce !== 'string' || !/^0x[0-9a-fA-F]+$/.test(nonce)) throw new EthereumApiError('unavailable', 'The transaction nonce is unavailable. Try again.');
      canSend = await insertEthereumCheckoutAttempt(context.env.COMMERCE_DB, quote, {
        attemptId: body.attemptId, checkoutId: checkout.checkout_id, quoteDeadline: body.quoteDeadline,
        expectedNonce: `0x${BigInt(nonce).toString(16)}`, nowMs: context.nowMs,
      }, failures);
      if (!canSend) {
        const concurrent = await findEthereumCheckoutAttempt(context.env.COMMERCE_DB, body.attemptId);
        if (concurrent?.checkout_id !== checkout.checkout_id || concurrent.quote_deadline !== body.quoteDeadline) {
          const blockingCheckoutId = await blockingEthereumCheckout(context, { wallet: quote.wallet, tokenIdsJson: quote.token_ids_json });
          throw new EthereumApiError('failed-precondition', blockingCheckoutId
            ? 'Some selected items already have a pending redemption. Return to that checkout to track or recover it.'
            : 'The checkout changed before sending. Refresh it and try again.',
          blockingCheckoutId ? { blockingCheckoutId } : undefined);
        }
      }
    }
  } else if (body.action === 'reject') {
    if (!existing) throw new EthereumApiError('not-found', 'Transaction attempt not found.');
    if (existing.transaction_hash) throw new EthereumApiError('failed-precondition', 'A submitted transaction cannot be canceled here.');
    await rejectEthereumCheckoutAttempt(context.env.COMMERCE_DB, existing.attempt_id, context.nowMs);
  } else if (body.action === 'report') {
    if (!existing) throw new EthereumApiError('not-found', 'Transaction attempt not found.');
    const hash = ethereumTransactionHash(body.transactionHash);
    if (existing.transaction_hash && existing.transaction_hash !== hash) throw new EthereumApiError('failed-precondition', 'This attempt already has a transaction. Recover a replacement instead.');
    if (existing.status === 'rejected' || existing.status === 'superseded' || existing.status === 'expired') throw new EthereumApiError('failed-precondition', 'This transaction attempt is no longer active. Recover its hash instead.');
    await reportEthereumCheckoutAttempt(context.env.COMMERCE_DB, existing.attempt_id, hash, context.nowMs);
    const reported = await findEthereumCheckoutAttempt(context.env.COMMERCE_DB, body.attemptId);
    if (reported?.transaction_hash !== hash) throw new EthereumApiError('failed-precondition', 'The attempt changed before its hash was saved. Recover this transaction hash.');
  } else {
    await recoverCheckoutAttempt(context, checkout, quote, body.attemptId, ethereumTransactionHash(body.transactionHash), existing);
  }
  return validatedResult(routes.submission, {
    ...body, origin: ethereumRequestOrigin(request), checkoutOrigin: checkout.origin,
    wallet: quote.wallet, chainId: context.config.chainId, contractAddress: requireEthereumContract(context),
  }, { checkout: await checkoutStatus(context, checkout, true, false), canSend });
}

async function recoverCheckoutAttempt(context: EthereumContext, checkout: EthereumCheckoutRow, quote: EthereumDeliveryRow,
  attemptId: string, hash: string, existing: EthereumCheckoutAttemptRow | null): Promise<void> {
  if (existing) {
    if (existing.transaction_hash !== hash) throw new EthereumApiError('failed-precondition', 'This attempt already belongs to another transaction.');
    return;
  }
  const previous = await latestCheckoutAttempt(context, checkout.checkout_id);
  if (!previous) throw new EthereumApiError('failed-precondition', 'There is no transaction attempt to recover.');
  if (previous.status === 'expired') throw new EthereumApiError('failed-precondition', 'This checkout expired without a redemption. Start a new checkout.');
  const proof = await verifyCheckoutTransaction(context, quote, previous, hash, true);
  const updatedAtMs = Math.max(context.nowMs, previous.updated_at_ms + 1);
  try {
    await replaceEthereumCheckoutAttempt(context.env.COMMERCE_DB, previous, {
      attemptId, transactionHash: hash, nonce: proof.nonce, from: proof.from, nowMs: context.nowMs, updatedAtMs,
    });
  } catch (error) {
    const concurrent = await findEthereumCheckoutAttempt(context.env.COMMERCE_DB, attemptId);
    if (!concurrent || concurrent.checkout_id !== checkout.checkout_id || concurrent.transaction_hash !== hash) throw error;
  }
  const recovered = await findEthereumCheckoutAttempt(context.env.COMMERCE_DB, attemptId);
  if (!recovered || recovered.checkout_id !== checkout.checkout_id || recovered.transaction_hash !== hash) {
    throw new EthereumApiError('failed-precondition', 'The transaction changed while recovering it. Refresh this checkout.');
  }
}

async function expireUnusedCheckoutAttempt(context: EthereumContext, quote: EthereumDeliveryRow, attempt: EthereumCheckoutAttemptRow): Promise<void> {
  if (!['started', 'submitted'].includes(attempt.status) || quote.status !== 'prepared' || quote.transaction_hash !== null) return;
  let snapshot: EthereumTimedBlockSnapshot;
  try {
    snapshot = await ethereumBlockSnapshot(context, 'finalized', { timestamp: true });
    if (snapshot.timestamp <= Math.max(quote.deadline, attempt.quote_deadline) || snapshot.blockNumber < context.config.deploymentBlock) return;
    const raw = await ethereumRpc(context, 'eth_call', [{ to: quote.contract_address,
      data: encodeCall('usedDeliveryOrders(uint256)', ['uint256'], [quote.order_id]) },
    { blockHash: snapshot.blockHash, requireCanonical: true }]);
    if (typeof raw !== 'string' || decodeReturn(['bool'], raw)[0] !== false) return;
    await verifyEthereumBlockSnapshot(context, snapshot);
  } catch {
    context.signal.throwIfAborted();
    return;
  }
  await expireEthereumCheckoutAttempt(context.env.COMMERCE_DB, quote, attempt, snapshot, context.nowMs);
}

export async function reconcileEthereumCheckoutAttempt(context: EthereumContext, attempt: EthereumCheckoutAttemptRow,
  readReceipt: CheckoutReceiptReader = hash => ethereumReceipt(context, hash, true)): Promise<boolean> {
  if (await hasExpiredEthereumCheckout(context.env.COMMERCE_DB, attempt.checkout_id)) return false;
  const quote = await loadEthereumDelivery(context, attempt.order_id);
  if (!attempt.transaction_hash) {
    await expireUnusedCheckoutAttempt(context, quote, attempt);
    return false;
  }
  const verified = await readReceipt(attempt.transaction_hash);
  if (verified.receipt?.status === '0x1') {
    const events = decodeEventLogs(verified.receipt.logs, quote.contract_address).filter(event =>
      event.name === 'DeliveryRedeemed' && event.orderId === quote.order_id);
    if (events.length === 1 && events[0].name === 'DeliveryRedeemed') {
      requireMatchingDelivery(events[0], quote);
      await confirmEthereumDelivery(context, quote.order_id, attempt.transaction_hash, { ...verified, row: quote });
      return true;
    }
  }
  if (!verified.receipt) {
    if (attempt.status === 'reverted' || attempt.status === 'failed') {
      await restoreSubmittedEthereumCheckoutAttempt(context.env.COMMERCE_DB, attempt, context.nowMs);
    }
    if (attempt.status === 'submitted') {
      try {
        await saveEthereumCheckoutProof(context.env.COMMERCE_DB, attempt,
          await verifyCheckoutTransaction(context, quote, attempt, attempt.transaction_hash, false));
      }
      catch (error) { if (!(error instanceof EthereumApiError && error.code === 'failed-precondition')) throw error; }
      await expireUnusedCheckoutAttempt(context, quote, attempt);
    }
    return false;
  }
  if (verified.confirmations < context.config.confirmationBlocks) return false;
  try { await verifyCheckoutTransaction(context, quote, attempt, attempt.transaction_hash, false); }
  catch (error) {
    if (!(error instanceof EthereumApiError && error.code === 'failed-precondition')) throw error;
    await expireUnusedCheckoutAttempt(context, quote, attempt);
    return false;
  }
  const blockNumber = rpcInteger(verified.receipt.blockNumber);
  await recordEthereumCheckoutFailure(context.env.COMMERCE_DB, attempt, {
    status: verified.receipt.status === '0x0' ? 'reverted' : 'failed', blockNumber, blockHash: verified.receipt.blockHash,
    verifiedAtBlock: blockNumber + verified.confirmations - 1, nowMs: context.nowMs,
  });
  return false;
}

async function discoverCheckoutDelivery(context: EthereumContext, checkout: EthereumCheckoutRow, quote: EthereumDeliveryRow,
  readReceipt: CheckoutReceiptReader): Promise<void> {
  const [used] = decodeReturn(['bool'], await ethereumCall(context, encodeCall('usedDeliveryOrders(uint256)', ['uint256'], [quote.order_id])));
  if (!used) return;
  const head = rpcInteger(await ethereumRpc(context, 'eth_blockNumber', []));
  const start = Math.max(checkout.created_block, head - 1999);
  const raw = await ethereumRpc(context, 'eth_getLogs', [{ address: quote.contract_address,
    fromBlock: ethereumHexQuantity(start), toBlock: ethereumHexQuantity(head),
    topics: [ETHEREUM_EVENT_TOPICS.DeliveryRedeemed, encodeAbi(['uint256'], [quote.order_id])] }]);
  if (!Array.isArray(raw) || raw.length > 50) throw new EthereumApiError('unavailable', 'Checkout confirmation is temporarily unavailable.');
  const events = decodeEventLogs(raw.map(parseEthereumLog), quote.contract_address).filter(event =>
    event.name === 'DeliveryRedeemed' && event.orderId === quote.order_id);
  for (const event of events) {
    if (event.name !== 'DeliveryRedeemed') continue;
    requireMatchingDelivery(event, quote);
    if (!event.log.transactionHash) throw new EthereumApiError('unavailable', 'The redemption event is missing its transaction.');
    const verified = await readReceipt(event.log.transactionHash);
    if (verified.receipt?.status === '0x0') throw new EthereumApiError('failed-precondition',
      'The Ethereum transaction reverted.', { kind: 'transaction-reverted' });
    await confirmEthereumDelivery(context, quote.order_id, event.log.transactionHash,
      { ...verified, row: await loadEthereumDelivery(context, quote.order_id) });
  }
}

async function refreshCheckout(request: Request, context: EthereumContext): Promise<EthereumCheckoutStatusResponse> {
  const body = await readEthereumBody(request, context.signal, z.object({ checkoutId: idSchema }).strict());
  const checkout = await loadCheckout(context, body.checkoutId);
  const quote = await findEthereumCheckoutQuote(context.env.COMMERCE_DB, checkout.checkout_id);
  const receipts = new Map<string, ReturnType<typeof ethereumReceipt>>();
  const readReceipt: CheckoutReceiptReader = hash => {
    if (!receipts.has(hash)) receipts.set(hash, ethereumReceipt(context, hash, true));
    return receipts.get(hash)!;
  };
  if (quote) {
    await requireEthereum111kWrites(context.env.COMMERCE_DB, context.config, context.signal);
    let observedHash: string | null = null;
    if (quote.transaction_hash) {
      const verified = await readReceipt(quote.transaction_hash);
      const hasDelivery = verified.receipt?.status === '0x1' && decodeEventLogs(verified.receipt.logs, quote.contract_address)
        .some(event => event.name === 'DeliveryRedeemed' && event.orderId === quote.order_id);
      if (hasDelivery) {
        await confirmEthereumDelivery(context, quote.order_id, quote.transaction_hash, { ...verified, row: quote });
        observedHash = quote.transaction_hash;
      }
      else await retireEthereumDelivery(context, quote);
    }
    const attempt = await latestCheckoutAttempt(context, checkout.checkout_id);
    if (attempt && (!observedHash || attempt.transaction_hash && attempt.transaction_hash !== observedHash)) {
      if (await reconcileEthereumCheckoutAttempt(context, attempt, readReceipt)) observedHash = attempt.transaction_hash;
    }
    const current = await loadEthereumDelivery(context, quote.order_id);
    if (!observedHash && (current.status !== 'confirmed' || current.published_at_ms === null)) {
      await discoverCheckoutDelivery(context, checkout, current, readReceipt);
    }
  }
  return validatedResult(routes.refresh, { ...body, origin: ethereumRequestOrigin(request), checkoutOrigin: checkout.origin },
    await checkoutStatus(context, checkout, true, true, readReceipt));
}

export async function ethereumCheckout(request: Request, context: EthereumContext, path: string) {
  if (path === routes.status.path) {
    const params = new URL(request.url).searchParams;
    const checkoutId = params.get('checkoutId');
    if (!checkoutId || !ETHEREUM_CHECKOUT_ID.test(checkoutId) || params.size !== 1) throw new EthereumApiError('invalid-argument', 'Invalid checkout ID.');
    await limitEthereumRequest(request, context, 'checkout-status', context.env.PUBLIC_SHOP_RATE_LIMITER, isAllowedEthereumCheckoutStatusOrigin);
    const origin = ethereumRequestOrigin(request, isAllowedEthereumCheckoutStatusOrigin);
    const checkout = await loadCheckout(context, checkoutId);
    return validatedResult(routes.status, { checkoutId, origin, checkoutOrigin: checkout.origin },
      await checkoutStatus(context, checkout, isAllowedProfileOrigin(origin)));
  }
  if (path === routes.prepare.path) return prepareCheckout(request, context);
  if (path === routes.submission.path) return submissionCheckout(request, context);
  await limitEthereumRequest(request, context, path, path === routes.create.path
    ? context.env.STAFF_AUTH_CHALLENGE_RATE_LIMITER : context.env.PUBLIC_SHOP_RATE_LIMITER);
  if (path === routes.create.path) return createCheckout(request, context);
  return refreshCheckout(request, context);
}
