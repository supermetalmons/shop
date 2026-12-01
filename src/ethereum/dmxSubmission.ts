import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { DMX_SALE_MAX_QUANTITY } from '../../shared/ethereum/dmxSale';
import { encodeCall } from '../../shared/ethereum/abi';
import { ethereumHexQuantity } from '../../shared/ethereum/protocol';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { definiteEthereumSubmissionRejection } from './dropOperations';
import { dmxBuy, dmxEnvelopeHash, dmxNetwork, dmxPurchaseGas, dmxOwnsPayment, dmxPurchaseReceipt, dmxReceiptPurchaseQuantities, dmxUnattributedRelayer, verifyDmxPurchaseReceipt, dmxPurchases, type DmxPurchase } from './dmxSale';
import { readTransaction, ethereumTransactionMatchesIntent } from './recovery';
import { readEthereumStorage, runEthereumOperation, subscribeEthereumStorage, writeEthereumStorage } from './state';
import { ethereumOperation, type EthereumTransaction, type EthereumWalletSnapshot } from './wallet';

type WalletIntent = {
  id: string; submittedAt: number; quantity: number; firstBlock: number; nonceFloor: string; transaction: EthereumTransaction;
  earlierPayments?: Record<string, string>;
};
const intentKey = (scope: string) => `${scope}:purchase:wallet-intent`;
export function subscribeDmxIntent(scope: string | null, listener: () => void) {
  return scope ? subscribeEthereumStorage(intentKey(scope), listener) : () => {};
}
export const hasDmxIntent = (scope: string | null) => Boolean(scope && readEthereumStorage(intentKey(scope)));
const txHash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const quantityHex = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value);
const ambiguous = 'Your wallet did not confirm whether it submitted this purchase. Check your wallet activity before minting again.';

function readDmxIntent(scope: string): WalletIntent | null {
  const value = readEthereumStorage<WalletIntent>(intentKey(scope));
  if (!value) return null;
  if (typeof value.id !== 'string' || !Number.isSafeInteger(value.firstBlock) || value.firstBlock < 0 ||
    !Number.isSafeInteger(value.submittedAt) || !quantityHex(value.nonceFloor) || !Number.isInteger(value.quantity) ||
    value.quantity < 1 || value.quantity > DMX_SALE_MAX_QUANTITY ||
    value.earlierPayments !== undefined && (!value.earlierPayments || typeof value.earlierPayments !== 'object' || Array.isArray(value.earlierPayments) ||
      !Object.entries(value.earlierPayments).every(([original, payment]) => txHash(original) && txHash(payment)))) throw new Error('Your saved DMX wallet request is unreadable. Check wallet activity before trying again.');
  return value;
}

function clearIntent(scope: string, id: string) {
  if (readDmxIntent(scope)?.id === id) writeEthereumStorage(intentKey(scope), null, true);
}

type PurchaseIdentity = { sender: string; nonce: string; envelopeHash: string };

function bindIntent(scope: string, intent: WalletIntent, hash: string, buyer: string, identity?: PurchaseIdentity) {
  if (readDmxIntent(scope)?.id !== intent.id) return;
  const history = dmxPurchases(scope);
  if (history.some(p => p.requestId !== intent.id && dmxOwnsPayment(p, hash, buyer, identity))) {
    throw new Error('That transaction already belongs to another purchase.');
  }
  if (!history.some(p => p.requestId === intent.id)) {
    const purchase: DmxPurchase = { hash, quantity: intent.quantity, submittedAt: intent.submittedAt, cardIds: [], settled: false,
      requestId: intent.id, submissionBlock: intent.firstBlock, ...identity };
    writeEthereumStorage(`${scope}:purchase:${hash}`, purchase, true);
  }
  clearIntent(scope, intent.id);
}

