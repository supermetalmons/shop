import assert from 'node:assert/strict';
import {existsSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {keccak256, parseEventLogs, parseTransaction} from 'viem';
import handoff from '../../releases/dmx-sale-mainnet-v3/deployment.json' with {type: 'json'};
import {validDmxUnitPrice} from '../../shared/ethereum/dmxSale.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {fundMainnetAllocator} from './mainnet-allocator.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {admin, digest, mainnetProvider, reservedIds, root, safeMainnetFailure, sameBlock, unitPriceWei} from './mainnet-state.mjs';
import {readAttempts, validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {replacementJournal} from './replacement.mjs';
import {allocator, checkPayerIdentities, claimRelayer, feeCommitments, openData, pin,
  proposedCap, publicDirectory, quoteRefill, readSaleState, saleAbi} from './mainnet-public-quote.mjs';

export function loadQuote(journal, id, historical = false) {
  assert.match(id ?? '', /^[0-9a-f]{64}$/, 'Provide the approved --quote-id');
  const quote = journal.record('quote-' + id);
  assert.equal(digest(quote), id, 'Frozen funding quote changed');
  assert.equal(quote.version, 1); assert.equal(quote.chainId, 1); assert.equal(quote.provisional, false,
    'Query production signer commitments before using a quote');
  if (historical && quote.controller === pin.controller) {
    assert.ok([undefined, 'deferred', 'refill'].includes(quote.fundingMode));
  } else {
    const active = mainnetSaleRelease();
    assert.equal(active.predecessor, pin.controller, 'Only the active V3 controller supports refills');
    assert.equal(quote.fundingMode, 'refill');
    assert.equal(quote.controller, active.controller);
  }
  assert.equal(quote.allocator, allocator);
  assert.equal(quote.claimRelayer, claimRelayer); assert.equal(quote.admin, admin);
  if (quote.fundingMode === 'refill') {
    assert.ok(Number.isSafeInteger(quote.count) && quote.count >= 0 && quote.count <= reservedIds.length);
    assert.ok(['allocator', 'relayer'].includes(quote.refill.payer));
    assert.equal(quote.refill.address, quote.refill.payer === 'allocator' ? allocator : claimRelayer);
    assert.match(quote.refill.amountWei, /^[1-9][0-9]*$/);
    assert.equal(quote.adminTransferPrincipalWei, quote.refill.amountWei);
  } else assert.equal(quote.count, reservedIds.length);
  if (quote.fundingMode === 'deferred' || quote.fundingMode === 'refill') {
    assert.equal(quote.proposedAllocatorFeeCapWei, quote.commitments.allocatorMaximumFeeWei);
    assert.equal(quote.proposedRelayerFeeCapWei, quote.commitments.relayerMaximumFeeWei);
    if (quote.fundingMode === 'deferred') assert.equal(quote.adminTransferPrincipalWei, '0');
  } else {
    assert.equal(quote.fundingMode, undefined);
    assert.equal(quote.proposedAllocatorFeeCapWei, proposedCap(quote.commitments.allocatorMaximumFeeWei, quote.requiredAllocationFeeCapWei));
    assert.equal(quote.proposedRelayerFeeCapWei, proposedCap(quote.commitments.relayerMaximumFeeWei, quote.minimumClaimFeeCapWei));
  }
  return quote;
}

function validateOpeningPlan(plan, quote, id) {
  assert.equal(plan.version, 1); assert.equal(plan.chainId, 1); assert.equal(plan.quoteId, id);
  assert.equal(plan.step.to, pin.controller); assert.equal(plan.step.dataHash, keccak256(openData));
  assert.equal(plan.step.value, '0'); assert.ok(Number.isSafeInteger(plan.step.nonce) && plan.step.nonce >= 0);
  assert.equal(plan.maximumFeeWei, quote.adminFeeCeilings.openSale);
  assert.ok(BigInt(plan.step.maximumFeeWei) > 0n && BigInt(plan.step.maximumFeeWei) <= BigInt(plan.maximumFeeWei));
  assert.equal(BigInt(plan.step.maximumFeeWei), BigInt(plan.step.gasLimit) * BigInt(plan.step.maxFeePerGas));
  return plan;
}

function signedOpeningPlan(journal, quote, id) {
  const {planId} = journal.record('open-signed');
  assert.match(planId, /^[0-9a-f]{64}$/);
  const plan = journal.record('opening-plan-' + planId);
  assert.equal(digest(plan), planId);
  return validateOpeningPlan(plan, quote, id);
}

export function verifyOpeningAccounting(remaining, allocatedCount, purchaseEvents, allocationEvents) {
  const allIds = [...purchaseEvents, ...allocationEvents].flatMap(event => event.args.cardIds);
  assert.ok(allIds.every(id => reservedIds.includes(Number(id))), 'The controller drew a card outside the verified sale inventory');
  assert.equal(new Set(allIds).size, allIds.length, 'Controller inventory draw events overlap');
  assert.equal(remaining + allIds.length, 499, 'Inventory does not reconcile with canonical sale events');
  assert.equal(allocatedCount, allocationEvents.reduce((count, event) => count + event.args.cardIds.length, 0),
    'Paid allocation count does not reconcile with canonical sale events');
}

export function verifyPriceSinceOpening(priceWei, updates) {
  let observed = BigInt(unitPriceWei);
  for (const event of updates) {
    assert.equal(event.args.previousPrice, observed, 'Mainnet native-price event history is inconsistent');
    observed = event.args.newPrice;
    assert.ok(validDmxUnitPrice(observed.toString(), true));
  }
  assert.equal(priceWei, observed.toString());
  if (updates.length) assert.equal(priceWei, handoff.unitPriceWei, 'V2 native price differs from the handoff price');
}

export async function lastOpenV2Block(client) {
  assert.equal(handoff.predecessor, pin.controller);
  const proof = handoff.transactions.nominate;
  assert.equal(proof.finalized, true);
  const closing = await client.getBlock({blockNumber: BigInt(proof.block)});
  assert.equal(closing.hash, proof.blockHash, 'V2 closing block changed');
  return {number: closing.number - 1n, hash: closing.parentHash};
}

async function verifyOpening(client, journal, quote, id) {
  const plan = signedOpeningPlan(journal, quote, id);
  const attempts = readAttempts('open', journal);
  for (const attempt of attempts) {
    assert.deepEqual(attempt.step, plan.step); assert.equal(attempt.admin, admin);
    await validateMainnetRaw(attempt.raw, admin, plan.step, openData, plan.maximumFeeWei);
  }
  const proof = await verifyMainnetAttempt(client, attempts, true);
  if (!proof) return {complete: false, signed: true, transactionHash: attempts.at(-1).hash};
  const receipt = await client.getTransactionReceipt({hash: proof.hash});
  const logs = receipt.logs.filter(log => log.address.toLowerCase() === pin.controller);
  const opened = parseEventLogs({abi: saleAbi, eventName: 'SaleOpenUpdated', logs});
  assert.equal(opened.length, 1); assert.equal(opened[0].args.open, true);
  assert.equal(receipt.blockHash, proof.blockHash); assert.equal(parseTransaction(attempts[0].raw).data, openData);
  const inclusion = await client.getBlock({blockNumber: BigInt(proof.block)});
  assert.equal(inclusion.hash, proof.blockHash);
  const opening = await readSaleState(client, inclusion);
  assert.equal(opening.controls.priceWei, unitPriceWei);
  assert.equal(opening.redemptionsPaused, false);
  const block = await lastOpenV2Block(client);
  assert.ok(block.number >= inclusion.number);
  const state = await readSaleState(client, block);
  assert.equal(state.redemptionsPaused, false);
  const purchased = [], allocated = [], priceUpdates = [];
  for (let from = BigInt(proof.block); from <= block.number; from += 500n) {
    const through = from + 499n < block.number ? from + 499n : block.number;
    const range = await client.getLogs({address: pin.controller, fromBlock: from, toBlock: through});
    purchased.push(...parseEventLogs({abi: saleAbi, eventName: 'CardsPurchased', logs: range}));
    allocated.push(...parseEventLogs({abi: saleAbi, eventName: 'PaidOrderAllocated', logs: range}));
    priceUpdates.push(...parseEventLogs({abi: saleAbi, eventName: 'PriceUpdated', logs: range}));
  }
  verifyOpeningAccounting(state.remaining, state.allocated, purchased, allocated);
  verifyPriceSinceOpening(state.controls.priceWei, priceUpdates);
  assert.equal(state.controls.priceWei, handoff.unitPriceWei);
  await sameBlock(client, block);
  return {complete: true, proof, checkedBlock: state.block, checkedBlockHash: state.blockHash,
    openingPriceWei: opening.controls.priceWei, currentPriceWei: state.controls.priceWei,
    remaining: state.remaining, allocated: state.allocated, nativePurchased: 499 - state.remaining - state.allocated};
}

export async function reconcilePriorFunding(client, journal, quote, role) {
  const attempts = readAttempts('funding', journal);
  if (!attempts.length) return;
  const entry = role === 'fund-allocator' ? quote.allocation : quote.sponsoredClaim;
  const address = role === 'fund-allocator' ? quote.allocator : quote.claimRelayer;
  const plan = journal.record('funding');
  assert.equal(plan.admin, quote.admin); assert.equal(plan.recipient, address);
  assert.equal(plan.maximumFeeWei, role === 'fund-allocator' ? quote.adminFeeCeilings.fundAllocator : quote.adminFeeCeilings.fundRelayer);
  assert.equal(plan.step.to, address); assert.equal(plan.step.dataHash, keccak256('0x'));
  const fixed = quote.fundingMode === 'refill';
  if (fixed) {
    assert.equal(address, quote.refill.address); assert.equal(plan.fixedValueWei, quote.refill.amountWei);
    assert.equal(plan.step.value, quote.refill.amountWei);
  } else {
    assert.equal(plan.targetBalanceWei, entry.targetWei);
    assert.ok(BigInt(plan.step.value) <= BigInt(entry.deficitWei));
    assert.equal(BigInt(plan.step.value) + BigInt(plan.baselineBalanceWei), BigInt(plan.targetBalanceWei));
  }
  for (const attempt of attempts) {
    assert.equal(attempt.admin, quote.admin); assert.deepEqual(attempt.step, plan.step);
    await validateMainnetRaw(attempt.raw, quote.admin, plan.step, '0x', plan.maximumFeeWei);
  }
  const proof = await verifyMainnetAttempt(client, attempts, true);
  if (!proof) return false;
  const completion = {...proof, ...(fixed ? {fixedValueWei: plan.fixedValueWei} : {targetBalanceWei: plan.targetBalanceWei})};
  journal.save('funding-complete', completion);
  return true;
}

async function resolvePriorFunding(client, mainJournal, name, quoteId) {
  for (const role of ['fund-allocator', 'fund-relayer']) {
    const parent = resolve(publicDirectory, role);
    if (!existsSync(parent)) continue;
    privateDirectory(parent, root, 'existing');
    for (const id of readdirSync(parent)) {
      assert.match(id, /^[0-9a-f]{64}$/, 'Unrecognized gas funding operation');
      if (role === name && id === quoteId) continue;
      const previous = resolve(parent, id);
      privateDirectory(previous, root, 'existing');
      const journal = replacementJournal(previous);
      if (!journal.has('funding-signed')) continue;
      const resolved = await reconcilePriorFunding(client, journal, loadQuote(mainJournal, id, true), role);
      assert.ok(resolved, 'Finish the signed ' + role + ' operation with --quote-id ' + id);
    }
  }
}

export async function checkRefillDeployment(client, quote, sale = mainnetSaleRelease()) {
  assert.equal(quote.controller, sale.controller, 'Requote the refill for the current controller');
  await Promise.all(['latest', 'finalized'].map(async blockTag =>
    readSaleState(client, await client.getBlock({blockTag}), sale)));
}

async function fundGasPayer(client, journalRoot, quote, name, quoteId) {
  assert.equal(quote.fundingMode, 'refill');
  const address = name === 'fund-allocator' ? allocator : claimRelayer;
  const cap = name === 'fund-allocator' ? quote.adminFeeCeilings.fundAllocator : quote.adminFeeCeilings.fundRelayer;
  assert.equal(address, quote.refill.address, 'Use the approved refill payer');
  checkPayerIdentities(quote.controller);
  await resolvePriorFunding(client, journalRoot, name, quoteId);
  const directory = resolve(publicDirectory, name, quoteId);
  privateDirectory(directory, root);
  return fundMainnetAllocator({client, journal: replacementJournal(directory), profile: {address}, directory,
    fixedValueWei: quote.refill.amountWei, maximumFeeWei: cap, deploymentReady: () => checkRefillDeployment(client, quote)});
}

async function action(args) {
  const {positionals, values} = parseArgs({args, allowPositionals: true, options: {
    'quote-id': {type: 'string'}, payer: {type: 'string'}, 'amount-wei': {type: 'string'}}});
  const command = positionals[0];
  assert.ok(positionals.length === 1 && ['quote-refill', 'fund-allocator', 'fund-relayer', 'verify'].includes(command));
  privateDirectory(publicDirectory, root, 'existing');
  const journal = replacementJournal(publicDirectory);
  const client = mainnetProvider();
  assert.equal(await client.getChainId(), 1);
  if (command === 'quote-refill') {
    assert.equal(values['quote-id'], undefined);
    const quote = await quoteRefill(client, await feeCommitments(), {payer: values.payer, amountWei: values['amount-wei']});
    const quoteId = digest(quote);
    journal.save('quote-' + quoteId, quote);
    return {quoteId, file: resolve(publicDirectory, 'quote-' + quoteId + '.json'), ...quote};
  }
  assert.ok(values.payer === undefined && values['amount-wei'] === undefined);
  let id = values['quote-id'];
  if (command === 'verify') {
    const {planId} = journal.record('open-signed');
    assert.match(planId, /^[0-9a-f]{64}$/);
    const recorded = journal.record('opening-plan-' + planId).quoteId;
    if (id !== undefined) assert.equal(id, recorded, 'Use the original opening quote');
    id = recorded;
  }
  const quote = loadQuote(journal, id, command === 'verify');
  const anchor = await client.getBlock({blockNumber: BigInt(quote.block)});
  assert.equal(anchor.hash, quote.blockHash, 'The approved funding quote anchor changed');
  if (command === 'verify') {
    assert.equal(quote.controller, pin.controller);
    assert.notEqual(quote.fundingMode, 'refill');
    return verifyOpening(client, journal, quote, id);
  }
  return withMetadataLock(resolve(publicDirectory, '.mainnet.lock'), () => fundGasPayer(client, journal, quote, command, id));
}

if (import.meta.main) action(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => {console.error(safeMainnetFailure(error)); process.exitCode = 1;});
