import { PublicKey } from '@solana/web3.js';
import { BOX_MINTER_PENDING_OPEN_SEED } from '../../../../shared/boxMinterProtocol.js';
import type { DasAsset } from '../../../../shared/dasAsset.js';
import { AdminIrlRedeemPrepareError } from './adminIrlRedeemErrors.js';
import type { AdminIrlRedeemRuntime } from './adminIrlRedeemRuntime.js';
import { validateReceiptConfig } from './boxMinterConfigRead.js';
import { isRecord } from './dataAccess.js';
import {
  decodeReceiptProof,
  ReceiptProofDecodeError,
  type DecodedReceiptProof,
} from './receiptProof.js';
import { receiptReadNotFound } from './solanaProviderErrors.js';
import {
  createSolanaReadProvider,
  SOLANA_READ_RETRY,
  SOLANA_REST_READ_RETRY,
  type SolanaReadProviderContext as ProviderContext,
} from './solanaReadProvider.js';
import { receiptProofTree } from './solanaDropRuntime.js';
import { readLatestBlockhash } from './solanaRpcReads.js';

export { receiptDropIdentity } from './solanaDropRuntime.js';
export { buildRuntime } from './adminIrlRedeemRuntime.js';
export type { ProviderContext };

export type OnchainState = {
  admin: PublicKey;
  coreCollection: PublicKey;
};

const { rpcCall, fetchAsset, fetchAssetProof, loadConfig, loadLatestBlockhash, loadLookupTable } = createSolanaReadProvider({
  error: AdminIrlRedeemPrepareError,
  providerName: 'Admin IRL redeem provider',
  requestIdPrefix: 'admin-irl-redeem',
  notFound: receiptReadNotFound(AdminIrlRedeemPrepareError),
  retry: SOLANA_READ_RETRY,
  restRetry: SOLANA_REST_READ_RETRY,
  indexingRetry: { attempts: 6, baseDelayMs: 300, maxElapsedMs: 12_000, capDelayToRemaining: false },
  config: { collection: 'owner-only', diagnostics: 'admin-redeem' },
  blockhash: readLatestBlockhash,
  lookupTable: { missing: 'empty', inactive: 'empty' },
});

export { rpcCall, fetchAsset, fetchAssetProof, loadLatestBlockhash, loadLookupTable };

export async function loadOnchainState(
  context: ProviderContext,
  runtime: AdminIrlRedeemRuntime,
): Promise<OnchainState> {
  const decoded = await loadConfig(context, runtime);
  const coreCollection = validateReceiptConfig(runtime, decoded, AdminIrlRedeemPrepareError);
  return { admin: new PublicKey(decoded.admin), coreCollection };
}

export function pendingOpenPda(runtime: AdminIrlRedeemRuntime, asset: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(BOX_MINTER_PENDING_OPEN_SEED), asset.toBuffer()],
    runtime.boxMinterProgramId,
  )[0];
}

export async function loadPendingOpenAccounts(
  context: ProviderContext,
  runtime: AdminIrlRedeemRuntime,
  assets: PublicKey[],
): Promise<boolean[]> {
  const result = await rpcCall(context, runtime, 'getMultipleAccounts', [
    assets.map((asset) => pendingOpenPda(runtime, asset).toBase58()),
    { commitment: 'confirmed', dataSlice: { offset: 0, length: 0 }, encoding: 'base64' },
  ]);
  if (!isRecord(result) || !Array.isArray(result.value) || result.value.length !== assets.length) {
    throw new AdminIrlRedeemPrepareError('unavailable', 'Admin IRL redeem provider returned an invalid pending-open response.');
  }
  return result.value.map(Boolean);
}

export function parseProof(
  asset: DasAsset,
  proof: Record<string, unknown>,
  runtime: AdminIrlRedeemRuntime,
  owner: string,
): DecodedReceiptProof {
  try {
    return decodeReceiptProof({
      asset,
      proof,
      expectedOwner: owner,
      ...receiptProofTree(runtime),
    });
  } catch (error) {
    if (!(error instanceof ReceiptProofDecodeError)) throw error;
    throw new AdminIrlRedeemPrepareError(
      'failed-precondition',
      error.reason === 'index-out-of-range' ? 'Unable to parse receipt leaf id' : error.message,
    );
  }
}
