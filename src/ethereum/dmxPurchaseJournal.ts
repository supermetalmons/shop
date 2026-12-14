import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { resolveTarotConfig } from '../../shared/ethereum/tarot';
import { abortScope } from '../lib/abortScope';
import { dmxControllerScope, dmxOwnsPayment, dmxPurchases, dmxSavedUnitPrice, persistDmxReceipt, validDmxJournalEntry,
  type DmxPurchase, type DmxPurchaseQuote, type DmxPaymentIdentity } from './dmxSale';
import { readEthereumStorage, runEthereumOperation, subscribeEthereumStorage, withDmxJournalLock, writeEthereumStorage } from './state';
import { unpadLegacyDmxNonceFloor, validDmxSubmissionAnchor, validHash, type DmxSubmissionAnchor } from './dmxSubmissionAnchor';
import { abortableEthereumOperation } from './operationReconciliation';
import { ethereumOperation, type EthereumWalletSnapshot } from './wallet';

export type WalletIntent = DmxSubmissionAnchor & DmxPurchaseQuote & {
  id: string; submittedAt: number; nonceFloor: string;
  earlierPayments?: Record<string, string>;
  earlierEventBlocks?: Record<string, string>;
  walletHash?: string;
};
export const intentKey = (scope: string) => `${scope}:purchase:wallet-intent`;
export function subscribeDmxIntent(scope: string | null, listener: (key?: string, fromPeer?: boolean) => void) {
  return scope ? subscribeEthereumStorage(intentKey(scope), listener) : () => {};
}
export const hasDmxIntent = (scope: string | null) => Boolean(scope && readEthereumStorage(intentKey(scope)));
export function paymentRef(value: string) {
  const match = /^(0x[0-9a-f]{64})(?:#([1-9][0-9]{0,5}))?$/i.exec(value);
  return match ? {hash: match[1].toLowerCase(), ordinal: match[2] ? Number(match[2]) : undefined} : null;
}

export function readDmxIntent(scope: string): WalletIntent | null {
  const saved = readEthereumStorage<WalletIntent>(intentKey(scope));
  if (!saved) return null;
  const nonceFloor = unpadLegacyDmxNonceFloor(saved.nonceFloor);
  const value = nonceFloor ? {...saved, nonceFloor} : saved;
  if (typeof value.id !== 'string' || !validDmxJournalEntry(value) ||
    value.nonceFloor === undefined || !validDmxSubmissionAnchor(value) ||
    value.earlierEventBlocks !== undefined && (!value.earlierEventBlocks || typeof value.earlierEventBlocks !== 'object' ||
      Array.isArray(value.earlierEventBlocks) || !Object.entries(value.earlierEventBlocks).every(([key, block]) => validHash(key) && validHash(block) &&
        value.earlierPayments && typeof value.earlierPayments[key] === 'string' && !!paymentRef(value.earlierPayments[key])?.ordinal)) ||
    value.earlierPayments !== undefined && (!value.earlierPayments || typeof value.earlierPayments !== 'object' || Array.isArray(value.earlierPayments) ||
      !Object.entries(value.earlierPayments).every(([original, payment]) => validHash(original) && typeof payment === 'string' && paymentRef(payment)))) throw new Error('Your saved DMX wallet request is unreadable. Check wallet activity before trying again.');
  return value;
}

export function clearIntent(scope: string, id: string) {
  if (readDmxIntent(scope)?.id === id) writeEthereumStorage(intentKey(scope), null, true);
}

export function bindIntent(scope: string, intent: WalletIntent, hash: string, buyer: string, identity?: DmxPaymentIdentity) {
  if (readDmxIntent(scope)?.id !== intent.id) return;
  const history = dmxPurchases(scope);
  if (history.some(p => p.requestId !== intent.id && dmxOwnsPayment(p, hash, buyer, identity))) {
    if (!identity && history.some(row => row.hash === hash)) {
      throw new Error('The wallet returned a shared transaction hash. After finality, use Check previous mint to select this purchase event.');
    }
    throw new Error('That transaction already belongs to another purchase.');
  }
  if (!history.some(p => p.requestId === intent.id)) {
    const delivery = identity?.delivery;
    const purchase: DmxPurchase = { hash, quantity: intent.quantity, unitPriceWei: dmxSavedUnitPrice(intent), submittedAt: intent.submittedAt,
      ...(intent.transaction && {transaction: intent.transaction}), ...(intent.discount && {discount: intent.discount}),
      cardIds: delivery ? delivery.groups[delivery.ordinal - 1] : [], settled: !!delivery,
      requestId: intent.id, submissionBlock: intent.firstBlock, submissionBlockHash: intent.firstBlockHash, submissionNonceFloor: intent.nonceFloor,
      ...(intent.walletHash && intent.walletHash !== hash ? {walletHash: intent.walletHash} : {}),
      ...(identity ? {nonce: identity.nonce, sender: identity.sender, envelopeHash: identity.envelopeHash} : {}),
      ...(delivery ? {eventOrdinal: delivery.ordinal, journalEvent: delivery.ordinal, blockHash: delivery.blockHash, blockNumber: delivery.blockNumber} : {}) };
    persistDmxReceipt(scope, undefined, purchase, true);
  }
  clearIntent(scope, intent.id);
}

export type DmxWalletRequest = {
  scope: string;
  config: DmxSaleConfig;
  wallet: () => EthereumWalletSnapshot;
  check: () => void;
};

export type CommitDmxJournal = <T>(change: () => T) => Promise<T>;

export function withDmxWallet<T>({scope, config, wallet, check}: DmxWalletRequest,
  run: (operation: ReturnType<typeof ethereumOperation>, commit: CommitDmxJournal) => Promise<T>,
  options: { signal?: AbortSignal; allowSwitch?: boolean } = {}): Promise<T> {
  return runEthereumOperation(scope, 'DMX purchase', async () => {
    check();
    const operation = ethereumOperation(() => {
      options.signal?.throwIfAborted();
      return wallet();
    }, resolveTarotConfig({testnet: config.chainId === 11155111}));
    const cancellation = options.signal && abortScope([operation.signal, options.signal]);
    const signal = cancellation?.signal ?? operation.signal;
    try {
      if (scope !== `${dmxControllerScope(config)}:${operation.address}`) throw new Error('Your Ethereum wallet changed. Try again.');
      await abortableEthereumOperation(operation.ensureNetwork(options.allowSwitch), signal);
      check();
      const commit: CommitDmxJournal = change => withDmxJournalLock(scope, () => {
        operation.assertCurrent();
        check();
        return change();
      }, {signal});
      if (!options.signal) return await run(operation, commit);
      const provider = {request: (args: Parameters<typeof operation.provider.request>[0]) => {
        signal.throwIfAborted();
        return abortableEthereumOperation(operation.provider.request(args), signal);
      }};
      return await run({...operation, provider, signal}, commit);
    } finally { cancellation?.dispose(); operation.dispose(); }
  });
}
