import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { ethereumHexQuantity } from '../../shared/ethereum/protocol';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { dmxCancellation } from './dmxCancellation';
import { dmxPurchaseTransaction, dmxSavedUnitPrice, dmxEnvelopeHash, dmxMatchesEvent, dmxOwnsPayment, dmxPurchaseKey, dmxPurchaseReceipt,
  dmxReceiptGroups, dmxSameEnvelope, dmxUnattributedRelayer, verifyDmxPurchaseReceipt, verifyDmxNoDelivery, persistDmxReceipt,
  saveDmxPurchase, dmxPurchases, type DmxPurchase, type DmxPurchaseQuote, type DmxPaymentIdentity as PurchaseIdentity, type DmxEventEvidence } from './dmxSale';
import { readTransaction, ethereumTransactionMatchesIntent } from './recovery';
import { writeEthereumStorage } from './state';
import { afterDmxSubmission, type DmxSubmissionAnchor } from './dmxSubmissionAnchor';
import { bindIntent, clearIntent, intentKey, paymentRef, quantityHex, readDmxIntent, txHash, withDmxWallet,
  type CommitDmxJournal, type DmxWalletRequest, type WalletIntent } from './dmxPurchaseJournal';

export type DmxRecoveryAction =
  | { kind: 'resume' }
  | { kind: 'payment'; hash: string; ordinal?: number }
  | { kind: 'earlier'; original: string; hash: string; ordinal?: number }
  | { kind: 'remove'; original: string }
  | { kind: 'unsent' }
  | { kind: 'failed'; hash: string }
  | { kind: 'cancelled'; hash: string; original?: string };

export type DmxRecoveryConfirmation =
  | { kind: 'unsent' }
  | { kind: 'failed'; hash: string }
  | { kind: 'cancelled'; hash: string; verifiedOriginal?: string };

export type DmxRecoveryOutcome = 'tracking' | 'cleared' | 'earlier-recorded' | 'earlier-removed' |
  'failure-acknowledged' | 'cancellation-acknowledged';

async function constrainReturnedHash(provider: EIP1193Provider, chainId: number, scope: string, original: string,
  hash: string, identity: PurchaseIdentity, finalized: boolean) {
  if (original === hash) return;
  const mismatch = 'Use the transaction hash returned by your wallet or its verified, finalized fee replacement.';
  if (!finalized) throw new Error(mismatch);
  for (const row of dmxPurchases(scope)) {
    const envelopeHash = row.hash === original ? row.envelopeHash : row.replacementHash === original ? row.replacementEnvelopeHash : undefined;
    if (envelopeHash && row.sender && row.nonce) {
      if (dmxSameEnvelope({...row, envelopeHash}, identity)) return;
      throw new Error(mismatch);
    }
  }
  const tx = await readTransaction(provider, original, chainId);
  if (tx && dmxSameEnvelope({sender: tx.from, nonce: tx.nonce, envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value)}, identity)) return;
  throw new Error(mismatch);
}

async function plausibleFailedExecutor(provider: EIP1193Provider, buyer: string, target: string,
  receipt: unknown, height: number, blockHash: string): Promise<boolean> {
  const logs = receipt && typeof receipt === 'object' && 'logs' in receipt && Array.isArray(receipt.logs) ? receipt.logs : [];
  const emitted = (address: string) => logs.some(log => log && typeof log.address === 'string' && log.address.toLowerCase() === address);
  if (emitted(buyer) || emitted(target)) return true;
  const tag = ethereumHexQuantity(height);
  const code = await provider.request({method: 'eth_getCode', params: [target, tag]}).catch(() => null);
  if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code)) return false;
  const block = await provider.request({method: 'eth_getBlockByNumber', params: [tag, false]});
  return !!block && typeof block === 'object' && 'hash' in block && txHash(block.hash) && block.hash.toLowerCase() === blockHash;
}

