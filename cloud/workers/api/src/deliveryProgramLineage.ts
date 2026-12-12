import { PublicKey } from '@solana/web3.js';
import { SOLANA_RETIRED_PROGRAMS, SOLANA_SHARED_MINTER_PROGRAM } from '../../../../shared/solanaProgramLineage.js';
import { deriveDeliveryPda, type DeliveryRuntime } from './deliveryReceiptOnchain.js';
import { DeliveryReceiptError } from './deliveryReceiptErrors.js';

function deliveryTarget(runtime: DeliveryRuntime, deliveryId: number, retiredDeliveryRecord: boolean) {
  const [expectedDeliveryPda, expectedDeliveryBump] = deriveDeliveryPda(runtime, deliveryId);
  return { runtime, expectedDeliveryPda, expectedDeliveryBump, retiredDeliveryRecord };
}

export function deliveryTargetsForOrder(
  runtime: DeliveryRuntime,
  deliveryId: number,
  storedDeliveryPda: string,
) {
  const current = deliveryTarget(runtime, deliveryId, false);
  if (storedDeliveryPda === current.expectedDeliveryPda.toBase58()) return [current];
  const retired = SOLANA_RETIRED_PROGRAMS.find((spec) => spec.dropId === runtime.dropId);
  if (retired && runtime.cluster === 'mainnet-beta' &&
    runtime.boxMinterProgramId.toBase58() === SOLANA_SHARED_MINTER_PROGRAM &&
    runtime.boxMinterConfigPda.toBase58() === retired.sharedConfig &&
    runtime.collectionMint.toBase58() === retired.collection && runtime.receiptsMerkleTree.toBase58() === retired.tree) {
    const historical = deliveryTarget({
      ...runtime,
      boxMinterProgramId: new PublicKey(retired.legacyProgramId),
      boxMinterConfigPda: new PublicKey(retired.legacyConfig),
    }, deliveryId, true);
    if (!storedDeliveryPda) return [current, historical];
    if (storedDeliveryPda === historical.expectedDeliveryPda.toBase58()) return [historical];
  }
  if (!storedDeliveryPda) return [current];
  throw new DeliveryReceiptError('failed-precondition', 'Stored delivery PDA does not match a supported delivery lineage.');
}
