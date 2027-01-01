import { isRecord } from './api/validation.ts';
import { isNonZeroBase58Bytes } from './solanaRpcProxy.ts';

export type PendingReceiptSubmission = {
  signature: string;
  blockhash: string;
  lastValidBlockHeight: number;
  assetIds: string[];
};

export function decodePendingReceiptSubmission(
  value: unknown, format: 'typed' | 'legacy',
): PendingReceiptSubmission | null {
  if (!isRecord(value) || !Array.isArray(value.assetIds) || value.assetIds.length < 1 || value.assetIds.length > 3) {
    return null;
  }
  const key = (input: unknown) => typeof input === 'string' && format === 'legacy' ? input.trim() : input;
  const signature = key(value.signature);
  const blockhash = key(value.blockhash);
  const assetIds = value.assetIds.map(key);
  let lastValidBlockHeight = value.lastValidBlockHeight;
  if (format === 'legacy') {
    try { lastValidBlockHeight = Math.floor(Number(lastValidBlockHeight)); }
    catch { return null; }
  }
  if (!isNonZeroBase58Bytes(signature, 64) || !isNonZeroBase58Bytes(blockhash, 32) ||
    typeof lastValidBlockHeight !== 'number' || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 1 ||
    !assetIds.every(id => isNonZeroBase58Bytes(id, 32)) || new Set(assetIds).size !== assetIds.length) return null;
  return { signature, blockhash, lastValidBlockHeight, assetIds };
}