async function purchaseMatch(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string, quantity: number,
  hash: string, firstBlock?: number, nonceFloor?: string) {
  const expected = { to: config.controllerAddress!, data: encodeCall('buy(uint256)', ['uint256'], [quantity]),
    value: ethereumHexQuantity(BigInt(config.priceWei) * BigInt(quantity)) };
  const tx = await readTransaction(provider, hash, config.chainId);
  if (!tx) throw new Error('The transaction is not visible yet. Check the hash and try again.');
  if (tx.from === buyer && nonceFloor !== undefined && BigInt(tx.nonce) < BigInt(nonceFloor)) return null;
  const identity = { sender: tx.from, nonce: tx.nonce, envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value) };
  const direct = tx.from === buyer && ethereumTransactionMatchesIntent(tx, expected);
  const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
  if (receipt === null) return direct ? { identity, quantities: [quantity], proof: undefined } : null;
  const proof = await verifyDmxPurchaseReceipt(provider, config, buyer, quantity, hash, receipt, direct);
  if (proof?.blockNumber === undefined || firstBlock !== undefined && proof.blockNumber <= firstBlock ||
    !(proof.cardIds.length === quantity || proof.failed && direct)) return null;
  return { identity, quantities: proof.failed ? [quantity] : dmxReceiptPurchaseQuantities(config, buyer, receipt)!, proof };
}

type PurchaseMatch = NonNullable<Awaited<ReturnType<typeof purchaseMatch>>>;
type EarlierPrompt = (order: {hash: string; quantity?: number; selection?: string}) => string | null;

function unknownPayment(order: DmxPurchase) {
  return !order.consumedBy && !order.nonce && !order.replacementHash && !(order.settled && order.blockHash);
}

function samePayment(order: DmxPurchase, hash: string, identity: PurchaseIdentity, buyer: string) {
  return dmxOwnsPayment(order, hash, buyer, identity);
}

function earlierHash(history: DmxPurchase[], intent: WalletIntent, order: DmxPurchase) {
  return intent.earlierPayments?.[order.hash] ?? history.find(p => p.manualPaymentFor === order.hash)?.hash;
}

function finalizedPurchase(order: DmxPurchase) {
  return Boolean(order.settled && order.blockHash && !order.consumedBy && (order.cardIds.length === order.quantity || order.failed));
}

function finalizedEarlier(history: DmxPurchase[], prior: DmxPurchase, hash: string) {
  const linked = [prior, ...history.filter(row => row.manualPaymentFor === prior.hash)].filter(finalizedPurchase);
  if (linked.some(row => (row.replacementHash ?? row.hash) !== hash)) {
    throw new Error('A different finalized payment is already assigned to this earlier purchase. Enter EARLIER ' + prior.hash + ' to correct or REMOVE the selection.');
  }
  return linked[0];
}

async function earlierPayment(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string, history: DmxPurchase[],
  prior: DmxPurchase, hash: string) {
  const committed = finalizedEarlier(history, prior, hash);
  if (committed) return committed;
  const match = await purchaseMatch(provider, config, buyer, prior.quantity, hash, hash === prior.hash ? undefined : prior.submissionBlock);
  if (!match?.proof?.blockHash || match.proof.cardIds.length !== prior.quantity && !match.proof.failed) {
    throw new Error('Enter a confirmed card delivery or a failed direct purchase from this wallet for the earlier quantity.');
  }
  if (hash !== prior.hash && prior.submissionBlock === undefined) {
    const block = await provider.request({ method: 'eth_getBlockByHash', params: [match.proof.blockHash, false] });
    if (!block || typeof block !== 'object' || !('timestamp' in block) || !quantityHex(block.timestamp) ||
      BigInt(block.timestamp) < BigInt(Math.floor(prior.submittedAt / 1000))) throw new Error('Could not verify that payment after the earlier request.');
  }
  if (history.some(p => p.hash !== prior.hash && p.manualPaymentFor !== prior.hash && samePayment(p, hash, match.identity, buyer))) {
    throw new Error('That transaction already belongs to another purchase.');
  }
  return { ...(prior.hash === hash ? prior : {manualPaymentFor: prior.hash}), ...match.proof, ...match.identity,
    hash, quantity: prior.quantity, submittedAt: prior.submittedAt } satisfies DmxPurchase;
}

function finalizedManualPayment(order: DmxPurchase) {
  return Boolean(order.manualPaymentFor) && finalizedPurchase(order);
}

