import type { PublicKey } from '@solana/web3.js';
import { HELIUS_SEARCH_ASSETS_MAX_PAGE_BYTES } from '../../../../shared/heliusDas.js';
import { isTransientShopRpcError } from '../../../../shared/solanaRpcProxy.js';
import type { ProfileProviderFetch } from './boundedResponse.js';
import {
  createSolanaProvider,
  type SolanaAssetIndexingRetry,
  type SolanaProvider,
  type SolanaProviderError,
  type SolanaRetryPolicy,
} from './solanaProvider.js';
import { translateSolanaProviderError } from './solanaProviderErrors.js';
import { createSolanaPreparationReads, type PreparationReadPolicy, type SolanaReadTarget } from './solanaPreparationReads.js';
import { readSolanaLookupTable, type SolanaLookupTablePolicy } from './solanaRpcReads.js';

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export const SOLANA_READ_RETRY: SolanaRetryPolicy = {
  attempts: 2,
  delayMs: () => 100,
  shouldRetry: (failure) =>
    failure.kind === 'network' ||
    failure.kind === 'timeout' ||
    failure.kind === 'body' ||
    (failure.kind === 'http' && TRANSIENT_HTTP_STATUSES.has(failure.status || 0)),
};

export const SOLANA_TRANSIENT_RPC_READ_RETRY: SolanaRetryPolicy = {
  ...SOLANA_READ_RETRY,
  shouldRetry: (failure, attemptNumber) =>
    SOLANA_READ_RETRY.shouldRetry(failure, attemptNumber) ||
    (failure.kind === 'rpc' && isTransientShopRpcError({
      code: failure.rpcCode,
      message: failure.message,
      ...(failure.rpcData === undefined ? {} : { data: failure.rpcData }),
    })),
};

export const SOLANA_REST_READ_RETRY: SolanaRetryPolicy = {
  ...SOLANA_READ_RETRY,
  shouldRetry: (failure, attemptNumber) =>
    failure.kind === 'invalid-response' || SOLANA_READ_RETRY.shouldRetry(failure, attemptNumber),
};

export const SOLANA_SINGLE_ATTEMPT: SolanaRetryPolicy = {
  attempts: 1,
  delayMs: () => 100,
  shouldRetry: () => false,
};

export type SolanaReadProviderContext = {
  apiKey: string;
  providerFetch: ProfileProviderFetch;
  signal: AbortSignal;
  attemptTimeoutMs?: number;
};

export function createSolanaReadProvider<Blockhash>(policy: PreparationReadPolicy<Blockhash> & {
  requestIdPrefix: string;
  retry: SolanaRetryPolicy;
  restRetry: SolanaRetryPolicy;
  indexingRetry?: SolanaAssetIndexingRetry;
  lookupTable: SolanaLookupTablePolicy;
  notFound: (failure: SolanaProviderError, assetId?: string) => Error | undefined;
}) {
  const { error: Failure } = policy;

  async function read<T>(
    context: SolanaReadProviderContext,
    runtime: SolanaReadTarget,
    operation: (provider: SolanaProvider) => Promise<T>,
    assetId?: string,
  ): Promise<T> {
    try {
      return await operation(createSolanaProvider({
        apiKey: context.apiKey,
        attemptTimeoutMs: context.attemptTimeoutMs ?? 8_000,
        cluster: runtime.cluster,
        fetch: context.providerFetch,
        maxResponseBytes: HELIUS_SEARCH_ASSETS_MAX_PAGE_BYTES,
        requestId: (method) => `${policy.requestIdPrefix}-${method}`,
        retry: policy.retry,
        signal: context.signal,
      }));
    } catch (error) {
      throw translateSolanaProviderError(error, {
        signal: context.signal,
        providerName: policy.providerName,
        createError: (code, message, details) => new Failure(code, message, details),
        notFound: failure => policy.notFound(failure, assetId),
      });
    }
  }

  function rpcCall(context: SolanaReadProviderContext, runtime: SolanaReadTarget, method: string, params: unknown) {
    return read(context, runtime, provider => provider.rpc(method, params));
  }

  const { loadConfig, loadLatestBlockhash, parseAccount } = createSolanaPreparationReads({
    ...policy, rpcCall, maxEncodedBytes: HELIUS_SEARCH_ASSETS_MAX_PAGE_BYTES,
  });

  function fetchAsset(context: SolanaReadProviderContext, runtime: SolanaReadTarget, assetId: string) {
    return read(context, runtime, provider => provider.getAsset(assetId, {
      indexingRetry: policy.indexingRetry, restRetry: policy.restRetry,
    }), assetId);
  }

  function fetchAssetProof(context: SolanaReadProviderContext, runtime: SolanaReadTarget, assetId: string) {
    return read(context, runtime, provider => provider.getAssetProof(assetId, { restRetry: policy.restRetry }), assetId);
  }

  function loadLookupTable(context: SolanaReadProviderContext, runtime: SolanaReadTarget & { deliveryLookupTable?: PublicKey }) {
    const label = 'DELIVERY_LOOKUP_TABLE';
    return readSolanaLookupTable({
      rpc: (method, params) => rpcCall(context, runtime, method, params),
      address: runtime.deliveryLookupTable,
      parseAccount: value => parseAccount(value, label),
      label,
      ...policy.lookupTable,
      configurationError: message => new Failure('failed-precondition', message),
    });
  }

  return { rpcCall, fetchAsset, fetchAssetProof, loadConfig, loadLatestBlockhash, loadLookupTable };
}
