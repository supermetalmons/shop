import { DurableObject } from 'cloudflare:workers';
import { decodeReturn, encodeCall } from '../../../../shared/ethereum/abi.js';
import type { EthereumStats } from '../../../../shared/ethereum/api.js';
import { ETHEREUM_FUNCTIONS, ETHEREUM_MAX_RELICS } from '../../../../shared/ethereum/protocol.js';
import { dmxSaleCacheName, readDmxSaleConfig, saleConfig } from './dmxSaleState.js';
import type { DmxSaleChainId, DmxSaleConfig } from '../../../../shared/ethereum/dmxSale.js';
import { EthereumApiError } from './ethereumError.js';
import { ethereumProviderApiError, ethereumProviderBudget } from './ethereumProvider.js';
import type { ProviderBudgetClient } from './ethereumProviderBudget.js';
import { ethereumCollectionStatsFromData, readAlchemyOwnerIds } from './ethereumRead.js';
import { EthereumPublicReadCache, ethereumPublicReadCacheKey, ethereumPublicReadCacheName, ethereumStorefrontStatsScope,
  type EthereumOwnerIds, type EthereumPublicCacheEvent, type EthereumPublicReadCacheEntry,
  type EthereumPublicReadCacheResult, type EthereumPublicReadCacheScope } from './ethereumPublicReadCache.js';
import { ethereumAddress, ethereumCallBatch, ethereumConfig, withEthereumReadProvider, type EthereumCollectionReadContext } from './ethereumRuntime.js';
import { sha256Hex } from './sessionSecrets.js';

type CacheCollection = EthereumPublicReadCacheScope | NonNullable<ReturnType<typeof ethereumStorefrontStatsScope>>;

export class EthereumPublicReadCacheObject extends DurableObject<Env> {
  private readonly cache = new EthereumPublicReadCache(Date.now, event => this.observeCache(event));
  private readonly maximumRelicsVerified = new Map<string, number>();
  private providerBudgetClient: ProviderBudgetClient | undefined;
  private cacheCounts = { hit: 0, fill: 0, coalesced: 0, capacity: 0 };
  private nextCacheReportMs = Date.now() + 60_000;

  dmxSaleConfig(chainId: DmxSaleChainId = 11155111): Promise<EthereumPublicReadCacheResult<DmxSaleConfig>> {
    return this.result(async () => {
      const base = saleConfig(this.env, chainId);
      const key = dmxSaleCacheName(base);
      if (!base.controllerAddress || !this.ctx.id.equals(this.env.ETHEREUM_PUBLIC_READ_CACHE.idFromName(key))) {
        throw new EthereumApiError('failed-precondition', 'DMX sale cache scope changed.');
      }
      return this.cache.read(key, 3000, signal => withEthereumReadProvider({
        env: this.env, signal, fetch: (input, init) => fetch(input, init),
        config: { chainId: base.chainId, enabled: true, contractAddress: base.collectionAddress },
      }, selected => readDmxSaleConfig(selected, base, this.env.ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH)));
    });
  }

  storefrontStats(): Promise<EthereumPublicReadCacheResult<EthereumPublicReadCacheEntry<EthereumStats>>> {
    return this.result(async () => {
      const scope = ethereumStorefrontStatsScope(ethereumConfig(this.env));
      if (!scope || !this.ctx.id.equals(this.env.ETHEREUM_PUBLIC_READ_CACHE.idFromName(scope.name))) {
        throw new EthereumApiError('unavailable', 'Storefront statistics cache scope changed.');
      }
      return this.statsEntry(scope, scope.name, null);
    });
  }

  stats(scope: EthereumPublicReadCacheScope, owner: string | null): Promise<EthereumPublicReadCacheResult<EthereumPublicReadCacheEntry<EthereumStats>>> {
    return this.result(async () => {
      const wallet = owner === null ? null : ethereumAddress(owner);
      const key = this.key(scope, 'stats', wallet);
      return this.statsEntry(scope, key, wallet);
    });
  }

  ownerIds(scope: EthereumPublicReadCacheScope, owner: string, cursor: string | null): Promise<EthereumPublicReadCacheResult<EthereumOwnerIds>> {
    return this.result(async () => {
      const wallet = ethereumAddress(owner);
      const key = this.key(scope, 'owner-ids', wallet, cursor);
      return this.cache.read(key, 2_000, signal =>
        readAlchemyOwnerIds(this.context(scope, signal), wallet, cursor));
    });
  }