async function purchaseMatch(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  order: DmxPurchaseQuote, hash: string,
  anchor?: DmxSubmissionAnchor, ordinal?: number, failureHistory?: DmxPurchase[]) {
  const {quantity} = order;
  const acknowledgeFailure = failureHistory !== undefined;
  const expected = dmxPurchaseTransaction(config, order);
  const tx = await readTransaction(provider, hash, config.chainId);
  if (!tx) throw new Error('The transaction is not visible yet. Check the hash and try again.');
  const identity: PurchaseIdentity = { sender: tx.from, nonce: tx.nonce, envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value) };
  const direct = tx.from === buyer && ethereumTransactionMatchesIntent(tx, expected);
  if (tx.to === expected.to.toLowerCase() && !direct) return null;
  const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
  if (receipt === null) {
    if (ordinal || acknowledgeFailure || !direct || anchor?.nonceFloor !== undefined && BigInt(tx.nonce) < BigInt(anchor.nonceFloor)) return null;
    return { identity, quantities: [quantity], proof: undefined };
  }
  const groups = dmxReceiptGroups(config, buyer, receipt);
  const matching = config.v3 ? dmxReceiptGroups(config, buyer, receipt, order) : groups;
  if (!acknowledgeFailure && !ordinal && matching && matching.filter(group => group.length === quantity).length > 1) {
    throw new Error('This transaction contains several matching purchases. Enter the purchase number for your wallet in receipt order, starting at 1.');
  }
  const proof = acknowledgeFailure ? await verifyDmxNoDelivery(provider, config, buyer, order, hash, receipt, direct ? undefined : failureHistory)
    : await verifyDmxPurchaseReceipt(provider, config, buyer, order, hash, receipt, direct, ordinal);
  if (proof?.blockNumber === undefined || !proof.blockHash ||
    !(proof.cardIds.length === quantity || proof.failed && (direct || acknowledgeFailure))) return null;
  if (anchor && !await afterDmxSubmission(provider, anchor, {blockNumber: proof.blockNumber, blockHash: proof.blockHash,
    settled: proof.settled, sender: tx.from, buyer, nonce: tx.nonce})) return null;
  if (acknowledgeFailure && !direct && !await plausibleFailedExecutor(provider, buyer, tx.to, receipt, proof.blockNumber, proof.blockHash)) return null;
  if (ordinal && !proof.settled) throw new Error('Wait for the selected purchase event to finalize before assigning it.');
  if (groups && proof.settled && proof.eventOrdinal) {
    identity.delivery = {blockHash: proof.blockHash, blockNumber: proof.blockNumber, ordinal: proof.eventOrdinal, groups,
      ...(config.v3 && {order})};
  }
  return {identity, quantities: proof.failed ? [quantity] : groups!.map(group => group.length), proof, purchase: direct ? tx : null, receipt};
}

type PurchaseMatch = NonNullable<Awaited<ReturnType<typeof purchaseMatch>>>;
function unknownPayment(order: DmxPurchase) {
  return !order.consumedBy && !order.nonce && !order.replacementHash && !(order.settled && order.blockHash);
}

function earlierHash(history: DmxPurchase[], intent: WalletIntent, order: DmxPurchase) {
  const companion = history.find(p => p.manualPaymentFor === order.hash);
  return intent.earlierPayments?.[order.hash] ?? (companion ? dmxPurchaseKey(companion) : undefined);
}

function finalizedPurchase(order: DmxPurchase) {
  return Boolean(order.settled && order.blockHash && !order.consumedBy && (order.cardIds.length === order.quantity || order.failed));
}

function finalizedEarlier(history: DmxPurchase[], prior: DmxPurchase, selection: string, evidence?: DmxEventEvidence) {
  const linked = [prior, ...history.filter(row => row.manualPaymentFor === prior.hash)].filter(finalizedPurchase);
  const matches = linked.map(row => matchesRecordedSelection(row, selection, evidence));
  if (matches.includes(false) || evidence && matches.includes(undefined)) {
    throw new Error('A different finalized payment is already assigned to this earlier purchase. Choose Earlier purchase for ' + prior.hash + ' to correct or remove the selection.');
  }
  return matches.includes(undefined) ? undefined : linked[0];
}

function matchesRecordedSelection(row: DmxPurchase, selection: string, evidence?: DmxEventEvidence) {
  const ref = paymentRef(selection)!;
  return dmxMatchesEvent(row, ref.hash, ref.ordinal, evidence);
}

function originalOrder(hash: string, history: DmxPurchase[]) {
  return history.find(row => row.hash === hash && !row.manualPaymentFor && !row.journalEvent) ??
    history.find(row => row.hash === hash && !row.manualPaymentFor);
}

