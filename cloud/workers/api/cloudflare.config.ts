import { bindings, defineConfig, defineWorker, exports, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };
import { accountId, adminFinalizationWorkflowName, apiWorkerName, databases } from './resources.ts';
import variables from './vars.json' with { type: 'json' };

const { RESEND_DROP_SEGMENT_IDS, ...textVariables } = variables;
const textBindings = Object.fromEntries(
  Object.entries(textVariables).map(([name, value]) => [name, bindings.text(value)]),
) as Record<keyof typeof textVariables, ReturnType<typeof bindings.text<string>>>;

const api = defineWorker({
  name: apiWorkerName,
  compatibilityDate: '2026-08-08',
  entrypoint,
  exports: {
    PasskeySafeSponsorObject: exports.durableObject({ storage: 'sqlite' }),
    TarotClaimRelayerObject: exports.durableObject({ storage: 'sqlite' }),
    DmxStripeAllocatorObject: exports.durableObject({ storage: 'sqlite' }),
    EthereumRevealObject: exports.durableObject({ storage: 'sqlite' }),
    EthereumRevealVerifierObject: exports.durableObject({ storage: 'sqlite' }),
    EthereumRevealPublisherObject: exports.durableObject({ storage: 'sqlite' }),
    EthereumProviderBudgetObject: exports.durableObject({ storage: 'sqlite' }),
    EthereumPublicReadCacheObject: exports.durableObject({ storage: 'sqlite' }),
    AdminIrlRedeemFinalizeWorkflowV1: exports.workflow({ name: adminFinalizationWorkflowName }),
    StripeReceiptClaimWorkflowV1: exports.workflow({ name: 'mons-shop-stripe-receipt-claim-v1' }),
  },
});

