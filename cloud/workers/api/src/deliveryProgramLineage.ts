import { PublicKey } from '@solana/web3.js';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_SHARED_MINTER_PROGRAM } from '../../../../shared/solanaLegacyRestoration.js';
import { deriveDeliveryAddress } from './deliveryProtocol.js';
import type { DeliveryRuntime } from './deliveryReceiptOnchain.js';
import { DeliveryReceiptError } from './deliveryReceiptErrors.js';

export function deliveryRuntimeForOrder(
  runtime: DeliveryRuntime,
  deliveryId: number,
  storedDeliveryPda: string,
): DeliveryRuntime {
  const current = deriveDeliveryAddress(runtime, deliveryId)[0].toBase58();
  if (!storedDeliveryPda || storedDeliveryPda === current) return runtime;
  const retired = SOLANA_LEGACY_RESTORATION_SPECS.find((spec) => spec.dropId === runtime.dropId);
  if (retired && runtime.cluster === 'mainnet-beta' &&
    runtime.boxMinterProgramId.toBase58() === SOLANA_SHARED_MINTER_PROGRAM &&
    runtime.boxMinterConfigPda.toBase58() === retired.sharedConfig &&
    runtime.collectionMint.toBase58() === retired.collection && runtime.receiptsMerkleTree.toBase58() === retired.tree) {
    const historicalRuntime = { ...runtime, boxMinterProgramId: new PublicKey(retired.legacyProgramId), boxMinterConfigPda: new PublicKey(retired.legacyConfig) };
    if (deriveDeliveryAddress(historicalRuntime, deliveryId)[0].toBase58() === storedDeliveryPda) return historicalRuntime;
  }
  throw new DeliveryReceiptError('failed-precondition', 'Stored delivery PDA does not match a supported delivery lineage.');
}
