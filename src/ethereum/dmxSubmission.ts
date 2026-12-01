import { dmxCancellation } from './dmxCancellation';
import type { DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { DMX_SALE_MAX_QUANTITY } from '../../shared/ethereum/dmxSale';
import { encodeCall } from '../../shared/ethereum/abi';
import { ethereumHexQuantity } from '../../shared/ethereum/protocol';
import type { EIP1193Provider } from '../wallet/injectedEthereumProviders';
import { definiteEthereumSubmissionRejection } from './dropOperations';
import { dmxBuy, dmxEnvelopeHash, dmxNetwork, dmxPurchaseGas, dmxMatchesEvent, dmxOwnsPayment, dmxPurchaseKey, dmxPurchaseReceipt, dmxReceiptGroups, dmxSameEnvelope, dmxUnattributedRelayer, verifyDmxPurchaseReceipt, verifyDmxNoDelivery, persistDmxReceipt, saveDmxPurchase, dmxPurchases, type DmxPurchase, type DmxPaymentIdentity, type DmxEventEvidence } from './dmxSale';
import { readTransaction, ethereumTransactionMatchesIntent } from './recovery';
import { readEthereumStorage, runEthereumOperation, subscribeEthereumStorage, withDmxJournalLock, writeEthereumStorage } from './state';
import { afterDmxSubmission, captureDmxSubmissionAnchor, type DmxSubmissionAnchor } from './dmxSubmissionAnchor';
import { ethereumOperation, type EthereumTransaction, type EthereumWalletSnapshot } from './wallet';

type WalletIntent = DmxSubmissionAnchor & {
  id: string; submittedAt: number; quantity: number; firstBlock: number; nonceFloor: string; transaction?: EthereumTransaction;
  earlierPayments?: Record<string, string>;
  earlierEventBlocks?: Record<string, string>;
  walletHash?: string;
};
const intentKey = (scope: string) => `${scope}:purchase:wallet-intent`;
export function subscribeDmxIntent(scope: string | null, listener: () => void) {
  return scope ? subscribeEthereumStorage(intentKey(scope), listener) : () => {};
}
export const hasDmxIntent = (scope: string | null) => Boolean(scope && readEthereumStorage(intentKey(scope)));
const txHash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
function paymentRef(value: string) {
  const match = /^(0x[0-9a-f]{64})(?:#([1-9][0-9]{0,5}))?$/i.exec(value);
  return match ? {hash: match[1].toLowerCase(), ordinal: match[2] ? Number(match[2]) : undefined} : null;
}
const quantityHex = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value);
const ambiguous = 'Your wallet did not confirm whether it submitted this purchase. Check your wallet activity before minting again.';

function readDmxIntent(scope: string): WalletIntent | null {
  const value = readEthereumStorage<WalletIntent>(intentKey(scope));
  if (!value) return null;
  if (typeof value.id !== 'string' || value.walletHash !== undefined && !txHash(value.walletHash) ||
    !Number.isSafeInteger(value.firstBlock) || value.firstBlock < 0 ||
    !Number.isSafeInteger(value.submittedAt) || !quantityHex(value.nonceFloor) || !Number.isInteger(value.quantity) ||
    (value.firstBlockHash !== undefined && !txHash(value.firstBlockHash)) || value.quantity < 1 || value.quantity > DMX_SALE_MAX_QUANTITY ||
    value.earlierEventBlocks !== undefined && (!value.earlierEventBlocks || typeof value.earlierEventBlocks !== 'object' ||
      Array.isArray(value.earlierEventBlocks) || !Object.entries(value.earlierEventBlocks).every(([key, block]) => txHash(key) && txHash(block) &&
        value.earlierPayments && typeof value.earlierPayments[key] === 'string' && !!paymentRef(value.earlierPayments[key])?.ordinal)) ||
    value.earlierPayments !== undefined && (!value.earlierPayments || typeof value.earlierPayments !== 'object' || Array.isArray(value.earlierPayments) ||
      !Object.entries(value.earlierPayments).every(([original, payment]) => txHash(original) && typeof payment === 'string' && paymentRef(payment)))) throw new Error('Your saved DMX wallet request is unreadable. Check wallet activity before trying again.');
  return value;
}

function clearIntent(scope: string, id: string) {
  if (readDmxIntent(scope)?.id === id) writeEthereumStorage(intentKey(scope), null, true);
}

type PurchaseIdentity = DmxPaymentIdentity;

function bindIntent(scope: string, intent: WalletIntent, hash: string, buyer: string, identity?: PurchaseIdentity) {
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
    const purchase: DmxPurchase = { hash, quantity: intent.quantity, submittedAt: intent.submittedAt,
      cardIds: delivery ? delivery.groups[delivery.ordinal - 1] : [], settled: !!delivery,
      requestId: intent.id, submissionBlock: intent.firstBlock, submissionBlockHash: intent.firstBlockHash, submissionNonceFloor: intent.nonceFloor,
      ...(intent.walletHash && intent.walletHash !== hash ? {walletHash: intent.walletHash} : {}),
      ...(identity ? {nonce: identity.nonce, sender: identity.sender, envelopeHash: identity.envelopeHash} : {}),
      ...(delivery ? {eventOrdinal: delivery.ordinal, journalEvent: delivery.ordinal, blockHash: delivery.blockHash, blockNumber: delivery.blockNumber} : {}) };
    persistDmxReceipt(scope, undefined, purchase, true);
  }
  clearIntent(scope, intent.id);
}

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

