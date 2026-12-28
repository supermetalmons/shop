import type { SolanaCluster } from '../../../../shared/deploymentCore.js';
import { readBoxMinterConfig, type BoxMinterAccounts, type BoxMinterReadPolicy } from './boxMinterConfigRead.js';
import { parseSolanaRpcAccount, SolanaProviderError } from './solanaProvider.js';
import type { BlockhashReadOptions } from './solanaRpcReads.js';

export type SolanaReadTarget = { cluster: SolanaCluster };

export type PreparationReadPolicy<Blockhash> = {
  error: new (
    code: 'failed-precondition' | 'unavailable' | 'not-found' | 'deadline-exceeded',
    message: string,
    details?: unknown,
  ) => Error;
  providerName: string;
  config: BoxMinterReadPolicy;
  blockhash: (options: BlockhashReadOptions) => Promise<Blockhash>;
};

export function createSolanaPreparationReads<Context, Blockhash>(options: PreparationReadPolicy<Blockhash> & {
  maxEncodedBytes: number;
  rpcCall: (context: Context, runtime: SolanaReadTarget, method: string, params: unknown) => Promise<unknown>;
}) {
  const { error: Failure, providerName, rpcCall } = options;

  function parseAccount(value: unknown, label: string) {
    try {
      return parseSolanaRpcAccount(value, { maxEncodedBytes: options.maxEncodedBytes });
    } catch (error) {
      if (error instanceof SolanaProviderError && error.reason === 'account-shape') {
        throw new Failure('failed-precondition', `${label} is invalid.`);
      }
      throw new Failure('unavailable', `${providerName} returned invalid account data.`);
    }
  }

  function loadConfig(context: Context, runtime: SolanaReadTarget & BoxMinterAccounts) {
    return readBoxMinterConfig({
      runtime,
      rpc: (method, params) => rpcCall(context, runtime, method, params),
      parseAccount,
      providerName,
      error: Failure,
      policy: options.config,
    });
  }

  function loadLatestBlockhash(context: Context, runtime: SolanaReadTarget) {
    return options.blockhash({
      rpc: (method, params) => rpcCall(context, runtime, method, params),
      invalidResponse: () => new Failure('unavailable', `${providerName} returned an invalid blockhash.`),
    });
  }

  return { parseAccount, loadConfig, loadLatestBlockhash };
}
