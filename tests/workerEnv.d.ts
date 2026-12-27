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
  ETHEREUM_111K_DEPLOYMENT_BLOCK: string;
  ETHEREUM_111K_METADATA_BASE_URI: string;
  ETHEREUM_111K_RPC_URL: string;
  ETHEREUM_111K_DELIVERY_CONFIG_ID: string;
  ETHEREUM_111K_REDEMPTION_SIGNING_ENABLED: string;
  ETHEREUM_PRE111K_ACCESS_CODES: string;
  ETHEREUM_PRE111K_MAINNET_CONTRACT_ADDRESS: string;
  ETHEREUM_PRE111K_MAINNET_DEPLOYMENT_BLOCK: string;
  ETHEREUM_PRE111K_MAINNET_ENABLED: string;
  ETHEREUM_PRE111K_MAINNET_PRICE_WEI: string;
  ETHEREUM_PRE111K_MAINNET_SIGNER_SECRET: string;
  ETHEREUM_PRE111K_SEPOLIA_CONTRACT_ADDRESS: string;
  ETHEREUM_PRE111K_SEPOLIA_DEPLOYMENT_BLOCK: string;
  ETHEREUM_PRE111K_SEPOLIA_ENABLED: string;
  ETHEREUM_PRE111K_SEPOLIA_PRICE_WEI: string;
  ETHEREUM_PRE111K_SEPOLIA_SIGNER_SECRET: string;
  ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: string;
  ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: string;
  ETHEREUM_TAROT_MAINNET_SIGNER_SECRET: string;
  ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: string;
  ETHEREUM_DMX_MAINNET_SALE_ADDRESS: string;
  ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS: string;
  ETHEREUM_DMX_MAINNET_SALE_VERSION: string;
  ETHEREUM_REVEAL_ADMISSION_RATE_LIMITER: RateLimit;
  ETHEREUM_REVEAL_READ_RATE_LIMITER: RateLimit;
  ETHEREUM_REVEAL: { getByName(name: string): TestRevealObject };
  STRIPE_SECRET_KEY: string;
  STRIPE_RESTRICTED_KEY: string;
  STRIPE_SECRET_KEY_LIVE: string;
  STRIPE_RESTRICTED_KEY_LIVE: string;
  STRIPE_RECEIPT_CLAIM_ADMISSION_ENABLED: 'true' | 'false';
  STRIPE_RECEIPT_CLAIM_WORKFLOW: Workflow<import('../cloud/workers/api/src/stripeReceiptClaimWorkflowState.ts').ReceiptClaimWorkflowPayload>;
}

type TestDeployment = import('../shared/ethereum/revealDeployment.ts').EthereumRevealDeployment;
type TestRevealResult<T> = Promise<import('../shared/ethereum/reveal.ts').EthereumRevealResult<T>>;
type TestRevealTokens = import('../shared/ethereum/reveal.ts').EthereumRevealTokensResponse;

interface TestRevealObject {
  catalogSnapshot(deployment: TestDeployment, ids: string[], open: boolean):
    Promise<import('../cloud/workers/api/src/ethereumCatalogRevision.ts').EthereumCatalogRead>;
  revealTransaction(deployment: TestDeployment, hash: string, admit: boolean, deadline: number):
    TestRevealResult<import('../shared/ethereum/reveal.ts').EthereumRevealTransactionResponse>;
  revealTokens(deployment: TestDeployment, ids: string[], admit: boolean, deadline: number): TestRevealResult<TestRevealTokens>;
  ownerHatchingReady(deployment: TestDeployment): Promise<import('../shared/ethereum/ownerHatching.ts').EthereumOwnerHatchingReadyResponse>;
  ownerHatch(deployment: TestDeployment, request: { tokenId: string; signature: string }): Promise<TestRevealTokens>;
}