async function purchaseMatch(provider: EIP1193Provider, config: DmxSaleConfig, buyer: string, quantity: number,
  hash: string, anchor?: DmxSubmissionAnchor, acknowledgeFailure = false, ordinal?: number) {
  const expected = { to: config.controllerAddress!, data: encodeCall('buy(uint256)', ['uint256'], [quantity]),
    value: ethereumHexQuantity(BigInt(config.priceWei) * BigInt(quantity)) };
  const tx = await readTransaction(provider, hash, config.chainId);
  if (!tx) throw new Error('The transaction is not visible yet. Check the hash and try again.');
  const identity: PurchaseIdentity = { sender: tx.from, nonce: tx.nonce, envelopeHash: dmxEnvelopeHash(tx.to, tx.data, tx.value) };
  const direct = tx.from === buyer && ethereumTransactionMatchesIntent(tx, expected);
  if (acknowledgeFailure && tx.to === expected.to.toLowerCase() && !direct) return null;
  const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
  if (receipt === null) {
    if (ordinal || acknowledgeFailure || !direct || anchor?.nonceFloor !== undefined && BigInt(tx.nonce) < BigInt(anchor.nonceFloor)) return null;
    return { identity, quantities: [quantity], proof: undefined };
  }
  const groups = dmxReceiptGroups(config, buyer, receipt);
  if (!acknowledgeFailure && !ordinal && groups && groups.filter(group => group.length === quantity).length > 1) {
    throw new Error('This transaction contains several matching purchases. Enter its hash followed by #N, the purchase number for your wallet in receipt order.');
  }
  const proof = acknowledgeFailure ? await verifyDmxNoDelivery(provider, config, buyer, quantity, hash, receipt)
    : await verifyDmxPurchaseReceipt(provider, config, buyer, quantity, hash, receipt, direct, ordinal);
  if (proof?.blockNumber === undefined || !proof.blockHash ||
    !(proof.cardIds.length === quantity || proof.failed && (direct || acknowledgeFailure))) return null;
  if (anchor && !await afterDmxSubmission(provider, anchor, {blockNumber: proof.blockNumber, blockHash: proof.blockHash,
    settled: proof.settled, sender: tx.from, buyer, nonce: tx.nonce})) return null;
  if (acknowledgeFailure && !direct && !await plausibleFailedExecutor(provider, buyer, tx.to, receipt, proof.blockNumber, proof.blockHash)) return null;
  if (ordinal && !proof.settled) throw new Error('Wait for the selected purchase event to finalize before assigning it.');
  if (groups && groups.length > 1 && proof.settled && proof.eventOrdinal) {
    identity.delivery = {blockHash: proof.blockHash, blockNumber: proof.blockNumber, ordinal: proof.eventOrdinal, groups};
  }
  return { identity, quantities: proof.failed ? [quantity] : groups!.map(group => group.length), proof };
}

type PurchaseMatch = NonNullable<Awaited<ReturnType<typeof purchaseMatch>>>;
type Commit = <T>(change: () => T) => Promise<T>;
type EarlierPrompt = (order: {hash: string; quantity?: number; selection?: string}) => string | null;

function unknownPayment(order: DmxPurchase) {
  return !order.consumedBy && !order.nonce && !order.replacementHash && !(order.settled && order.blockHash);
}