async function earlierPayment(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string, history: DmxPurchase[],
  prior: DmxPurchase, selection: string, knownGroups?: DmxEventEvidence) {
  const {hash, ordinal} = paymentRef(selection)!;
  const committed = finalizedEarlier(history, prior, selection, knownGroups);
  if (committed) return {paid: committed, evidence: knownGroups};
  const anchor = hash !== prior.hash && prior.submissionBlock !== undefined
    ? {firstBlock: prior.submissionBlock, firstBlockHash: prior.submissionBlockHash, nonceFloor: prior.submissionNonceFloor} : undefined;
  const match = await purchaseMatch(provider, config, buyer, prior, hash, anchor, ordinal);
  if (!match?.proof?.blockHash || match.proof.cardIds.length !== prior.quantity && !match.proof.failed) {
    throw new Error('Enter a confirmed card delivery or a failed direct purchase from this wallet for the earlier quantity.');
  }
  if (hash !== prior.hash && prior.submissionBlock === undefined) {
    const block = await provider.request({ method: 'eth_getBlockByHash', params: [match.proof.blockHash, false] });
    if (!block || typeof block !== 'object' || !('timestamp' in block) || !quantityHex(block.timestamp) ||
      BigInt(block.timestamp) < BigInt(Math.floor(prior.submittedAt / 1000))) throw new Error('Could not verify that payment after the earlier request.');
  }
  if (history.some(p => dmxPurchaseKey(p) !== dmxPurchaseKey(prior) && p.manualPaymentFor !== prior.hash && dmxOwnsPayment(p, hash, buyer, match.identity))) {
    throw new Error('That transaction already belongs to another purchase.');
  }
  const {delivery, ...identity} = match.identity;
  const evidence = delivery ?? {blockHash: match.proof.blockHash, cardIds: match.proof.cardIds};
  const confirmed = finalizedEarlier(history, prior, selection, evidence);
  if (confirmed) return {paid: confirmed, evidence};
  if ([prior, ...history.filter(row => row.manualPaymentFor === prior.hash)].some(finalizedPurchase)) {
    throw new Error('Could not match the stored finalized purchase to this receipt event.');
  }
  const replacement = prior.hash !== hash && !prior.consumedBy && dmxSameEnvelope(prior, identity);
  const sameOrder = prior.hash === hash || replacement;
  const paid: DmxPurchase = { ...(sameOrder ? prior : {manualPaymentFor: prior.hash}), ...match.proof, ...identity,
    ...(prior.transaction && {transaction: prior.transaction}), ...(prior.discount && {discount: prior.discount}),
    ...(replacement ? {replacementHash: hash, replacementEnvelopeHash: identity.envelopeHash} : {}),
    ...(!sameOrder && delivery ? {journalEvent: delivery.ordinal} : {}),
    hash: sameOrder ? prior.hash : hash, quantity: prior.quantity, unitPriceWei: dmxSavedUnitPrice(prior), submittedAt: prior.submittedAt };
  return {paid, evidence};
}

function finalizedManualPayment(order: DmxPurchase) {
  return Boolean(order.manualPaymentFor) && finalizedPurchase(order);
}

function earlierOrders(history: DmxPurchase[], intent: WalletIntent, buyer: string) {
  const choices = new Map<string, {hash: string; quantity?: number; selection?: string}>();
  for (const [hash, selection] of Object.entries(intent.earlierPayments ?? {})) choices.set(hash, {hash, selection});
  const companions = new Set<string>();
  for (const row of history) {
    if (row.manualPaymentFor) companions.add(row.manualPaymentFor);
    if (row.manualPaymentFor && !finalizedManualPayment(row) && !choices.has(row.manualPaymentFor)) {
      choices.set(row.manualPaymentFor, {hash: row.manualPaymentFor, selection: dmxPurchaseKey(row)});
    }
  }
  for (const row of history) {
    if (row.requestId === intent.id || row.manualPaymentFor) continue;
    const selection = choices.get(row.hash)?.selection;
    const unresolved = !companions.has(row.hash) && (unknownPayment(row) || dmxUnattributedRelayer(row, buyer));
    const duplicate = !row.journalEvent && !row.settled && row.quantity === intent.quantity;
    if (selection || unresolved || duplicate) {
      if (!row.journalEvent || !choices.get(row.hash)?.quantity) choices.set(row.hash, {hash: row.hash, quantity: row.quantity, selection});
    }
  }
  return [...choices.values()];
}

