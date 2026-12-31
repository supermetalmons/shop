import { createStripeCheckoutFulfillmentJobV1, isExactStripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.js';
import { isDmxStripeDropId } from '../../../../shared/ethereum/dmxStripe.js';
import { apiQueues } from '../queues.js';
import type { BackgroundJobMessage, BackgroundJobOutcome } from './backgroundJobOutcome.js';
import { createTimedAbortScope } from './boundedRequest.js';
import { loadCommerceAuthorityControl } from './commerceRepository.js';
import { processNotificationEmailMessage } from './notificationEmailConsumer.js';
import { processRevealBackgroundJobMessage } from './revealDudesBackground.js';
import { processStripeCheckoutFulfillmentJob } from './stripeCheckoutFulfillment.js';
import { StripeCheckoutFulfillmentPendingError } from './stripeCheckout/errors.js';

const STRIPE_FULFILLMENT_TIMEOUT_MS = 180_000;
const STRIPE_FULFILLMENT_CLEANUP_GRACE_MS = 60_000;
const STRIPE_FULFILLMENT_TERMINAL_ATTEMPT = apiQueues.stripeFulfillment.maxRetries + 1;
const STRIPE_FULFILLMENT_RETRY_DELAY_SECONDS = apiQueues.stripeFulfillment.retryDelay;

export type BackgroundJobProcessors = {
  notification: typeof processNotificationEmailMessage;
  reveal: typeof processRevealBackgroundJobMessage;
  fulfillment: typeof processStripeFulfillmentMessage;
  log: (entry: Record<string, unknown>) => void;
  error: (entry: Record<string, unknown>) => void;
};

type BackgroundJobProcessor = (message: BackgroundJobMessage, env: Env) => Promise<BackgroundJobOutcome>;

type BackgroundJobRoute = Readonly<{
  processor: BackgroundJobProcessor;
  requiresCommerce: boolean;
}>;

export async function processStripeFulfillmentMessage(
  message: BackgroundJobMessage,
  env: Env,
  overrides: {
    process?: typeof processStripeCheckoutFulfillmentJob;
    log?: (entry: Record<string, unknown>) => void;
    timeoutMs?: number;
  } = {},
): Promise<BackgroundJobOutcome> {
  const process = overrides.process || processStripeCheckoutFulfillmentJob;
  const log = overrides.log || ((entry: Record<string, unknown>) => console.log(entry));
  if (!isExactStripeCheckoutFulfillmentJobV1(message.body)) {
    throw new Error('Invalid Stripe checkout fulfillment queue message');
  }
  const job = message.body;
  const timeoutMs = overrides.timeoutMs ?? STRIPE_FULFILLMENT_TIMEOUT_MS;
  const scope = createTimedAbortScope(undefined, {
    timeoutMs,
    timeoutMessage: 'Stripe checkout fulfillment timed out',
  });
  const persistenceScope = createTimedAbortScope(undefined, {
    timeoutMs: timeoutMs + STRIPE_FULFILLMENT_CLEANUP_GRACE_MS,
    timeoutMessage: 'Stripe checkout fulfillment persistence timed out',
  });
  try {
    log({
      event: 'stripe_fulfillment_job_started',
      queueMessageId: message.id,
      queueAttempts: message.attempts,
      dropId: job.dropId,
      sessionId: job.sessionId,
      stripeEventId: job.stripeEventId,
      stripeEventType: job.stripeEventType,
      queueAgeMs: Math.max(0, Date.now() - job.enqueuedAtMs),
    });
    const result = await process(job, env, scope.signal, {
      persistenceSignal: persistenceScope.signal,
      treatRetryableFailureAsTerminal: message.attempts >= STRIPE_FULFILLMENT_TERMINAL_ATTEMPT,
    });
    log({
      event: 'stripe_fulfillment_job_completed',
      queueMessageId: message.id,
      queueAttempts: message.attempts,
      dropId: job.dropId,
      sessionId: job.sessionId,
      fulfillmentStatus: result.fulfillment.status,
      ...(result.fulfillment.status === 'ignored' ? { fulfillmentReason: result.fulfillment.reason } : {}),
      notificationOutcome: result.notifications.outcome,
      notificationPublication: result.notifications.publication,
      notificationQueuedJobs: result.notifications.queuedJobs,
    });
    return { outcome: 'complete' };
  } catch (error) {
    if (!isDmxStripeDropId(job.dropId) || !(error instanceof StripeCheckoutFulfillmentPendingError)) throw error;
    if (error.fulfillmentScheduled) {
      log({ event: 'stripe_fulfillment_job_waiting_for_allocation', dropId: job.dropId, sessionId: job.sessionId });
      return { outcome: 'complete' };
    }
    await env.STRIPE_FULFILLMENT_QUEUE.send(createStripeCheckoutFulfillmentJobV1({ ...job, enqueuedAtMs: Date.now() }),
      { delaySeconds: STRIPE_FULFILLMENT_RETRY_DELAY_SECONDS });
    log({ event: 'stripe_fulfillment_job_deferred', dropId: job.dropId, sessionId: job.sessionId,
      delaySeconds: STRIPE_FULFILLMENT_RETRY_DELAY_SECONDS });
    return { outcome: 'complete' };
  } finally {
    scope.dispose();
    persistenceScope.dispose();
  }
}

const defaultBackgroundJobProcessors: BackgroundJobProcessors = {
  notification: processNotificationEmailMessage,
  reveal: processRevealBackgroundJobMessage,
  fulfillment: processStripeFulfillmentMessage,
  log: (entry) => console.log(entry),
  error: (entry) => console.error(entry),
};

function backgroundJobRoute(
  queue: string,
  processors: BackgroundJobProcessors,
): BackgroundJobRoute | null {
  if (queue === apiQueues.notificationEmail.name) {
    return { processor: processors.notification, requiresCommerce: false };
  }
  if (queue === apiQueues.revealBackground.name) {
    return { processor: processors.reveal, requiresCommerce: true };
  }
  if (queue === apiQueues.stripeFulfillment.name) {
    return { processor: processors.fulfillment, requiresCommerce: true };
  }
  return null;
}

export async function processBackgroundJobBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  overrides: Partial<BackgroundJobProcessors> = {},
): Promise<void> {
  const processors = { ...defaultBackgroundJobProcessors, ...overrides };
  const route = backgroundJobRoute(batch.queue, processors);
  if (!route) {
    processors.error({
      event: 'background_job_unknown_queue',
      queue: batch.queue,
      messageCount: batch.messages.length,
    });
    for (const message of batch.messages) message.retry();
    return;
  }
  if (
    route.requiresCommerce &&
    env.COMMERCE_DB &&
    (await loadCommerceAuthorityControl(env.COMMERCE_DB)).state === 'paused'
  ) {
    processors.log({
      event: 'background_job_commerce_maintenance',
      queue: batch.queue,
      messageCount: batch.messages.length,
    });
    for (const message of batch.messages) message.retry();
    return;
  }
  for (const message of batch.messages) {
    try {
      const outcome = await route.processor(message, env);
      if (outcome.outcome === 'complete') message.ack();
      else if (outcome.delaySeconds === undefined) message.retry();
      else message.retry({ delaySeconds: outcome.delaySeconds });
    } catch (error) {
      processors.error({
        event: 'background_job_unhandled_error',
        queue: batch.queue,
        queueMessageId: message.id,
        attempts: message.attempts,
        error: error instanceof Error ? { name: error.name, message: error.message } : { name: 'UnknownError' },
      });
      if (batch.queue === apiQueues.stripeFulfillment.name) {
        const finalAttempt = message.attempts >= STRIPE_FULFILLMENT_TERMINAL_ATTEMPT;
        processors.log({
          event: finalAttempt ? 'stripe_fulfillment_job_dlq_bound' : 'stripe_fulfillment_job_retry',
          queueMessageId: message.id,
          queueAttempts: message.attempts,
          ...(finalAttempt ? {} : { delaySeconds: STRIPE_FULFILLMENT_RETRY_DELAY_SECONDS }),
        });
        message.retry({ delaySeconds: STRIPE_FULFILLMENT_RETRY_DELAY_SECONDS });
      } else {
        message.retry();
      }
    }
  }
}