function samePayment(order: DmxPurchase, hash: string, identity: PurchaseIdentity, buyer: string) {
  return dmxOwnsPayment(order, hash, buyer, identity);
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
    throw new Error('A different finalized payment is already assigned to this earlier purchase. Enter EARLIER ' + prior.hash + ' to correct or REMOVE the selection.');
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
  const match = await purchaseMatch(provider, config, buyer, prior.quantity, hash, anchor, false, ordinal);
  if (!match?.proof?.blockHash || match.proof.cardIds.length !== prior.quantity && !match.proof.failed) {
    throw new Error('Enter a confirmed card delivery or a failed direct purchase from this wallet for the earlier quantity.');
  }
  if (hash !== prior.hash && prior.submissionBlock === undefined) {
    const block = await provider.request({ method: 'eth_getBlockByHash', params: [match.proof.blockHash, false] });
    if (!block || typeof block !== 'object' || !('timestamp' in block) || !quantityHex(block.timestamp) ||
      BigInt(block.timestamp) < BigInt(Math.floor(prior.submittedAt / 1000))) throw new Error('Could not verify that payment after the earlier request.');
  }
  if (history.some(p => dmxPurchaseKey(p) !== dmxPurchaseKey(prior) && p.manualPaymentFor !== prior.hash && samePayment(p, hash, match.identity, buyer))) {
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
    ...(replacement ? {replacementHash: hash, replacementEnvelopeHash: identity.envelopeHash} : {}),
    ...(!sameOrder && delivery ? {journalEvent: delivery.ordinal} : {}),
    hash: sameOrder ? prior.hash : hash, quantity: prior.quantity, submittedAt: prior.submittedAt };
  return {paid, evidence};
}

function finalizedManualPayment(order: DmxPurchase) {
  return Boolean(order.manualPaymentFor) && finalizedPurchase(order);
}

async function selectEarlierPayment(scope: string, provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  intent: WalletIntent, original: string | undefined, prompt: EarlierPrompt | undefined, commit: Commit) {
  const history = dmxPurchases(scope);
  const selections = { ...intent.earlierPayments };
  const eventBlocks = { ...intent.earlierEventBlocks };
  const legacy = history.filter(p => p.manualPaymentFor && !finalizedManualPayment(p));
  const choiceFor = (hash: string) => {
    const row = legacy.find(p => p.manualPaymentFor === hash);
    return selections[hash] ?? (row ? dmxPurchaseKey(row) : undefined);
  };
  const editable = history.filter(p => p.requestId !== intent.id && !p.manualPaymentFor &&
    (choiceFor(p.hash) || !earlierHash(history, intent, p) && (unknownPayment(p) || dmxUnattributedRelayer(p, buyer)))).reverse();
  const duplicateBase = (p: DmxPurchase) => !p.manualPaymentFor && !p.journalEvent && !p.settled && p.quantity === intent.quantity;
  const prior = original ? editable.find(p => p.hash === original) ?? history.find(p => p.hash === original && duplicateBase(p))
    : editable.find(p => !choiceFor(p.hash)) ?? editable[0] ?? history.find(duplicateBase);
  const target = prior?.hash ?? original ?? Object.keys(selections)[0] ?? legacy[0]?.manualPaymentFor;
  const selection = target && choiceFor(target);
  if (!target || !prompt || !prior && !selection) throw new Error('No matching editable earlier purchase was found.');
  const answer = prompt({hash: target, quantity: prior?.quantity, selection})?.trim().toLowerCase();
  if (answer === 'remove') {
    if (!selection) throw new Error('This earlier order has no provisional selection to remove.');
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
  if (!prior) throw new Error('The earlier order is unavailable. Use REMOVE to discard its provisional selection.');
  if (!answer || !paymentRef(answer)) throw new Error('The current request is still protected. Check the earlier payment in your wallet.');
  const verified = await earlierPayment(provider, config, buyer, history, prior, answer);
  const selectionToSave = verified.paid.eventOrdinal ? `${verified.paid.replacementHash ?? verified.paid.hash}#${verified.paid.eventOrdinal}` : answer;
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
    finalizedEarlier(fresh, freshPrior, answer, verified.evidence);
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
  if (saved?.id !== intent.id || JSON.stringify(saved.earlierEventBlocks ?? {}) !== JSON.stringify(intent.earlierEventBlocks ?? {}) ||
    Object.keys(saved.earlierPayments ?? {}).length !== selected.length ||
    selected.some(([original, hash]) => saved.earlierPayments?.[original] !== hash)) {
    throw new Error('This wallet request changed. Check the current request again.');
  }
  return selected;
}

function commitEarlierPayments(scope: string, buyer: string, intent: WalletIntent, assignments: EarlierAssignment[],
  current?: { hash: string; identity: PurchaseIdentity }) {
  const selected = assertIntent(scope, intent);
  for (const [original, hash] of selected) {
    if (!assignments.some(assignment => assignment.original === original && assignment.selected === hash)) {
      throw new Error('An earlier selection was not reconciled. Enter EARLIER ' + original + ' to correct or REMOVE it.');
    }
  }
  const history = dmxPurchases(scope);
  const writes: DmxPurchase[] = [];
  for (const {original, originalBlock, observed, selected, paid, evidence} of assignments) {
    const prior = originalOrder(original, history);
    if (!prior) throw new Error('The earlier order is missing. Enter EARLIER ' + original + ' to REMOVE the selection.');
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
      throw new Error('The selected payment differs from the earlier wallet transaction. Enter EARLIER ' + original + ' to correct or REMOVE the selection.');
    }
    if (records.some(row => row.manualPaymentFor === original && !finalizedManualPayment(row) && !matchesRecordedSelection(row, selected, evidence))) {
      throw new Error('An earlier selection has changed. Enter EARLIER ' + original + ' to correct or REMOVE it.');
    }
    if (records.some(row => dmxPurchaseKey(row) !== dmxPurchaseKey(prior) && row.manualPaymentFor !== original &&
      dmxOwnsPayment(row, ref.hash, buyer, identity, event))) throw new Error('That transaction already belongs to another purchase.');
    if (!committed) writes.push(paid);
  }
  const latest = new Map(history.map(row => [dmxPurchaseKey(row), row]));
  for (const row of writes) latest.set(dmxPurchaseKey(row), row);
  if (current && [...latest.values()].some(row => row.requestId !== intent.id &&
    samePayment(row, current.hash, current.identity, buyer))) throw new Error('That transaction already belongs to another purchase.');
  for (const paid of writes) persistDmxReceipt(scope, history.find(row => dmxPurchaseKey(row) === dmxPurchaseKey(paid)), paid, true);
}