  private key(scope: EthereumPublicReadCacheScope, operation: 'stats' | 'owner-ids', owner: string | null, cursor: string | null = null): string {
    const key = ethereumPublicReadCacheKey(scope, operation, owner, cursor);
    if (!this.ctx.id.equals(this.env.ETHEREUM_PUBLIC_READ_CACHE.idFromName(ethereumPublicReadCacheName(scope, owner)))) {
      throw new EthereumApiError('invalid-argument', 'Public Ethereum cache scope does not match its object.');
    }
    return key;
  }

  private statsEntry(scope: CacheCollection, key: string, owner: string | null) {
    const deploymentKey = 'deploymentId' in scope ? scope.deploymentId : scope.name;
    return this.cache.readEntry(key, owner === null ? 2_000 : 1_000, signal =>
      withEthereumReadProvider(this.context(scope, signal), context => this.readStats(deploymentKey, context, owner)));
  }

  private context(scope: CacheCollection, signal: AbortSignal): EthereumCollectionReadContext {
    return { env: this.env, nowMs: Date.now(),
      providerBudgetClient: 'deploymentId' in scope
        ? this.providerBudgetClient ??= ethereumProviderBudget(this.env, scope.chainId) : undefined,
      config: { chainId: scope.chainId, contractAddress: scope.contractAddress.toLowerCase(), enabled: true,
        metadataBaseUri: scope.metadataBaseUri, deploymentBlock: scope.deploymentBlock },
      signal, fetch: (input, init) => fetch(input, init) };
  }

  private async readStats(deploymentKey: string, context: EthereumCollectionReadContext, owner: string | null): Promise<EthereumStats> {
    const now = Date.now();
    const key = await sha256Hex(JSON.stringify([context.config.chainId, context.config.contractAddress, deploymentKey,
      context.providerAttempt?.provider, context.providerAttempt?.url]));
    const checkMaximum = (this.maximumRelicsVerified.get(key) ?? 0) <= now;
    const calls = [encodeCall(ETHEREUM_FUNCTIONS.relicClaimedMask, [], []),
      encodeCall(ETHEREUM_FUNCTIONS.stats, ['address'], [owner ?? '0x0000000000000000000000000000000000000000'])];
    if (checkMaximum) calls.push(encodeCall('MAX_RELICS()', [], []));
    const [mask, stats, maximum] = await ethereumCallBatch(context, calls);
    if (mask.length !== 66 || (decodeReturn(['uint256'], mask)[0] as bigint) >= 1n << BigInt(ETHEREUM_MAX_RELICS) ||
      checkMaximum && (maximum.length !== 66 || decodeReturn(['uint256'], maximum)[0] !== BigInt(ETHEREUM_MAX_RELICS))) {
      throw new EthereumApiError('failed-precondition', 'The Ethereum collection does not support relic allocations.');
    }
    if (checkMaximum) {
      for (const [cachedKey, expiresAtMs] of this.maximumRelicsVerified) if (expiresAtMs <= now) this.maximumRelicsVerified.delete(cachedKey);
      while (this.maximumRelicsVerified.size >= 8) this.maximumRelicsVerified.delete(this.maximumRelicsVerified.keys().next().value!);
      this.maximumRelicsVerified.set(key, now + 600_000);
    }
    return ethereumCollectionStatsFromData(context, owner, stats);
  }

  private observeCache(event: EthereumPublicCacheEvent): void {
    this.cacheCounts[event.result]++;
    if (Date.now() < this.nextCacheReportMs) return;
    console.log({ event: 'ethereum_public_read_cache', ...this.cacheCounts, entries: event.entries, fills: event.fills });
    this.cacheCounts = { hit: 0, fill: 0, coalesced: 0, capacity: 0 };
    this.nextCacheReportMs = Date.now() + 60_000;
  }

  private async result<T>(read: () => Promise<T>): Promise<EthereumPublicReadCacheResult<T>> {
    try { return { ok: true, value: await read() }; }
    catch (error) {
      const failure = error instanceof EthereumApiError ? error : ethereumProviderApiError(error);
      return { ok: false, error: { code: failure.code, message: failure.message, ...(failure.details === undefined ? {} : { details: failure.details }) } };
    }
  }
}
