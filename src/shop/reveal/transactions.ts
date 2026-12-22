import { PublicKey } from '@solana/web3.js';
import { revealDudes, revealDudesSubmissionUnknownDetails } from '../../api/commerce';
import { dropPolicy, usesClearCard3dRevealFlow, usesMiNotePack3dRevealFlow } from '../../config/dropsExtraContent';
import { buildStartOpenBoxTxWithPending, fetchBoxMinterConfig } from '../../lib/boxMinter';
import { reconcileSubmittedTransaction, recoverAlreadyProcessedAccounts } from '../../lib/solana';
import { prepareTransaction } from '../../lib/solanaTransaction';
import type { InventoryItem, RevealDudesResponse } from '../../types';
import { requestRevealWithSubmissionRecovery } from '../reveal';
import type { ShopRevealOptions } from './contracts';

export async function submitBoxOpening(
  options: Pick<ShopRevealOptions, 'publicKey' | 'boxLabelForDropId' | 'requireKnownDropConfig' |
    'getDropConnection' | 'sendAndConfirmViaConnection' | 'retryAfterBlockhashExpiry'>,
  item: InventoryItem,
  opening: { isCurrent: () => boolean; assertCurrent: () => void; beforeWalletRequest: (early: boolean) => void },
): Promise<void> {
  const { assertCurrent } = opening;
  assertCurrent();
  const { publicKey } = options;
  if (!publicKey) throw new Error(`Sign in to open a ${options.boxLabelForDropId(item.dropId)}.`);
  const drop = options.requireKnownDropConfig(item.dropId, `inventory item ${item.id}`);
  const connection = options.getDropConnection(drop.dropId);
  const config = await fetchBoxMinterConfig(connection, drop, 'operations');
  assertCurrent();
  const renderer = dropPolicy(drop).reveal?.renderer;
  const early = usesClearCard3dRevealFlow(renderer) || usesMiNotePack3dRevealFlow(renderer);
  const sendOnce = async () => {
    assertCurrent();
    const { tx, pendingPda } = await prepareTransaction(() => buildStartOpenBoxTxWithPending(
      connection, config, publicKey, new PublicKey(item.id), drop,
    ));
    opening.beforeWalletRequest(early);
    await options.sendAndConfirmViaConnection(tx, connection, {
      assertWalletCurrent: assertCurrent,
      onAlreadyProcessedWithoutSignature: () => recoverAlreadyProcessedAccounts(connection, [pendingPda]),
    });
  };
  await options.retryAfterBlockhashExpiry(sendOnce, 'Transaction expired before you approved it. Please approve again…', opening.isCurrent);
}

export async function requestBoxReveal(
  options: Pick<ShopRevealOptions, 'publicKey' | 'getDropConnection'>,
  boxAssetId: string,
  dropId: string,
  request: { isCurrent: () => boolean; signal: AbortSignal },
): Promise<RevealDudesResponse | null> {
  const isCurrent = () => !request.signal.aborted && request.isCurrent();
  if (!options.publicKey || !isCurrent()) return null;
  const wallet = options.publicKey.toBase58();
  try {
    const result = await requestRevealWithSubmissionRecovery({
      request: () => revealDudes(wallet, boxAssetId, dropId),
      recoveryDetails: (error) => revealDudesSubmissionUnknownDetails(error, dropId),
      reconcile: (submission, recovery) =>
        reconcileSubmittedTransaction(options.getDropConnection(dropId), submission, recovery),
      isCurrent,
      signal: request.signal,
    });
    return result.status === 'success' && isCurrent() ? result.response : null;
  } catch (error) {
    if (!isCurrent()) return null;
    throw error;
  }
}
