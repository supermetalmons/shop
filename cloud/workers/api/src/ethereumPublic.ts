import { z } from 'zod';
import { ethereumPublicRoutes as routes, parseEthereumPublicScope } from '../../../../shared/api/ethereumPublic.js';
import { validatedResult } from './httpResponse.js';
import type { EthereumPublicCollectionConfig, EthereumPublicCollectionScope } from '../../../../shared/ethereum/api.js';
import { isEthereumCheckoutPartnerOrigin } from '../../../../shared/ethereum/checkout.js';
import { ethereumNetwork } from '../../../../shared/ethereum/network.js';
import { ETHEREUM_MAX_MINT_QUANTITY, ETHEREUM_MAX_UNBOX_QUANTITY, normalizeEthereumAddress } from '../../../../shared/ethereum/protocol.js';
import { readEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { ethereumRequestOrigin } from './ethereumAuth.js';
import { ethereumCatalogSnapshot, hasStablePublicCatalog } from './ethereumCatalogRevision.js';
import { isAllowedEthereumCheckoutStatusOrigin } from './ethereumCheckoutOrigin.js';
import { EthereumApiError, readEthereumBody } from './ethereumError.js';
import { ethereumCollectionRead, ethereumCollectionStats, ethereumPublicRead, InventoryCatalogChangedError } from './ethereumRead.js';
import { isSupportedRevealDeployment } from './ethereumRevealCatalog.js';
import { ethereumConfig, ethereumTransactionHash, localEthereumRpcUrl,
  type EthereumCollectionReadContext, type EthereumRequestContext } from './ethereumRuntime.js';
import { confirmEthereumTransaction } from './ethereumTransactionConfirmation.js';
import { raceWithSignal, sleepWithSignal } from './boundedRequest.js';
import { cachedEthereumStorefrontStats, ethereumPublicReadCacheScope } from './ethereumPublicReadCache.js';

type CollectionScope = { chainId: number; contractAddress: string };
const confirmationSchema = z.object({
  chainId: z.number().int().optional(), contractAddress: z.string().optional(),
  transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
}).strict();
const readParameters: Readonly<Record<string, readonly string[]>> = {
  [routes.config.path]: [],
  [routes.stats.path]: ['owner'],
  [routes.inventory.path]: ['owner', 'cursor', 'expectedTokenIds', 'expectedOnly'],
  [routes.metadata.path]: ['kind', 'displayId'],
};

function requestScope(input: { chainId?: unknown; contractAddress?: unknown }, required: boolean): CollectionScope | null {
  if (input.chainId === undefined && input.contractAddress === undefined && !required) return null;
  const contractAddress = normalizeEthereumAddress(input.contractAddress);
  if (typeof input.chainId !== 'number' || ![1, 11155111, 31337].includes(input.chainId) ||
    !contractAddress || /^0x0{40}$/.test(contractAddress)) {
    throw new EthereumApiError('invalid-argument', 'Provide one chainId and contractAddress for the collection.');
  }
  return { chainId: input.chainId, contractAddress };
}

async function publicDeployment(context: EthereumRequestContext, scope: CollectionScope): Promise<EthereumRevealDeployment> {
  context.signal.throwIfAborted();
  if (scope.chainId === 31337 && context.env.ETHEREUM_111K_CHAIN_ID !== '31337') {
    throw new EthereumApiError('invalid-argument', 'Local Ethereum collections are unavailable in this environment.');
  }
  const deployment = await raceWithSignal(readEthereumRevealDeployment(context.env.OPS_DB, scope), context.signal);
  context.signal.throwIfAborted();
  if (!deployment) throw new EthereumApiError('not-found', 'The Ethereum collection is not registered.');
  if (deployment.retiredAtMs != null || !isSupportedRevealDeployment(deployment)) {
    throw new EthereumApiError('failed-precondition', 'The Ethereum collection is retired or unavailable.');
  }
  return deployment;
}

function collectionContext(context: EthereumRequestContext, deployment: EthereumRevealDeployment): EthereumCollectionReadContext {
  return { ...context, publicDeployment: deployment, publicReadCacheScope: ethereumPublicReadCacheScope(deployment),
    config: { chainId: deployment.chainId, contractAddress: deployment.contractAddress,
    metadataBaseUri: deployment.metadataBaseUri, deploymentBlock: deployment.deploymentBlock, enabled: true } };
}

function collectionScope(deployment: EthereumRevealDeployment, catalogRevision: number): EthereumPublicCollectionScope {
  return { deploymentId: deployment.deploymentId, dropId: deployment.dropId, chainId: deployment.chainId,
    contractAddress: deployment.contractAddress, catalogRevision };
}

async function transactionResult(context: EthereumCollectionReadContext, transactionHash: string) {
  return validatedResult(routes.transactionsConfirm, { ...context.config, transactionHash },
    await confirmEthereumTransaction(context, transactionHash));
}

async function publicConfig(context: EthereumCollectionReadContext, deployment: EthereumRevealDeployment,
  scope: EthereumPublicCollectionScope): Promise<EthereumPublicCollectionConfig> {
  const stats = await ethereumCollectionStats(context, null);
  const network = ethereumNetwork(deployment.chainId);
  const enabled = deployment.provisionedAtMs !== null && deployment.state !== 'provisioning';
  return { ...scope, ...network,
    metadataBaseUri: deployment.metadataBaseUri, deploymentBlock: deployment.deploymentBlock,
    walletRpcUrl: network.chainId === 31337 ? localEthereumRpcUrl(context.env.ETHEREUM_111K_RPC_URL || '') : network.walletRpcUrl,
    testnet: network.chainId !== 1, enabled, revealEnabled: enabled && deployment.state === 'active', saleActive: stats.saleActive,
    cratePriceWei: stats.cratePriceWei, warehousePriceWei: stats.warehousePriceWei,
    confirmationBlocks: 3, maxMintQuantity: ETHEREUM_MAX_MINT_QUANTITY, maxUnboxQuantity: ETHEREUM_MAX_UNBOX_QUANTITY };
}

export async function ethereumPublicRequest(request: Request, context: EthereumRequestContext, path: string) {
  const url = new URL(request.url);
  const required = isEthereumCheckoutPartnerOrigin(ethereumRequestOrigin(request, isAllowedEthereumCheckoutStatusOrigin));
  let scope: CollectionScope | null;
  let transactionHash: string | undefined;
  if (path === routes.transactionsConfirm.path) {
    if (url.search) throw new EthereumApiError('invalid-argument', 'Provide transaction confirmation fields in the JSON body.');
    const body = await readEthereumBody(request, context.signal, confirmationSchema);
    scope = requestScope(body, required);
    transactionHash = ethereumTransactionHash(body.transactionHash);
  } else {
    const parameters = readParameters[path];
    if (!parameters) throw new EthereumApiError('not-found', 'Public Ethereum method not found.');
    for (const key of url.searchParams.keys()) {
      if (url.searchParams.getAll(key).length !== 1) throw new EthereumApiError('invalid-argument', 'Duplicate Ethereum request parameter.');
    }
    const chain = url.searchParams.get('chainId');
    if (chain !== null && !['1', '11155111', '31337'].includes(chain)) {
      throw new EthereumApiError('invalid-argument', 'Invalid Ethereum chainId.');
    }
    scope = requestScope({ chainId: chain === null ? undefined : Number(chain),
      contractAddress: url.searchParams.get('contractAddress') ?? undefined }, required);
    if (scope && [...url.searchParams.keys()].some(key => !['chainId', 'contractAddress', ...parameters].includes(key))) {
      throw new EthereumApiError('invalid-argument', 'Unknown Ethereum request parameter.');
    }
  }
  if (!scope) {
    const legacy = { ...context, config: ethereumConfig(context.env) };
    if (path === routes.stats.path && !url.searchParams.has('owner')) {
      const cached = await cachedEthereumStorefrontStats(legacy);
      if (cached) return validatedResult(routes.stats, { ...legacy.config, owner: null }, cached);
    }
    return transactionHash ? transactionResult(legacy, transactionHash) : ethereumPublicRead(request, legacy, path);
  }
  const readsArtworkMetadata = path !== routes.config.path && path !== routes.stats.path;
  for (;;) {
    context.signal.throwIfAborted();
    const deployment = await publicDeployment(context, scope);
    const ready = deployment.provisionedAtMs !== null && deployment.state !== 'provisioning';
    if (!ready && path !== routes.config.path) throw new EthereumApiError('unavailable', 'The Ethereum collection is still provisioning.');
    const selected = collectionContext(context, deployment);
    const checkCatalog = readsArtworkMetadata && !hasStablePublicCatalog(deployment);
    const before = checkCatalog
      ? await ethereumCatalogSnapshot(selected) : { catalogRevision: deployment.catalogRevision ?? 0 };
    const identity = collectionScope(deployment, before.catalogRevision);
    const value = path === routes.config.path
      ? validatedResult(routes.collectionConfig, scope, await publicConfig(selected, deployment, identity))
      : transactionHash ? await transactionResult(selected, transactionHash)
      : await ethereumCollectionRead(request, selected, path).catch(error => {
        if (error instanceof InventoryCatalogChangedError) return error;
        throw error;
      });
    const after = ready && (checkCatalog || deployment.catalogUpdateId != null)
      ? await ethereumCatalogSnapshot(selected) : before;
    const current = await publicDeployment(context, scope);
    if (current.deploymentId !== deployment.deploymentId || current.revision !== deployment.revision ||
      current.catalogRevision !== deployment.catalogRevision || current.catalogUpdateId !== deployment.catalogUpdateId ||
      readsArtworkMetadata && after.catalogRevision !== before.catalogRevision) continue;
    if (value instanceof InventoryCatalogChangedError) throw value;
    if (readsArtworkMetadata && 'catalogRevision' in value && value.catalogRevision !== after.catalogRevision) {
      throw new EthereumApiError('unavailable', 'The artwork collection changed. Try again shortly.');
    }
    if (selected.publicReadCacheExpiresAtMs !== undefined && Date.now() >= selected.publicReadCacheExpiresAtMs) {
      await sleepWithSignal(1, context.signal);
      continue;
    }
    const verified = parseEthereumPublicScope(collectionScope(deployment, after.catalogRevision), {
      ...scope, deploymentId: current.deploymentId, dropId: current.dropId,
    });
    if (!verified) throw new EthereumApiError('unavailable', 'Invalid Ethereum collection identity.');
    return { ...value, ...verified };
  }
}
