import { useWallet } from '@solana/wallet-adapter-react';
import { fetchPendingOpenBoxes, type DropFetchOptions } from '../lib/shopApi';
import type { PendingOpenBox } from '../types';
import { useWalletInventoryQuery } from './useWalletInventoryQuery';

export function pendingOpenBoxesQueryKeyPrefix(owner?: string) {
  return ['pendingOpenBoxes', owner] as const;
}

export function usePendingOpenBoxes(ownerOverride?: string, options?: DropFetchOptions) {
  const { publicKey } = useWallet();
  const owner = ownerOverride || publicKey?.toBase58();
  const includeDevnet = options?.includeDevnet === true;

  const { query, refetch } = useWalletInventoryQuery<PendingOpenBox[]>({
    queryKey: [...pendingOpenBoxesQueryKeyPrefix(owner), includeDevnet],
    queryFn: ({ signal }) => fetchPendingOpenBoxes(owner!, { includeDevnet, signal }),
    activeIntervalMs: 20_000,
    hasPending: boxes => boxes.length > 0,
  });
  return { data: query.data, isSuccess: query.isSuccess, refetch };
}
