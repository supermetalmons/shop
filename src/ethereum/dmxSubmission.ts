import { definiteEthereumSubmissionRejection } from './dropOperations';
import { dmxBuy, dmxPurchaseGas, type DmxDiscount } from './dmxSale';
import { withDmxJournalLock, writeEthereumStorage } from './state';
import { captureDmxSubmissionAnchor } from './dmxSubmissionAnchor';
import { bindIntent, clearIntent, intentKey, readDmxIntent, withDmxWallet, type DmxWalletRequest, type WalletIntent } from './dmxPurchaseJournal';

const ambiguous = 'Your wallet did not confirm whether it submitted this purchase. Check your wallet activity before minting again.';

export function submitDmxPurchase(request: DmxWalletRequest & {
  quantity: number;
  discount?: DmxDiscount;
  signal?: AbortSignal;
  onDispatch?: () => void;
  recheck?: (stage: 'prepare' | 'dispatch') => Promise<void>;
  onSubmitted?: (hash: string) => void;
}): Promise<boolean> {
  const {scope, config, quantity, discount, check, onSubmitted} = request;
  return withDmxWallet(request, async (operation, commit) => {
    if (readDmxIntent(scope)) throw new Error('Check your wallet activity and choose Check previous mint before starting a new purchase.');
    await request.recheck?.('prepare');
    const tx = dmxBuy(config, quantity, discount);
    const anchor = await captureDmxSubmissionAnchor(operation.provider, operation.address);
    const intent: WalletIntent = {id: crypto.randomUUID(), quantity, unitPriceWei: discount?.unitPriceWei ?? config.priceWei,
      ...(discount && {discount}), submittedAt: Date.now(), ...anchor, transaction: tx};
    const submission: { stage: 'preparing' | 'intent-recorded' | 'dispatched' } = { stage: 'preparing' };
    let hash: string;
    try {
      hash = await operation.send(tx, async () => {
        await request.recheck?.('dispatch');
        await commit(() => {
          if (readDmxIntent(scope)) throw new Error('Another purchase is waiting for wallet confirmation.');
          writeEthereumStorage(intentKey(scope), intent, true);
          submission.stage = 'intent-recorded';
        });
      }, dmxPurchaseGas, () => {
        check();
        request.onDispatch?.();
        submission.stage = 'dispatched';
      });
    } catch (error) {
      if (submission.stage === 'preparing') throw error;
      if (submission.stage === 'dispatched' && !definiteEthereumSubmissionRejection(error)) {
        throw new Error(ambiguous, { cause: error });
      }
      await withDmxJournalLock(scope, () => clearIntent(scope, intent.id));
      throw error;
    }
    await withDmxJournalLock(scope, () => {
      const saved = readDmxIntent(scope);
      if (saved?.id !== intent.id) throw new Error('Your wallet returned ' + hash + ', but the saved purchase request changed. Check your wallet activity.');
      const returned = {...saved, walletHash: hash};
      try { writeEthereumStorage(intentKey(scope), returned, true); }
      catch { throw new Error('Your wallet returned ' + hash + ', but this browser could not save it. Copy the hash before checking your previous mint.'); }
      bindIntent(scope, returned, hash, operation.address);
    });
    onSubmitted?.(hash);
    return true;
  }, { signal: request.signal });
}