async function selectEarlierPayment(scope: string, provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  intent: WalletIntent, original: string | undefined, prompt: EarlierPrompt | undefined, check: () => void) {
  const history = dmxPurchases(scope);
  const selections = { ...intent.earlierPayments };
  const legacy = history.filter(p => p.manualPaymentFor && !finalizedManualPayment(p));
  const choiceFor = (hash: string) => selections[hash] ?? legacy.find(p => p.manualPaymentFor === hash)?.hash;
  const editable = history.filter(p => p.requestId !== intent.id && !p.manualPaymentFor &&
    (choiceFor(p.hash) || !earlierHash(history, intent, p) && (unknownPayment(p) || dmxUnattributedRelayer(p, buyer)))).reverse();
  const prior = original ? editable.find(p => p.hash === original) : editable.find(p => !choiceFor(p.hash)) ?? editable[0];
  const target = prior?.hash ?? original ?? Object.keys(selections)[0] ?? legacy[0]?.manualPaymentFor;
  const selection = target && choiceFor(target);
  if (!target || !prompt || !prior && !selection) throw new Error('No matching editable earlier purchase was found.');
  const answer = prompt({hash: target, quantity: prior?.quantity, selection})?.trim().toLowerCase();
  if (answer === 'remove') {
    if (!selection) throw new Error('This earlier order has no provisional selection to remove.');
    check();
    for (const row of dmxPurchases(scope)) {
      if (row.manualPaymentFor === target && !finalizedManualPayment(row)) writeEthereumStorage(`${scope}:purchase:${row.hash}`, null, true);
    }
    if (selections[target]) {
      delete selections[target];
      writeEthereumStorage(intentKey(scope), { ...intent, earlierPayments: selections }, true);
    }
    return 'earlier-removed' as const;
  }
  if (!prior) throw new Error('The earlier order is unavailable. Use REMOVE to discard its provisional selection.');
  if (!txHash(answer)) throw new Error('The current request is still protected. Check the earlier payment in your wallet.');
  if (Object.entries(selections).some(([other, hash]) => other !== prior.hash && hash === answer)) {
    throw new Error('That payment would conflict with an existing order assignment.');
  }
  await earlierPayment(provider, config, buyer, history, prior, answer);
  check();
  const fresh = dmxPurchases(scope);
  const freshPrior = fresh.find(row => row.hash === prior.hash);
  if (!freshPrior) throw new Error('The earlier purchase record changed. Check the current request again.');
  finalizedEarlier(fresh, freshPrior, answer);
  const displaced = fresh.filter(p => p.manualPaymentFor === prior.hash && p.hash !== answer && !finalizedManualPayment(p));
  writeEthereumStorage(intentKey(scope), { ...intent, earlierPayments: { ...selections, [prior.hash]: answer } }, true);
  for (const row of displaced) writeEthereumStorage(`${scope}:purchase:${row.hash}`, null, true);
  return 'earlier-recorded' as const;
}

type EarlierAssignment = { original: string; selected: string; paid: DmxPurchase };

function commitEarlierPayments(scope: string, buyer: string, intent: WalletIntent, assignments: EarlierAssignment[],
  current?: { hash: string; identity: PurchaseIdentity }) {
  const saved = readDmxIntent(scope);
  const selected = Object.entries(intent.earlierPayments ?? {});
  if (saved?.id !== intent.id || Object.keys(saved.earlierPayments ?? {}).length !== selected.length ||
    selected.some(([original, hash]) => saved.earlierPayments?.[original] !== hash)) {
    throw new Error('This wallet request changed. Check the current request again.');
  }
  for (const [original, hash] of selected) {
    if (!assignments.some(assignment => assignment.original === original && assignment.selected === hash)) {
      throw new Error('An earlier selection was not reconciled. Enter EARLIER ' + original + ' to correct or REMOVE it.');
    }
  }
  const history = dmxPurchases(scope);
  const writes: DmxPurchase[] = [];
  for (const {original, selected, paid} of assignments) {
    const prior = history.find(row => row.hash === original);
    if (!prior) throw new Error('The earlier order is missing. Enter EARLIER ' + original + ' to REMOVE the selection.');
    const identity = paid.sender && paid.nonce && paid.envelopeHash ?
      { sender: paid.sender, nonce: paid.nonce, envelopeHash: paid.envelopeHash } : undefined;
    const records = [...history, ...writes];
    const committed = finalizedEarlier(records, prior, selected);
    if (!committed && prior.nonce && (prior.sender ?? buyer) === buyer && !dmxOwnsPayment(prior, selected, buyer, identity)) {
      throw new Error('The selected payment differs from the earlier wallet transaction. Enter EARLIER ' + original + ' to correct or REMOVE the selection.');
    }
    if (records.some(row => row.manualPaymentFor === original && !finalizedManualPayment(row) && row.hash !== selected)) {
      throw new Error('An earlier selection has changed. Enter EARLIER ' + original + ' to correct or REMOVE it.');
    }
    if (records.some(row => row.hash !== original && row.manualPaymentFor !== original &&
      dmxOwnsPayment(row, selected, buyer, identity))) throw new Error('That transaction already belongs to another purchase.');
    if (!committed) writes.push(paid);
  }
  if (current && [...history, ...writes].some(row => row.requestId !== intent.id &&
    samePayment(row, current.hash, current.identity, buyer))) throw new Error('That transaction already belongs to another purchase.');
  for (const paid of writes) writeEthereumStorage(`${scope}:purchase:${paid.hash}`, paid, true);
}

