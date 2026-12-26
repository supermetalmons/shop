interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface WorkflowInstance {
  status(): Promise<{ status: string }>;
}

interface Workflow<Payload> {
  get(id: string): Promise<WorkflowInstance>;
  createBatch(batch: { id: string; params: Payload }[]): Promise<WorkflowInstance[]>;
}

interface Env {
  COMMERCE_DB: D1Database;
  OPS_DB: D1Database;
  DATA_DB: D1Database;
  HELIUS_API_KEY: string;
  COSIGNER_SECRET: string;
  ANONYMOUS_AUTH_SESSION_RATE_LIMITER: RateLimit;
  PREORDER_PREPARE_RATE_LIMITER: RateLimit;
  PREORDER_PREPARE_IP_RATE_LIMITER: RateLimit;
  PUBLIC_SHOP_RATE_LIMITER: RateLimit;
  PUBLIC_RPC_WRITE_RATE_LIMITER: RateLimit;
  PUBLIC_RPC_READ_RATE_LIMITER: RateLimit;
  STAFF_AUTH_CHALLENGE_RATE_LIMITER: RateLimit;
  STAFF_AUTH_SESSION_RATE_LIMITER: RateLimit;
  ALCHEMY_MI_NOTE_API_KEY: string;
  OPENSEA_API_KEY: string;
  NOTIFICATION_EMAIL_QUEUE: Queue;
  ADDRESS_DECRYPTION_SECRET: string;
  SHIPSTATION_API_KEY: string;
  SHIPSTATION_SHIP_FROM: string;
  ETHEREUM_111K_CHAIN_ID: string;
  ETHEREUM_111K_CONTRACT_ADDRESS: string;
  STRIPE_SECRET_KEY: string;
  STRIPE_RESTRICTED_KEY: string;
  STRIPE_SECRET_KEY_LIVE: string;
  STRIPE_RESTRICTED_KEY_LIVE: string;
  STRIPE_RECEIPT_CLAIM_ADMISSION_ENABLED: 'true' | 'false';
  STRIPE_RECEIPT_CLAIM_WORKFLOW: Workflow<import('../cloud/workers/api/src/stripeReceiptClaimWorkflowState.ts').ReceiptClaimWorkflowPayload>;
}
