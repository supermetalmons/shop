import { readApiHarnessConfig } from './shared/workerConfig.ts';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createTestHarness } from 'wrangler';
import nacl from 'tweetnacl';
import * as tools from './shared/nft111k.generated.ts';
import * as nft from '../shared/ethereum/nft111k.generated.ts';
import { ethereumSignerAddress } from '../shared/ethereum/crypto.ts';
import { ethereumMetadataBaseUri } from '../shared/ethereum/config.ts';
import { ETHEREUM_CRATES_PER_RELIC, ETHEREUM_MAX_DELIVERY_CONFIGS, ETHEREUM_MAX_RELICS,
  ETHEREUM_MAX_UNBOX_QUANTITY, ethereumRelicClaimCount, requireEthereumAddress } from '../shared/ethereum/protocol.ts';
import { decode111kStats, valid111kDiscountUsage, valid111kRelicSupply } from '../shared/ethereum/stats.ts';
import { parseInitialDeliveryReceiver, parseProceedsConfig } from '../onchain/ethereum/scripts/proceeds-config.mjs';
import { initializeLocalEthereumReveal, localEthereumRevealBindings } from './shared/ethereum111kLocalReveal.ts';

const root = resolve(import.meta.dirname, '..');
const deploymentFile = resolve(root, process.env.ETHEREUM_111K_LOCAL_DEPLOYMENT || 'onchain/ethereum/.local/deployment.json');
const deployment = JSON.parse(await readFile(deploymentFile, 'utf8')) as {
  protocolVersion?: number; chainId: number; rpcUrl: string; contractAddress: string; deploymentBlock: number; quoteSigner: string; metadataBaseURI: string;
  initialDeliveryReceiver: string; deliveryConfigId: number; maxDiscountedMints?: number;
};
if (deployment.protocolVersion !== 15) throw new Error('The local deployment does not support relic claim availability. Restart Anvil and run npm --prefix onchain/ethereum run deploy:local again.');
const rpcUrl = new URL(deployment.rpcUrl);
if (deployment.chainId !== 31337 || rpcUrl.protocol !== 'http:' ||
  !['127.0.0.1', 'localhost', '[::1]'].includes(rpcUrl.hostname) || rpcUrl.username || rpcUrl.password) {
  throw new Error('The local API accepts only an Anvil deployment on an HTTP loopback URL, chain ID 31337.');
}
try {
  ethereumMetadataBaseUri(deployment.metadataBaseURI, deployment.chainId);
} catch {
  throw new Error('Local metadata must use the collection CDN. Restart Anvil and run npm --prefix onchain/ethereum run deploy:local again.');
}
const contractAddress = requireEthereumAddress(deployment.contractAddress);
const proceeds = parseProceedsConfig(deployment, contractAddress) as {
  mintRecipients: string[]; mintSharesBps: number[];
};
const initialDeliveryReceiver = parseInitialDeliveryReceiver({ initialReceiver: deployment.initialDeliveryReceiver }, contractAddress, proceeds.mintRecipients);
if (deployment.deliveryConfigId !== 1) throw new Error('The initial delivery configuration must be 1.');
const deliveryConfigId = process.env.ETHEREUM_111K_DELIVERY_CONFIG_ID ?? String(deployment.deliveryConfigId);
if (!/^[1-9][0-9]*$/.test(deliveryConfigId) || Number(deliveryConfigId) > ETHEREUM_MAX_DELIVERY_CONFIGS) {
  throw new Error('The local delivery configuration ID is invalid.');
}
if (!Number.isSafeInteger(deployment.deploymentBlock) || deployment.deploymentBlock < 0) throw new Error('Invalid deployment block.');
const testKey = `0x${'0'.repeat(59)}a11ce`;
const signer = ethereumSignerAddress(testKey);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(rpcUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
  const body = await response.json() as { result?: unknown; error?: unknown };
  if (!response.ok || body.error || body.result === undefined) throw new Error(`Local RPC ${method} failed.`);
  return body.result;
}