export function dmxRecoveryRequest(scope: string, buyer: string) {
  const intent = readDmxIntent(scope);
  if (!intent) throw new Error('The previous wallet request has already been resolved.');
  const history = dmxPurchases(scope);
  const tracked = history.find(purchase => purchase.requestId === intent.id);
  return { intent, tracked, earlier: tracked ? [] : earlierOrders(history, intent, buyer) };
}

async function selectEarlierPayment(scope: string, provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  intent: WalletIntent, action: Extract<DmxRecoveryAction, {kind: 'earlier' | 'remove'}>, commit: CommitDmxJournal) {
  const history = dmxPurchases(scope);
  const selections = { ...intent.earlierPayments };
  const eventBlocks = { ...intent.earlierEventBlocks };
  const target = action.original;
  const choice = earlierOrders(history, intent, buyer).find(order => order.hash === target);
  if (!choice) throw new Error('No matching editable earlier purchase was found.');
  if (action.kind === 'remove') {
    if (!choice.selection) throw new Error('This earlier order has no provisional selection to remove.');
    await commit(() => {
      assertIntent(scope, intent);
      for (const row of dmxPurchases(scope)) {
        if (row.manualPaymentFor === target && !finalizedManualPayment(row)) saveDmxPurchase(scope, dmxPurchaseKey(row), null, true);
      }
      if (selections[target]) {
        delete selections[target];
        delete eventBlocks[target];
        writeEthereumStorage(intentKey(scope), { ...intent, earlierPayments: selections, earlierEventBlocks: eventBlocks }, true);
      }
    });
    return 'earlier-removed' as const;
  }
  const prior = originalOrder(target, history);
  if (!prior) throw new Error('The earlier order is unavailable. Remove its provisional selection.');
  const hash = action.hash.toLowerCase();
  const payment = action.ordinal === undefined ? hash : hash + '#' + action.ordinal;
  const verified = await earlierPayment(provider, config, buyer, history, prior, payment);
  const selectionToSave = verified.paid.eventOrdinal ? `${verified.paid.replacementHash ?? verified.paid.hash}#${verified.paid.eventOrdinal}` : payment;
  if (paymentRef(selectionToSave)?.ordinal && verified.paid.blockHash) eventBlocks[prior.hash] = verified.paid.blockHash;
  else delete eventBlocks[prior.hash];
  if (Object.entries(selections).some(([other, ref]) => other !== prior.hash && ref === selectionToSave)) {
    throw new Error('That payment would conflict with an existing order assignment.');
  }
  await commit(() => {
    assertIntent(scope, intent);
    const fresh = dmxPurchases(scope);
    const freshPrior = originalOrder(prior.hash, fresh);
    if (!freshPrior) throw new Error('The earlier purchase record changed. Check the current request again.');
    finalizedEarlier(fresh, freshPrior, payment, verified.evidence);
    const displaced = fresh.filter(p => p.manualPaymentFor === prior.hash && !matchesRecordedSelection(p, selectionToSave, verified.evidence) && !finalizedManualPayment(p));
    writeEthereumStorage(intentKey(scope), { ...intent, earlierPayments: { ...selections, [prior.hash]: selectionToSave }, earlierEventBlocks: eventBlocks }, true);
    for (const row of displaced) saveDmxPurchase(scope, dmxPurchaseKey(row), null, true);
  });
  return 'earlier-recorded' as const;
}

type EarlierAssignment = { original: string; originalBlock?: string; observed: DmxPurchase; selected: string; paid: DmxPurchase; evidence?: DmxEventEvidence };

function checkMinedOriginal(original: DmxPurchase, selected: string, evidence?: DmxEventEvidence) {
  if (!original.settled && original.blockHash && !original.consumedBy &&
    (original.cardIds.length === original.quantity || original.failed) && !matchesRecordedSelection(original, selected, evidence)) {
    throw new Error('The original earlier purchase has a different mined outcome. Wait for finality or a reorganization before assigning another payment.');
  }
}

function assertIntent(scope: string, intent: WalletIntent) {
  const saved = readDmxIntent(scope);
  const selected = Object.entries(intent.earlierPayments ?? {});
  if (JSON.stringify(saved) !== JSON.stringify(intent)) {
    throw new Error('This wallet request changed. Check the current request again.');
  }
  return selected;
}