async function reconcileEarlierPayments(scope: string, provider: EIP1193Provider, config: DmxSaleConfig, buyer: string,
  intent: WalletIntent, current?: {hash: string; match: PurchaseMatch}) {
  const history = dmxPurchases(scope);
  const payments: EarlierAssignment[] = [];
  for (const original of Object.keys(intent.earlierPayments ?? {})) {
    if (!originalOrder(original, history)) throw new Error('The earlier order is missing. Enter EARLIER ' + original + ' to REMOVE the selection.');
  }
  const resolved = new Set(history.filter(finalizedManualPayment).map(p => p.manualPaymentFor));
  const couldOverlap = (order: DmxPurchase) => !!current && current.match.quantities.includes(order.quantity) &&
    (order.submissionBlock === undefined || current.match.proof?.blockNumber === undefined || current.match.proof.blockNumber > order.submissionBlock ||
      current.match.proof.blockNumber === order.submissionBlock && !!order.submissionBlockHash && current.match.proof.blockHash !== order.submissionBlockHash) &&
    (unknownPayment(order) && (!order.sender || order.sender === current.match.identity.sender) ||
      dmxUnattributedRelayer(order, buyer, current.match.identity, current.hash));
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
    if (current && !selectingGroupOnOriginal && samePayment(prior, current.hash, current.match.identity, buyer)) throw new Error('That transaction already belongs to another purchase.');
    if (!explicit && (resolved.has(prior.hash) || !couldOverlap(prior))) continue;
    const selected = explicit ?? (prior.journalEvent ? undefined : earlierHash(history, intent, prior));
    if (selected) finalizedEarlier(history, prior, selected, sameReceipt);
    const finalizedOriginal = selected && !prior.manualPaymentFor && finalizedPurchase(prior) && matchesRecordedSelection(prior, selected, sameReceipt);
    const observation = finalizedOriginal || selectingGroupOnOriginal ? prior : await dmxPurchaseReceipt(provider, config, buyer, prior);
    if (!observation) {
      const next = selected ? ' to correct or REMOVE its selection.' : ' to identify its payment.';
      throw new Error('The original earlier purchase could not be verified. Retry, or enter EARLIER ' + prior.hash + next);
    }
    const observed = { ...prior, ...observation };
    if (current && !sharesSelection(observed) && samePayment(observed, current.hash, current.match.identity, buyer)) throw new Error('That transaction already belongs to another purchase.');
    const overlaps = couldOverlap(observed);
    if (!overlaps && !selected) continue;
    if (!selected) throw new Error('An earlier purchase is still unresolved. Choose Check previous mint and enter EARLIER ' + prior.hash + '.');
    checkMinedOriginal(observed, selected, sameReceipt);
    finalizedEarlier(history, observed, selected, sameReceipt);
    const {paid, evidence} = await earlierPayment(provider, config, buyer, history, observed, selected, sameReceipt)
      .catch(() => { throw new Error('Could not confirm the earlier payment. Retry, or enter EARLIER ' + prior.hash + ' to correct or REMOVE it.'); });
    if (explicit && intent.earlierEventBlocks?.[prior.hash] && intent.earlierEventBlocks[prior.hash] !== paid.blockHash) {
      throw new Error('The earlier purchase event moved to another block. Select its event again with EARLIER.');
    }
    if (current && samePayment(paid, current.hash, current.match.identity, buyer)) throw new Error('That payment is already reserved for an earlier purchase. Use a different purchase event.');
    if (!paid.settled || overlaps && !current?.match.proof?.settled) {
      throw new Error('Both purchases need separate finalized outcomes. The earlier payment is not finalized or the current purchase is pending. Wait, or enter EARLIER ' + prior.hash + ' to correct or REMOVE it.');
    }
    payments.push({original: prior.hash, originalBlock: prior.blockHash, observed, selected, paid, evidence});
  }
  return payments;
}