async function excludeEarlierPurchases(scope: string, provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  intent: WalletIntent, hash: string, match: PurchaseMatch) {
  const history = dmxPurchases(scope);
  const payments: EarlierAssignment[] = [];
  for (const original of Object.keys(intent.earlierPayments ?? {})) {
    if (!history.some(row => row.hash === original)) throw new Error('The earlier order is missing. Enter EARLIER ' + original + ' to REMOVE the selection.');
  }
  const reserved = Object.values(intent.earlierPayments ?? {});
  const resolved = new Set(history.filter(finalizedManualPayment).map(p => p.manualPaymentFor));
  const couldOverlap = (order: DmxPurchase) => match.quantities.includes(order.quantity) &&
    (order.submissionBlock === undefined || match.proof?.blockNumber === undefined || match.proof.blockNumber > order.submissionBlock) &&
    (unknownPayment(order) && (!order.sender || order.sender === match.identity.sender) ||
      dmxUnattributedRelayer(order, buyer, match.identity, hash));
  if (reserved.includes(hash)) throw new Error('That transaction is already reserved for an earlier purchase.');
  for (const prior of history) {
    if (prior.requestId === intent.id) continue;
    if (samePayment(prior, hash, match.identity, buyer)) throw new Error('That transaction already belongs to another purchase.');
    if (resolved.has(prior.hash) && !intent.earlierPayments?.[prior.hash]) continue;
    if (!couldOverlap(prior) && !intent.earlierPayments?.[prior.hash]) continue;
    const selected = earlierHash(history, intent, prior);
    const observation = await dmxPurchaseReceipt(provider, config, buyer, prior).catch(() => undefined);
    const observed = { ...prior, ...observation };
    if (samePayment(observed, hash, match.identity, buyer)) throw new Error('That transaction already belongs to another purchase.');
    const overlaps = couldOverlap(observed);
    if (!overlaps && !selected) continue;
    if (!selected) throw new Error('An earlier purchase is still unresolved. Choose Check previous mint and enter EARLIER ' + prior.hash + '.');
    const paid = await earlierPayment(provider, config, buyer, history, observed, selected);
    if (samePayment(paid, hash, match.identity, buyer)) throw new Error('Use a different confirmed payment for the current purchase.');
    if (!paid.settled || overlaps && (!match.proof?.settled || !match.proof.cardIds.length && !match.proof.failed)) {
      throw new Error('Both purchases need separate finalized outcomes. Your earlier selection is saved. Check the current mint again after finality.');
    }
    payments.push({original: prior.hash, selected, paid});
  }
  return payments;
}