const call = (data: string) => rpc('eth_call', [{ to: contractAddress, data }, 'latest']);
const [chainId, client, collectionCode, signerResult] = await Promise.all([
  rpc('eth_chainId'), rpc('web3_clientVersion'), rpc('eth_getCode', [contractAddress, 'latest']),
  call(nft.quoteSigner.encode()),
]);
if (chainId !== '0x7a69' || typeof client !== 'string' || !client.toLowerCase().includes('anvil')) {
  throw new Error('Start the local Anvil chain before starting this API.');
}
if (typeof collectionCode !== 'string' || collectionCode.length < 4) {
  throw new Error('The local deployment is missing. Run npm --prefix onchain/ethereum run deploy:local again.');
}
if (requireEthereumAddress(deployment.quoteSigner) !== signer || typeof signerResult !== 'string' ||
  nft.quoteSigner.decodeResult(signerResult)[0] !== signer) throw new Error('Local API requires the public A11CE test signer used by deploy:local.');

const [unboxLimit, tokenInfos, tokenURIs, collectionStats, metadataBaseURI, relicLimit, relicCrates, relicReceiptOffset, relicClaimedMask] = await Promise.all([
  call(tools.MAX_UNBOX_QUANTITY.encode()), call(nft.getTokenInfos.encode([])), call(tools.previewTokenURIs.encode([], [])),
  call(nft.stats.encode(`0x${'0'.repeat(40)}`)), call(nft.baseURI.encode()), call(nft.MAX_RELICS.encode()),
  call(tools.CRATES_PER_RELIC.encode()), call(tools.RELIC_RECEIPT_OFFSET.encode()), call(nft.getRelicClaimedMask.encode()),
]);
if (typeof metadataBaseURI !== 'string' || nft.baseURI.decodeResult(metadataBaseURI)[0] !== deployment.metadataBaseURI) {
  throw new Error('The local collection metadata base URI does not match its deployment manifest.');
}
const stats = decode111kStats(collectionStats);
if (stats && !valid111kDiscountUsage(stats)) {
  throw new Error('The local collection returned invalid discount usage.');
}
const expectedDiscountCap = stats?.discountCap ? Number(stats.discountCap.maxDiscountedMints) : undefined;
if (deployment.maxDiscountedMints !== expectedDiscountCap) {
  throw new Error('The local collection discount cap does not match its deployment manifest.');
}
const claimedMask = typeof relicClaimedMask === 'string' && relicClaimedMask.length === 66
  ? nft.getRelicClaimedMask.decodeResult(relicClaimedMask)[0] : -1n;
if (claimedMask < 0n || claimedMask >= 1n << BigInt(ETHEREUM_MAX_RELICS) ||
  !stats || BigInt(ethereumRelicClaimCount(Number(claimedMask))) !== stats.relicsMinted + stats.publicRelicsMinted ||
  typeof unboxLimit !== 'string' || tools.MAX_UNBOX_QUANTITY.decodeResult(unboxLimit)[0] !== BigInt(ETHEREUM_MAX_UNBOX_QUANTITY) ||
  typeof tokenInfos !== 'string' || nft.getTokenInfos.decodeResult(tokenInfos)[0].length !== 0 ||
  typeof tokenURIs !== 'string' || tools.previewTokenURIs.decodeResult(tokenURIs)[0].length !== 0 ||
  typeof relicLimit !== 'string' || nft.MAX_RELICS.decodeResult(relicLimit)[0] !== BigInt(ETHEREUM_MAX_RELICS) ||
  typeof relicCrates !== 'string' || tools.CRATES_PER_RELIC.decodeResult(relicCrates)[0] !== BigInt(ETHEREUM_CRATES_PER_RELIC) ||
  typeof relicReceiptOffset !== 'string' || tools.RELIC_RECEIPT_OFFSET.decodeResult(relicReceiptOffset)[0] !== 3_000_000n ||
  stats.discountUsed !== 0n || !valid111kRelicSupply(stats)) {
  throw new Error('The local collection does not implement the current relic claim availability interface. Run npm --prefix onchain/ethereum run deploy:local again.');
}