export default defineConfig(({ isPreview }) => {
  if (isPreview) throw new Error('Cloudflare Previews require isolated shop resources.');
  return {
    accountId,
    worker: {
      ...api,
      compatibilityFlags: ['nodejs_compat', 'enable_request_signal', 'durable_object_io_tasks_prevent_eviction'],
      workersDev: false,
      previewUrls: true,
      placement: { mode: 'smart' },
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: false, persist: true },
        traces: { enabled: false },
      },
      domains: ['api.mons.shop'],
      triggers: [
        triggers.scheduled({ schedule: '*/5 * * * *' }),
        triggers.queue({
          name: 'mons-shop-notification-emails',
          deadLetterQueue: 'mons-shop-notification-emails-dlq',
          maxBatchSize: 5, maxBatchTimeout: 5, maxConcurrency: 1, maxRetries: 5,
        }),
        triggers.queue({
          name: 'mons-shop-reveal-reconciliation',
          deadLetterQueue: 'mons-shop-reveal-reconciliation-dlq',
          maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 1, maxRetries: 10,
        }),
        triggers.queue({
          name: 'mons-shop-stripe-fulfillment',
          deadLetterQueue: 'mons-shop-stripe-fulfillment-dlq',
          maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 1, maxRetries: 10,
          retryDelay: 60,
        }),
      ],
      env: {
        ...textBindings,
        RESEND_DROP_SEGMENT_IDS: bindings.json<Record<string, string>>(RESEND_DROP_SEGMENT_IDS),
        ALCHEMY_MI_NOTE_API_KEY: bindings.secret(),
        QUICKNODE_ETHEREUM_MAINNET_RPC_URL: bindings.secret(),
        ETHEREUM_111K_SIGNER_SECRET: bindings.secret(),
        ETHEREUM_PRE111K_MAINNET_SIGNER_SECRET: bindings.secret(),
        ETHEREUM_PRE111K_SEPOLIA_SIGNER_SECRET: bindings.secret(),
        ETHEREUM_TAROT_MAINNET_SIGNER_SECRET: bindings.secret(),
        ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: bindings.secret(),
        ETHEREUM_TAROT_MAINNET_RELAYER_SECRET: bindings.secret(),
        ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET: bindings.secret(),
        ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET: bindings.secret(),
        PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET: bindings.secret(),
        ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET: bindings.secret(),
        ETHEREUM_PRE111K_ACCESS_CODES: bindings.secret(),
        OPENSEA_API_KEY: bindings.secret(),
        HELIUS_API_KEY: bindings.secret(),
        COSIGNER_SECRET: bindings.secret(),
        RESEND_API_KEY: bindings.secret(),
        RESEND_CONTACTS_API_KEY: bindings.secret(),
        NOTIFICATION_ENQUEUE_SECRET: bindings.secret(),
        ADDRESS_DECRYPTION_SECRET: bindings.secret(),
        SHIPSTATION_API_KEY: bindings.secret(),
        SHIPSTATION_SHIP_FROM: bindings.secret(),
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_RESTRICTED_KEY: bindings.secret(),
        STRIPE_SECRET_KEY_LIVE: bindings.secret(),
        STRIPE_RESTRICTED_KEY_LIVE: bindings.secret(),
        STRIPE_WEBHOOK_SECRET_DEVNET: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        DATA_DB: bindings.d1({ id: databases.data.id, name: databases.data.name }),
        OPS_DB: bindings.d1({ id: databases.ops.id, name: databases.ops.name }),
        COMMERCE_DB: bindings.d1({ id: databases.commerce.id, name: databases.commerce.name }),
        ETHEREUM_REVEAL_METADATA: bindings.r2({ name: 'cdn-mons-shop' }),
        NOTIFICATION_EMAIL_QUEUE: bindings.queue({ name: 'mons-shop-notification-emails' }),
        REVEAL_BACKGROUND_QUEUE: bindings.queue({ name: 'mons-shop-reveal-reconciliation' }),
        STRIPE_FULFILLMENT_QUEUE: bindings.queue({ name: 'mons-shop-stripe-fulfillment' }),
        PASSKEY_SAFE_SPONSOR: bindings.durableObject({ worker: api, exportName: 'PasskeySafeSponsorObject' as const }),
        TAROT_CLAIM_RELAYER: bindings.durableObject({ worker: api, exportName: 'TarotClaimRelayerObject' as const }),
        DMX_STRIPE_ALLOCATOR: bindings.durableObject({ worker: api, exportName: 'DmxStripeAllocatorObject' as const }),
        ETHEREUM_REVEAL: bindings.durableObject({ worker: api, exportName: 'EthereumRevealObject' as const }),
        ETHEREUM_REVEAL_VERIFIER: bindings.durableObject({ worker: api, exportName: 'EthereumRevealVerifierObject' as const }),
        ETHEREUM_REVEAL_PUBLISHER: bindings.durableObject({ worker: api, exportName: 'EthereumRevealPublisherObject' as const }),
        ETHEREUM_PROVIDER_BUDGET: bindings.durableObject({ worker: api, exportName: 'EthereumProviderBudgetObject' as const }),
        ETHEREUM_PUBLIC_READ_CACHE: bindings.durableObject({ worker: api, exportName: 'EthereumPublicReadCacheObject' as const }),
        ADMIN_IRL_REDEEM_FINALIZE_WORKFLOW: bindings.workflow({
          worker: api, exportName: 'AdminIrlRedeemFinalizeWorkflowV1' as const, name: adminFinalizationWorkflowName,
        }),
        STRIPE_RECEIPT_CLAIM_WORKFLOW: bindings.workflow({
          worker: api, exportName: 'StripeReceiptClaimWorkflowV1' as const, name: 'mons-shop-stripe-receipt-claim-v1',
        }),
        TAROT_ACCESS_IP_RATE_LIMITER: bindings.rateLimit({ namespace: '1950264152', simple: { limit: 30, period: 60 } }),
        TAROT_PREPARE_RATE_LIMITER: bindings.rateLimit({ namespace: '1950264153', simple: { limit: 5, period: 60 } }),
        TAROT_CONFIRM_IP_RATE_LIMITER: bindings.rateLimit({ namespace: '1950264154', simple: { limit: 60, period: 60 } }),
        ETHEREUM_REVEAL_READ_RATE_LIMITER: bindings.rateLimit({ namespace: '1950264150', simple: { limit: 120000, period: 60 } }),
        ETHEREUM_REVEAL_ADMISSION_RATE_LIMITER: bindings.rateLimit({ namespace: '1950264151', simple: { limit: 10000, period: 60 } }),
        PREORDER_PREPARE_RATE_LIMITER: bindings.rateLimit({ namespace: '2185819631', simple: { limit: 10, period: 60 } }),
        PREORDER_PREPARE_IP_RATE_LIMITER: bindings.rateLimit({ namespace: '2185819632', simple: { limit: 30, period: 60 } }),
        STAFF_AUTH_CHALLENGE_RATE_LIMITER: bindings.rateLimit({ namespace: '1142143110', simple: { limit: 10, period: 60 } }),
        STAFF_AUTH_SESSION_RATE_LIMITER: bindings.rateLimit({ namespace: '1361289553', simple: { limit: 30, period: 60 } }),
        ANONYMOUS_AUTH_SESSION_RATE_LIMITER: bindings.rateLimit({ namespace: '1874210346', simple: { limit: 20, period: 60 } }),
        PUBLIC_RPC_READ_RATE_LIMITER: bindings.rateLimit({ namespace: '798946091', simple: { limit: 5000, period: 60 } }),
        PUBLIC_RPC_WRITE_RATE_LIMITER: bindings.rateLimit({ namespace: '2126420685', simple: { limit: 500, period: 60 } }),
        PUBLIC_SHOP_RATE_LIMITER: bindings.rateLimit({ namespace: '1950264148', simple: { limit: 600, period: 60 } }),
        PUBLIC_NOTIFICATION_RATE_LIMITER: bindings.rateLimit({ namespace: '1844980764', simple: { limit: 60, period: 60 } }),
      },
    },
  };
});