function commitEarlierPayments(scope: string, buyer: string, intent: WalletIntent, assignments: EarlierAssignment[],
  current?: { hash: string; identity: PurchaseIdentity }) {
  const selected = assertIntent(scope, intent);
  for (const [original, hash] of selected) {
    if (!assignments.some(assignment => assignment.original === original && assignment.selected === hash)) {
      throw new Error('An earlier selection was not reconciled. Choose Earlier purchase for ' + original + ' to correct or remove it.');
    }
  }
  const history = dmxPurchases(scope);
  const writes: DmxPurchase[] = [];
  for (const {original, originalBlock, observed, selected, paid, evidence} of assignments) {
    const prior = originalOrder(original, history);
    if (!prior) throw new Error('The earlier order is missing. Choose Earlier purchase for ' + original + ' to remove the selection.');
    const ref = paymentRef(selected)!;
    const envelope = paid.replacementHash === ref.hash ? paid.replacementEnvelopeHash : paid.envelopeHash;
    const identity = envelope && paid.nonce ? { sender: paid.sender ?? buyer, nonce: paid.nonce, envelopeHash: envelope } : undefined;
    const event = paid.blockHash && paid.cardIds.length ? {blockHash: paid.blockHash, cardIds: paid.cardIds, ordinal: ref.ordinal ?? paid.eventOrdinal} : undefined;
    const records = [...history, ...writes];
    const committed = finalizedEarlier(records, prior, selected, evidence);
    if (prior.blockHash !== originalBlock) checkMinedOriginal(prior, selected, evidence);
    finalizedEarlier(records, observed, selected, evidence);
    if (!committed && [prior, observed].some(known => known.nonce && (known.sender ?? buyer) === buyer &&
      !dmxOwnsPayment(known, ref.hash, buyer, identity))) {
      throw new Error('The selected payment differs from the earlier wallet transaction. Choose Earlier purchase for ' + original + ' to correct or remove the selection.');
    }
    if (records.some(row => row.manualPaymentFor === original && !finalizedManualPayment(row) && !matchesRecordedSelection(row, selected, evidence))) {
      throw new Error('An earlier selection has changed. Choose Earlier purchase for ' + original + ' to correct or remove it.');
    }
    if (records.some(row => dmxPurchaseKey(row) !== dmxPurchaseKey(prior) && row.manualPaymentFor !== original &&
      dmxOwnsPayment(row, ref.hash, buyer, identity, event))) throw new Error('That transaction already belongs to another purchase.');
    if (!committed) writes.push(paid);
  }
  const latest = new Map(history.map(row => [dmxPurchaseKey(row), row]));
  for (const row of writes) latest.set(dmxPurchaseKey(row), row);
  if (current && [...latest.values()].some(row => row.requestId !== intent.id &&
    dmxOwnsPayment(row, current.hash, buyer, current.identity))) throw new Error('That transaction already belongs to another purchase.');
  for (const paid of writes) persistDmxReceipt(scope, history.find(row => dmxPurchaseKey(row) === dmxPurchaseKey(paid)), paid, true);
}