async function proceedsRead<Args extends unknown[], Result>(
  method: { encode(...args: Args): string; decodeResult(raw: string): Result }, ...args: Args): Promise<Result> {
  const result = await call(method.encode(...args));
  if (typeof result !== 'string') throw new Error('Invalid local proceeds contract response.');
  return method.decodeResult(result);
}
const [[recipientCount], recipients, shares, [deliveryConfigCount], initialConfig, selectedConfig, ...accounting] = await Promise.all([
  proceedsRead(tools.mintRecipientCount),
  Promise.all(proceeds.mintRecipients.map((_, index) => proceedsRead(tools.mintRecipients, index))),
  Promise.all(proceeds.mintRecipients.map(address => proceedsRead(tools.mintSharesBps, address))),
  proceedsRead(tools.deliveryConfigCount),
  proceedsRead(nft.deliveryConfigs, 1),
  proceedsRead(nft.deliveryConfigs, deliveryConfigId),
  proceedsRead(tools.totalMintReceived), proceedsRead(tools.totalMintReleased),
  ...proceeds.mintRecipients.flatMap(address => [proceedsRead(tools.mintReleased, address), proceedsRead(tools.releasableMint, address)]),
]);
if (recipientCount !== BigInt(proceeds.mintRecipients.length) ||
  !Array.isArray(recipients) || recipients.some(([recipient], index) => recipient !== proceeds.mintRecipients[index]) ||
  !Array.isArray(shares) || shares.some(([share], index) => share !== BigInt(proceeds.mintSharesBps[index])) ||
  typeof deliveryConfigCount !== 'bigint' || deliveryConfigCount < 1n || deliveryConfigCount > BigInt(ETHEREUM_MAX_DELIVERY_CONFIGS) ||
  !Array.isArray(initialConfig) || initialConfig[0] !== initialDeliveryReceiver || initialConfig[1] !== `0x${'0'.repeat(40)}` || initialConfig[2] !== 0n ||
  !Array.isArray(selectedConfig) || selectedConfig[0] === `0x${'0'.repeat(40)}` ||
  accounting.some(([value]) => typeof value !== 'bigint')) {
  throw new Error('The local collection does not match its proceeds configuration. Run npm --prefix onchain/ethereum run deploy:local again.');
}

const rawConfig = await readApiHarnessConfig(root);
const emptySecrets = Object.fromEntries((rawConfig.secrets?.required || []).map((name: string) => [name, '']));
const addressKeyPair = nacl.box.keyPair();
const addressPublicKey = Buffer.from(addressKeyPair.publicKey).toString('base64');
const config = {
  ...rawConfig,
  ...localEthereumRevealBindings(),
  main: resolve(root, 'cloud/workers/api/src/index.ts'),
  vars: { ...rawConfig.vars, ...emptySecrets,
    ETHEREUM_PRE111K_ACCESS_CODES: '["LOCALRELICS"]',
    ETHEREUM_111K_CHAIN_ID: '31337', ETHEREUM_111K_CONTRACT_ADDRESS: contractAddress,
    ETHEREUM_111K_DEPLOYMENT_BLOCK: String(deployment.deploymentBlock),
    ETHEREUM_111K_METADATA_BASE_URI: deployment.metadataBaseURI,
    ETHEREUM_111K_RPC_URL: rpcUrl.href, ETHEREUM_111K_SIGNER_SECRET: testKey,
    ETHEREUM_111K_DELIVERY_CONFIG_ID: deliveryConfigId,
    ETHEREUM_111K_REDEMPTION_SIGNING_ENABLED: 'true',
    ADDRESS_DECRYPTION_SECRET: Buffer.from(addressKeyPair.secretKey).toString('base64'),
  },
};
delete config.account_id;
delete config.routes;
delete config.secrets;
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false';
process.env.CLOUDFLARE_INCLUDE_PROCESS_ENV = 'false';
const runtimeRoot = await mkdtemp(join(tmpdir(), '111k-api-'));
const server = createTestHarness({ root: runtimeRoot, workers: [{ config }] });
let closed = false;
let reconcileTimer: ReturnType<typeof setInterval> | undefined;
async function close() {
  if (closed) return;
  closed = true;
  clearInterval(reconcileTimer);
  await server.close();
  await rm(runtimeRoot, { recursive: true, force: true });
}

