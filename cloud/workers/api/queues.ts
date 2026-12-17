function queueNames(name: string) {
  return { name, deadLetterQueue: `${name}-dlq` };
}

export const apiQueues = {
  notificationEmail: {
    ...queueNames('mons-shop-notification-emails'),
    maxBatchSize: 5, maxBatchTimeout: 5, maxConcurrency: 1, maxRetries: 5,
  },
  revealBackground: {
    ...queueNames('mons-shop-reveal-reconciliation'),
    maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 1, maxRetries: 10,
  },
  stripeFulfillment: {
    ...queueNames('mons-shop-stripe-fulfillment'),
    maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 1, maxRetries: 10, retryDelay: 60,
  },
} as const;

function retrySchedule(...seconds: [number, ...number[]]) {
  return (attempts: number) => seconds[Math.min(Math.max(1, Math.floor(attempts)) - 1, seconds.length - 1)];
}

export const notificationEmailRetryDelaySeconds = retrySchedule(30, 2 * 60, 10 * 60, 30 * 60, 2 * 60 * 60);
export const revealBackgroundJobRetryDelaySeconds = retrySchedule(5, 15, 30, 60, 120, 300);