async function reconcileEarlierPayments(scope: string, provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  intent: WalletIntent, current?: {hash: string; match: PurchaseMatch}) {
  const history = dmxPurchases(scope);
  const payments: EarlierAssignment[] = [];
  for (const original of Object.keys(intent.earlierPayments ?? {})) {
    if (!originalOrder(original, history)) throw new Error('The earlier order is missing. Choose Earlier purchase for ' + original + ' to remove the selection.');
  }
  const resolved = new Set(history.filter(finalizedManualPayment).map(p => p.manualPaymentFor));
  const matchesTerms = (prior: DmxPurchase) => {
    if (!config.v3 || !current?.match.proof?.settled || !prior.transaction) return true;
    const {purchase, receipt, proof} = current.match;
    const earlier = dmxPurchaseTransaction(config, prior);
    if (purchase) return ethereumTransactionMatchesIntent(purchase, earlier);
    return proof.failed || dmxReceiptGroups(config, buyer, receipt, prior)?.some(ids => ids.length === prior.quantity) !== false;
  };
  const couldOverlap = (order: DmxPurchase) => !!current && current.match.quantities.includes(order.quantity) &&
    (order.submissionBlock === undefined || current.match.proof?.blockNumber === undefined || current.match.proof.blockNumber > order.submissionBlock ||
      current.match.proof.blockNumber === order.submissionBlock && !!order.submissionBlockHash && current.match.proof.blockHash !== order.submissionBlockHash) &&
    (unknownPayment(order) && (!order.sender || order.sender === current.match.identity.sender) ||
      dmxUnattributedRelayer(order, buyer, current.match.identity, current.hash)) && matchesTerms(order);
  if (current && !current.match.identity.delivery && Object.values(intent.earlierPayments ?? {}).some(ref => paymentRef(ref)?.hash === current.hash)) {
    throw new Error('That transaction is already reserved for an earlier purchase.');
  }
  for (const prior of history) {
    if (prior.requestId === intent.id) continue;
    const explicit = originalOrder(prior.hash, history) === prior ? intent.earlierPayments?.[prior.hash] : undefined;
    const groups = current?.match.identity.delivery;
    const ref = explicit && paymentRef(explicit);
    const sameReceipt = !!current && ref && ref.hash === current.hash && groups ? groups : undefined;
    const sharesSelection = (row: DmxPurchase) => sameReceipt && current && (row.hash === current.hash ||
      row.replacementHash === current.hash || dmxSameEnvelope(row, current.match.identity));
    const selectingGroupOnOriginal = sharesSelection(prior);
    if (current && !selectingGroupOnOriginal && dmxOwnsPayment(prior, current.hash, buyer, current.match.identity)) throw new Error('That transaction already belongs to another purchase.');
    if (!explicit && (resolved.has(prior.hash) || !couldOverlap(prior))) continue;
    const selected = explicit ?? (prior.journalEvent ? undefined : earlierHash(history, intent, prior));
    if (selected) finalizedEarlier(history, prior, selected, sameReceipt);
    const finalizedOriginal = selected && !prior.manualPaymentFor && finalizedPurchase(prior) && matchesRecordedSelection(prior, selected, sameReceipt);
    const observation = finalizedOriginal || selectingGroupOnOriginal ? prior : await dmxPurchaseReceipt(provider, config, buyer, prior);
    if (!observation) {
      const next = selected ? ' to correct or remove its selection.' : ' to identify its payment.';
      throw new Error('The original earlier purchase could not be verified. Retry, or choose Earlier purchase for ' + prior.hash + next);
    }
    const observed = { ...prior, ...observation };
    if (current && !sharesSelection(observed) && dmxOwnsPayment(observed, current.hash, buyer, current.match.identity)) throw new Error('That transaction already belongs to another purchase.');
    const overlaps = couldOverlap(observed);
    if (!overlaps && !selected) continue;
    if (!selected) throw new Error('An earlier purchase is still unresolved. Choose Earlier purchase for ' + prior.hash + '.');
    checkMinedOriginal(observed, selected, sameReceipt);
    finalizedEarlier(history, observed, selected, sameReceipt);
    const {paid, evidence} = await earlierPayment(provider, config, buyer, history, observed, selected, sameReceipt)
      .catch(() => { throw new Error('Could not confirm the earlier payment. Retry, or choose Earlier purchase for ' + prior.hash + ' to correct or remove it.'); });
    if (explicit && intent.earlierEventBlocks?.[prior.hash] && intent.earlierEventBlocks[prior.hash] !== paid.blockHash) {
      throw new Error('The earlier purchase event moved to another block. Select its event again in Earlier purchase.');
    }
    if (current && dmxOwnsPayment(paid, current.hash, buyer, current.match.identity)) throw new Error('That payment is already reserved for an earlier purchase. Use a different purchase event.');
    if (!paid.settled || overlaps && !current?.match.proof?.settled) {
      throw new Error('Both purchases need separate finalized outcomes. The earlier payment is not finalized or the current purchase is pending. Wait, or choose Earlier purchase for ' + prior.hash + ' to correct or remove it.');
    }
    payments.push({original: prior.hash, originalBlock: prior.blockHash, observed, selected, paid, evidence});
  }
  return payments;
}