try {
  const { url } = await server.listen();
  const worker = server.getWorker('mons-shop-api');
  for (const name of ['DATA_DB', 'OPS_DB', 'COMMERCE_DB'] as const) await worker.applyD1Migrations(name);
  const env = await worker.getEnv();
  const revealDeployment = await initializeLocalEthereumReveal({
    ETHEREUM_111K_CHAIN_ID: config.vars.ETHEREUM_111K_CHAIN_ID,
    ETHEREUM_111K_CONTRACT_ADDRESS: config.vars.ETHEREUM_111K_CONTRACT_ADDRESS,
    ETHEREUM_111K_RPC_URL: config.vars.ETHEREUM_111K_RPC_URL,
    OPS_DB: env.OPS_DB, ETHEREUM_REVEAL: env.ETHEREUM_REVEAL,
  }, { contractAddress, metadataBaseUri: deployment.metadataBaseURI, deploymentBlock: deployment.deploymentBlock });
  const existing = await env.COMMERCE_DB.prepare('SELECT COUNT(*) AS count FROM commerce_documents').first() as { count: number } | null;
  const authority = await env.COMMERCE_DB.prepare('SELECT authority_state FROM commerce_authority_control WHERE singleton = 1')
    .first() as { authority_state: string } | null;
  if (existing?.count !== 0 || authority?.authority_state !== 'paused') throw new Error('Local API initialization requires an empty, freshly migrated in-memory database.');
  const leaseToken = crypto.randomUUID();
  const statements = [
    env.COMMERCE_DB.prepare(`INSERT INTO commerce_authority_control_lease (singleton, lease_token, acquired_at_ms, expires_at_ms)
      VALUES (1, ?, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000)`).bind(leaseToken),
    env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control SET paused_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE singleton = 1 AND authority_state = 'paused' AND paused_at_ms IS NULL`),
  ];
  for (const table of ['commerce_notification_outbox_control', 'commerce_stripe_checkout_state_control',
    'commerce_pack_status_outbox_control', 'commerce_delivery_recovery_control']) {
    statements.push(env.COMMERCE_DB.prepare(`UPDATE ${table} SET preparation_state = 'preparing', source_documents_revision = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE ${table} SET preparation_state = 'ready', prepared_at_ms = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE ${table} SET storage_mode = 'table' WHERE singleton = 1`));
  }
  statements.push(env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
    paused_at_ms = NULL, updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE singleton = 1 AND authority_state = 'paused'`),
  env.COMMERCE_DB.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1 AND lease_token = ?').bind(leaseToken));
  await env.COMMERCE_DB.batch(statements);
  await env.COMMERCE_DB.prepare(`UPDATE ethereum_111k_control SET paused = 0, revision = revision + 1,
    paused_at_ms = NULL, chain_id = ?, contract_address = ?, updated_at_ms = ? WHERE singleton = 1`)
    .bind(deployment.chainId, contractAddress, Date.now()).run();
  const stats = await worker.fetch(`${url.origin}/ethereum/111k/stats`, { headers: { Origin: 'http://localhost:5173' } });
  if (!stats.ok) {
    throw new Error(`The local Worker could not read the deployed collection (HTTP ${stats.status}): ${await stats.text()}`);
  }
  const metadata = await worker.fetch(`${url.origin}/ethereum/111k/metadata?kind=artwork&displayId=1`, {
    headers: { Origin: 'http://localhost:5173' },
  });
  await metadata.body?.cancel();
  if (!metadata.ok) {
    throw new Error(`The local API could not read collection metadata from ${deployment.metadataBaseURI} (HTTP ${metadata.status}). Check CDN connectivity and retry.`);
  }
  let reconciling = false;
  reconcileTimer = setInterval(() => {
    if (reconciling || closed) return;
    reconciling = true;
    void worker.scheduled({ cron: '*/5 * * * *', scheduledTime: new Date() }).catch(() => {
      process.stderr.write('Local reconciliation failed; it will retry.\n');
    }).finally(() => { reconciling = false; });
  }, 10_000);
  console.log(`Local Ethereum API: ${url.origin}`);
  console.log(`Collection metadata: ${deployment.metadataBaseURI}`);
  console.log(`Collection: ${contractAddress}`);
  console.log(`Artwork reveal: ${revealDeployment.deploymentId}; metadata writes use isolated local R2 only.`);
  console.log('Fresh in-memory databases only. All production API credentials are disabled.');
  console.log(`Frontend: VITE_MONS_API_ORIGIN=${url.origin} VITE_111K_LOCAL_ADDRESS_PUBLIC_KEY=${addressPublicKey} npm run dev`);
  console.log('Open /111k_devnet. Import an Anvil test account into your wallet; do not use its key outside this local chain.');
  console.log('Restart the local chain and redeploy when restarting this API: address/order/code state resets on exit.');
  await new Promise<void>((done) => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
} finally { await close(); }