export async function submitDmxPurchase({ scope, config, quantity, wallet, check, recover, recoverEarlier, recoverOnly = false }: {
  scope: string; config: DmxSaleConfig; quantity: number; wallet: () => EthereumWalletSnapshot; check: () => void;
  recover: () => string | null; recoverEarlier?: EarlierPrompt; recoverOnly?: boolean;
}): Promise<boolean | 'earlier-recorded' | 'earlier-removed'> {
  return runEthereumOperation(scope, 'DMX purchase', async () => {
    check();
    const operation = ethereumOperation(wallet, dmxNetwork);
    try {
      await operation.ensureNetwork();
      const previous = readDmxIntent(scope);
      if (previous) {
        if (dmxPurchases(scope).some(purchase => purchase.requestId === previous.id)) {
          clearIntent(scope, previous.id);
          return false;
        }
        const answer = recover()?.trim();
        if (answer === 'NOT SENT') {
          const history = dmxPurchases(scope);
          const payments: EarlierAssignment[] = [];
          for (const [original, payment] of Object.entries(previous.earlierPayments ?? {})) {
            const prior = history.find(row => row.hash === original);
            if (!prior) throw new Error('The earlier purchase record is missing. Enter EARLIER ' + original + ' and REMOVE its provisional selection.');
            finalizedEarlier(history, prior, payment);
            const paid = await earlierPayment(operation.provider, config, operation.address, history, prior, payment)
              .catch(() => { throw new Error('Could not confirm the earlier payment. Retry, or enter EARLIER ' + original + ' to correct or REMOVE it.'); });
            if (!paid.settled) throw new Error('The earlier payment is not finalized. Wait, or enter EARLIER ' + original + ' to correct or REMOVE it.');
            payments.push({original, selected: payment, paid});
          }
          operation.assertCurrent();
          check();
          commitEarlierPayments(scope, operation.address, previous, payments);
          clearIntent(scope, previous.id);
          throw new Error('Previous request cleared. Choose Mint again to start a new purchase.');
        }
        if (!answer) throw new Error(ambiguous);
        if (/^EARLIER(?:\s|$)/i.test(answer)) {
          const [, original, ...extra] = answer.split(/\s+/);
          if (extra.length || original && !txHash(original)) throw new Error('Enter EARLIER or EARLIER followed by the original transaction hash.');
          return await selectEarlierPayment(scope, operation.provider, config, operation.address, previous, original?.toLowerCase(), recoverEarlier,
            () => { operation.assertCurrent(); check(); });
        }
        const expected = { to: config.controllerAddress!, data: encodeCall('buy(uint256)', ['uint256'], [previous.quantity]),
          value: ethereumHexQuantity(BigInt(config.priceWei) * BigInt(previous.quantity)) };
        if (previous.transaction.chainId !== config.chainId || !ethereumTransactionMatchesIntent(previous.transaction, expected)) {
          throw new Error('The saved DMX purchase terms have changed.');
        }
        const hash = answer.toLowerCase();
        const match = txHash(hash) ? await purchaseMatch(operation.provider, config, operation.address, previous.quantity, hash, previous.firstBlock, previous.nonceFloor) : null;
        if (!match) {
          throw new Error('That transaction does not match the saved purchase. Check your wallet activity.');
        }
        const earlier = await excludeEarlierPurchases(scope, operation.provider, config, operation.address, previous, hash, match);
        operation.assertCurrent();
        check();
        commitEarlierPayments(scope, operation.address, previous, earlier, {hash, identity: match.identity});
        bindIntent(scope, previous, hash, operation.address, match.identity);
        return false;
      }
      if (recoverOnly) throw new Error('The previous wallet request has already been resolved.');
      const tx = dmxBuy(config, quantity);
      const [head, floor] = await Promise.all([
        operation.provider.request({ method: 'eth_blockNumber' }),
        operation.provider.request({ method: 'eth_getTransactionCount', params: [operation.address, 'latest'] }),
      ]);
      if (!quantityHex(head) || !Number.isSafeInteger(Number(BigInt(head))) || !quantityHex(floor)) {
        throw new Error('Could not record the Sepolia wallet state. Please try again.');
      }
      const intent: WalletIntent = { id: crypto.randomUUID(), quantity, submittedAt: Date.now(), firstBlock: Number(BigInt(head)),
        nonceFloor: floor, transaction: tx };
      let saved = false;
      let hash: string;
      try {
        hash = await operation.send(tx, () => {
          check();
          writeEthereumStorage(intentKey(scope), intent, true);
          saved = true;
        }, dmxPurchaseGas);
      } catch (error) {
        if (saved) {
          if (definiteEthereumSubmissionRejection(error)) clearIntent(scope, intent.id);
          else throw new Error(ambiguous, { cause: error });
        }
        throw error;
      }
      bindIntent(scope, intent, hash, operation.address);
      return true;
    } finally { operation.dispose(); }
  });
}