export function recoverDmxPurchase(request: DmxWalletRequest & {
  intent: WalletIntent;
  action: DmxRecoveryAction;
  confirmation?: DmxRecoveryConfirmation;
  signal?: AbortSignal;
}): Promise<DmxRecoveryOutcome | DmxRecoveryConfirmation> {
  const {scope, config, intent, action, confirmation} = request;
  return withDmxWallet(request, async ({provider, address: buyer}, commit) => {
    assertIntent(scope, intent);
    if (dmxPurchases(scope).some(purchase => purchase.requestId === intent.id)) {
      await commit(() => {
        assertIntent(scope, intent);
        clearIntent(scope, intent.id);
      });
      return 'tracking';
    }
    if (action.kind === 'resume') throw new Error('The recorded payment changed. Check your previous mint again.');
    if ('hash' in action && !txHash(action.hash)) throw new Error('Enter a valid transaction hash.');
    if ('ordinal' in action && action.ordinal !== undefined &&
      (!Number.isSafeInteger(action.ordinal) || action.ordinal < 1 || action.ordinal > 999999)) {
      throw new Error('Enter a whole purchase number starting at 1.');
    }
    if (action.kind === 'earlier' || action.kind === 'remove') {
      return selectEarlierPayment(scope, provider, config, buyer, intent, action, commit);
    }
    if (action.kind === 'unsent') {
      if (intent.walletHash) throw new Error('Your wallet returned ' + intent.walletHash + '. Check that transaction before starting another mint.');
      if (confirmation?.kind !== 'unsent') return {kind: 'unsent'};
      const earlier = await reconcileEarlierPayments(scope, provider, config, buyer, intent);
      await commit(() => {
        commitEarlierPayments(scope, buyer, intent, earlier);
        clearIntent(scope, intent.id);
      });
      return 'cleared';
    }
    if (action.kind === 'cancelled') {
      if (intent.walletHash && action.original && action.original.toLowerCase() !== intent.walletHash) {
        throw new Error('The original purchase must be the hash returned by your wallet.');
      }
      const canceled = await dmxCancellation(provider, config, buyer, intent, action.hash, intent.walletHash ?? action.original);
      if (intent.walletHash && canceled.verifiedOriginal !== intent.walletHash) {
        throw new Error('The cancellation could not be linked to the original transaction returned by your wallet.');
      }
      const current = {hash: canceled.hash, match: canceled.match};
      const ensureUnassigned = () => {
        const reserved = Object.values(intent.earlierPayments ?? {}).map(value => value.split('#')[0]);
        const history = dmxPurchases(scope);
        for (const hash of [canceled.hash, canceled.original]) {
          if (hash && (reserved.includes(hash) || history.some(p => p.requestId !== intent.id &&
            (p.hash === hash || p.walletHash === hash || p.replacementHash === hash || p.consumedBy === hash)))) throw new Error('That transaction already belongs to an earlier purchase.');
        }
      };
      ensureUnassigned();
      const earlier = await reconcileEarlierPayments(scope, provider, config, buyer, intent, current);
      if (confirmation?.kind !== 'cancelled' || confirmation.hash !== canceled.hash ||
        confirmation.verifiedOriginal !== canceled.verifiedOriginal) {
        return {kind: 'cancelled', hash: canceled.hash, verifiedOriginal: canceled.verifiedOriginal};
      }
      await commit(() => {
        ensureUnassigned();
        commitEarlierPayments(scope, buyer, intent, earlier, {hash: canceled.hash, identity: canceled.match.identity});
        clearIntent(scope, intent.id);
      });
      return 'cancellation-acknowledged';
    }
    const failure = action.kind === 'failed';
    if (!intent.transaction && !failure) throw new Error('The saved DMX purchase terms are missing. Check the request in your wallet.');
    const hash = action.hash.toLowerCase();
    const match = await purchaseMatch(provider, config, buyer, intent, hash, intent,
      failure ? undefined : action.ordinal, failure ? dmxPurchases(scope) : undefined);
    if (!match) throw new Error(failure ? 'Could not verify a finalized transaction with no card delivery. Keep checking your wallet.'
      : 'That transaction does not match the saved purchase. Check your wallet activity.');
    if (intent.walletHash) await constrainReturnedHash(provider, config.chainId, scope, intent.walletHash, hash, match.identity, match.proof?.settled === true);
    const sharedFailure = config.v3 && match.proof?.failed && !match.purchase && intent.walletHash;
    const earlier = await reconcileEarlierPayments(scope, provider, config, buyer, intent, sharedFailure ? undefined : {hash, match});
    if (failure && (confirmation?.kind !== 'failed' || confirmation.hash !== hash)) return {kind: 'failed', hash};
    await commit(() => {
      commitEarlierPayments(scope, buyer, intent, earlier, sharedFailure ? undefined : {hash, identity: match.identity});
      if (failure) clearIntent(scope, intent.id);
      else bindIntent(scope, intent, hash, buyer, match.identity);
    });
    return failure ? 'failure-acknowledged' : 'tracking';
  }, {signal: request.signal, allowSwitch: !confirmation});
}