export async function submitDmxPurchase({ scope, config, quantity, wallet, check, recover, recoverEarlier, confirmFailed, confirmCancellation, recoverOnly = false }: {
  scope: string; config: DmxSaleConfig; quantity: number; wallet: () => EthereumWalletSnapshot; check: () => void;
  recover: (walletHash?: string) => string | null; recoverEarlier?: EarlierPrompt; confirmFailed?: (hash: string) => boolean; confirmCancellation?: (hash: string, verifiedOriginal?: string) => boolean; recoverOnly?: boolean;
}): Promise<boolean | 'earlier-recorded' | 'earlier-removed' | 'failure-acknowledged' | 'cancellation-acknowledged'> {
  return runEthereumOperation(scope, 'DMX purchase', async () => {
    check();
    const operation = ethereumOperation(wallet, dmxNetwork);
    try {
      await operation.ensureNetwork();
      const commit: Commit = change => withDmxJournalLock(scope, () => {
        operation.assertCurrent();
        check();
        return change();
      }, {signal: operation.signal});
      const previous = readDmxIntent(scope);
      if (previous) {
        if (dmxPurchases(scope).some(purchase => purchase.requestId === previous.id)) {
          await commit(() => clearIntent(scope, previous.id));
          return false;
        }
        const answer = recover(previous.walletHash)?.trim();
        if (!answer) throw new Error(ambiguous);
        if (/^EARLIER(?:\s|$)/i.test(answer)) {
          const [, original, ...extra] = answer.split(/\s+/);
          if (extra.length || original && !txHash(original)) throw new Error('Enter EARLIER or EARLIER followed by the original transaction hash.');
          return await selectEarlierPayment(scope, operation.provider, config, operation.address, previous, original?.toLowerCase(), recoverEarlier, commit);
        }
        if (answer === 'NOT SENT') {
          if (previous.walletHash) throw new Error('Your wallet returned ' + previous.walletHash + '. Check that transaction before starting another mint.');
          const earlier = await reconcileEarlierPayments(scope, operation.provider, config, operation.address, previous);
          await commit(() => {
            commitEarlierPayments(scope, operation.address, previous, earlier);
            clearIntent(scope, previous.id);
          });
          throw new Error('Previous request cleared. Choose Mint again to start a new purchase.');
        }
        if (/^CANCELLED(?:\s|$)/i.test(answer)) {
          let cancellation = answer;
          if (previous.walletHash) {
            const parts = answer.toLowerCase().split(/\s+/);
            if (parts.length > 2 && parts[2] !== previous.walletHash) throw new Error('The original purchase must be the hash returned by your wallet.');
            if (parts.length === 2) cancellation += ' ' + previous.walletHash;
          }
          const canceled = await dmxCancellation(operation.provider, config, operation.address, previous, cancellation);
          if (previous.walletHash && canceled.verifiedOriginal !== previous.walletHash) {
            throw new Error('The cancellation could not be linked to the original transaction returned by your wallet.');
          }
          const current = {hash: canceled.hash, match: canceled.match};
          const ensureUnassigned = () => {
            const reserved = Object.values(previous.earlierPayments ?? {}).map(value => value.split('#')[0]);
            const history = dmxPurchases(scope);
            for (const hash of [canceled.hash, canceled.original]) {
              if (hash && (reserved.includes(hash) || history.some(p => p.requestId !== previous.id &&
                (p.hash === hash || p.walletHash === hash || p.replacementHash === hash || p.consumedBy === hash)))) throw new Error('That transaction already belongs to an earlier purchase.');
            }
          };
          ensureUnassigned();
          const earlier = await reconcileEarlierPayments(scope, operation.provider, config, operation.address, previous, current);
          operation.assertCurrent();
          check();
          if (!confirmCancellation?.(canceled.hash, canceled.verifiedOriginal)) throw new Error('The wallet request is still protected.');
          await commit(() => {
            ensureUnassigned();
            commitEarlierPayments(scope, operation.address, previous, earlier, {hash: canceled.hash, identity: canceled.match.identity});
            clearIntent(scope, previous.id);
          });
          return 'cancellation-acknowledged';
        }
        const expected = { to: config.controllerAddress!, data: encodeCall('buy(uint256)', ['uint256'], [previous.quantity]),
          value: ethereumHexQuantity(BigInt(config.priceWei) * BigInt(previous.quantity)) };
        const failure = /^FAILED(?:\s|$)/i.test(answer);
        if (previous.transaction) {
          if (previous.transaction.chainId !== config.chainId || !ethereumTransactionMatchesIntent(previous.transaction, expected)) {
            throw new Error('The saved DMX purchase terms have changed.');
          }
        } else if (!failure) throw new Error('The saved DMX purchase terms are missing. Check the request in your wallet.');
        const ref = paymentRef((failure ? answer.slice(6).trim() : answer).toLowerCase());
        if (failure && (!ref || ref.ordinal)) throw new Error('Enter FAILED followed by the transaction hash shown for this request in your wallet.');
        const hash = ref?.hash ?? '';
        const match = ref ? await purchaseMatch(operation.provider, config, operation.address, previous.quantity, hash, previous, failure, ref.ordinal) : null;
        if (!match) throw new Error(failure ? 'Could not verify a finalized transaction with no card delivery. Keep checking your wallet.'
          : 'That transaction does not match the saved purchase. Check your wallet activity.');
        if (previous.walletHash) await constrainReturnedHash(operation.provider, config.chainId, scope, previous.walletHash, hash, match.identity, match.proof?.settled === true);
        const earlier = await reconcileEarlierPayments(scope, operation.provider, config, operation.address, previous, {hash, match});
        operation.assertCurrent();
        check();
        if (failure && !confirmFailed?.(hash)) throw new Error('The wallet request is still protected.');
        await commit(() => {
          commitEarlierPayments(scope, operation.address, previous, earlier, {hash, identity: match.identity});
          if (failure) clearIntent(scope, previous.id);
          else bindIntent(scope, previous, hash, operation.address, match.identity);
        });
        return failure ? 'failure-acknowledged' : false;
      }
      if (recoverOnly) throw new Error('The previous wallet request has already been resolved.');
      const tx = dmxBuy(config, quantity);
      const anchor = await captureDmxSubmissionAnchor(operation.provider, operation.address);
      const intent: WalletIntent = {id: crypto.randomUUID(), quantity, submittedAt: Date.now(), ...anchor, transaction: tx};
      let saved = false;
      let dispatched = false;
      let hash: string;
      try {
        hash = await operation.send(tx, () => commit(() => {
          if (readDmxIntent(scope)) throw new Error('Another purchase is waiting for wallet confirmation.');
          writeEthereumStorage(intentKey(scope), intent, true);
          saved = true;
        }), dmxPurchaseGas, () => {
          check();
          dispatched = true;
        });
      } catch (error) {
        if (saved) {
          if (!dispatched || definiteEthereumSubmissionRejection(error)) {
            await withDmxJournalLock(scope, () => clearIntent(scope, intent.id));
          } else throw new Error(ambiguous, { cause: error });
        }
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
      return true;
    } finally { operation.dispose(); }
  });
}
