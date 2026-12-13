import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {keccak256, parseEventLogs, parseTransaction} from 'viem';
import {dmxSalePaths, DMX_MAINNET_MINT_PRICE_WEI, DMX_MAINNET_SALE_STATE_PATH, validDmxUnitPrice} from '../../shared/ethereum/dmxSale.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {fundMainnetAllocator} from './mainnet-allocator.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {admin, digest, mainnetProvider, reservedIds, root, safeMainnetFailure, sameBlock, unitPriceWei} from './mainnet-state.mjs';
import {checkMainnetOffer, mainnetFeeQuote, mainnetFeesWithinBudget, mainnetTransactionFees, readAttempts, runMainnetTransaction,
  validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {replacementJournal} from './replacement.mjs';
import {signMainnetAdmin} from './signing.mjs';
import {allocator, boundDeferredQuote, checkPayerIdentities, checkSaleState, claimRelayer, feeCommitments, openData, pin,
  proposedCap, publicDirectory, quoteLimitedOperation, quotePublicSale, readSaleState, reserveTarget, saleAbi, workerMaxFeePerGas} from './mainnet-public-quote.mjs';

export function loadQuote(journal, id, historical = false) {
  assert.match(id ?? '', /^[0-9a-f]{64}$/, 'Provide the approved --quote-id');
  const quote = journal.record('quote-' + id);
  assert.equal(digest(quote), id, 'Frozen funding quote changed');
  assert.equal(quote.version, 1); assert.equal(quote.chainId, 1); assert.equal(quote.provisional, false,
    'Query production signer commitments before using a quote');
  const live = quote.fundingMode === 'refill' && !(historical && quote.controller === pin.controller);
  assert.equal(quote.controller, live ? mainnetSaleRelease().controller : pin.controller);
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

export function checkOpeningFunding(quote, commitments, currentPrice, balances) {
  assert.ok(commitments.stripeEnabled && commitments.sponsorshipEnabled, 'Deploy active mainnet Stripe and sponsorship before opening');
  if (quote.fundingMode === 'deferred') {
    assert.equal(commitments.allocatorMaximumFeeWei, quote.proposedAllocatorFeeCapWei, 'Preserve the deployed allocation cap');
    assert.equal(commitments.relayerMaximumFeeWei, quote.proposedRelayerFeeCapWei, 'Preserve the deployed sponsorship cap');
    assert.ok(BigInt(commitments.allocatorMaximumFeeWei) > 0n && BigInt(commitments.relayerMaximumFeeWei) > 0n);
    return;
  }
  assert.equal(quote.fundingMode, undefined, 'A refill quote cannot open a sale');
  const funding = [[quote.allocation, commitments.allocatorOutstandingFeeWei],
    [quote.sponsoredClaim, commitments.relayerOutstandingFeeWei]].map(([entry, outstanding], i) =>
    reserveTarget(quote.count, entry.estimateGas, currentPrice, balances[i], BigInt(outstanding)));
  assert.ok(funding.every(entry => BigInt(entry.deficitWei) === 0n), 'Current full-sale gas reserves require a refreshed top-up');
  const largest = reserveTarget(1, quote.maximumAllocationGasEstimate, currentPrice, 0n, 0n);
  assert.ok(BigInt(largest.maximumFeePerCardWei) <= BigInt(commitments.allocatorMaximumFeeWei), 'The largest allocation exceeds its deployed gas cap');
  assert.ok(BigInt(funding[1].maximumFeePerCardWei) <= BigInt(commitments.relayerMaximumFeeWei), 'The sponsored claim exceeds its deployed gas cap');
  assert.ok(BigInt(commitments.allocatorMaximumFeeWei) <= BigInt(quote.proposedAllocatorFeeCapWei), 'The deployed allocation cap exceeds its approved ceiling');
  assert.ok(BigInt(commitments.relayerMaximumFeeWei) <= BigInt(quote.proposedRelayerFeeCapWei), 'The deployed claim cap exceeds its approved ceiling');
}

export function validateStagedProjection(hidden, actual) {
  assert.equal(hidden.chainId, 1); assert.equal(hidden.collectionAddress, pin.collection);
  assert.equal(hidden.storefrontVisible, false); assert.equal(hidden.controllerAddress, null);
  assert.equal(hidden.saleOpen, false); assert.ok(!hidden.stripeCheckout?.enabled);
  assert.equal(actual.chainId, 1); assert.equal(actual.controllerAddress, pin.controller); assert.equal(actual.collectionAddress, pin.collection);
  assert.equal(actual.saleOpen, false); assert.equal(actual.priceWei, '120000000000000000');
  assert.equal(actual.remaining, 499); assert.equal(actual.maxQuantity, 15);
}

async function checkStagedProjection() {
  const [hidden, actual] = await Promise.all([dmxSalePaths(1).config, DMX_MAINNET_SALE_STATE_PATH].map(async path => {
    const response = await fetch('https://api.mons.shop' + path, {headers: {Origin: 'https://mons.shop'}, cache: 'no-store',
      redirect: 'error', signal: AbortSignal.timeout(20_000)});
    assert.ok(response.ok, 'Read the active DMX storefront and sale state before opening');
    return response.json();
  }));
  validateStagedProjection(hidden, actual);
}

async function readyToOpen(client, quote) {
  checkPayerIdentities();
  await checkStagedProjection();
  const [latest, finalized, commitments] = await Promise.all([client.getBlock({blockTag: 'latest'}),
    client.getBlock({blockTag: 'finalized'}), feeCommitments()]);
  const [currentState, finalizedState] = await Promise.all([checkSaleState(client, latest, false), checkSaleState(client, finalized, false)]);
  assert.ok(!currentState.redemptionsPaused && !finalizedState.redemptionsPaused, 'Finalize inventory redemption activation before opening');
  if (quote.fundingMode === 'deferred') checkOpeningFunding(quote, commitments);
  else {
    const [balances, history] = await Promise.all([Promise.all([allocator, claimRelayer].map(async address => {
      const [latestBalance, finalBalance] = await Promise.all([latest, finalized].map(block =>
        client.getBalance({address, blockNumber: block.number})));
      return latestBalance < finalBalance ? latestBalance : finalBalance;
    })), client.getFeeHistory({blockCount: 5, blockNumber: latest.number, rewardPercentiles: [50]})]);
    checkOpeningFunding(quote, commitments, workerMaxFeePerGas(history), balances);
  }
  await Promise.all([sameBlock(client, latest), sameBlock(client, finalized)]);
  return {block: currentState.block, blockHash: currentState.blockHash, finalizedBlock: finalizedState.block,
    finalizedBlockHash: finalizedState.blockHash};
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

async function prepareOpening(client, journal, quote, id) {
  if (journal.has('open-signed')) return signedOpeningPlan(journal, quote, id);
  const baseline = await readyToOpen(client, quote);
  const [estimate, fees, nonces] = await Promise.all([
    client.estimateGas({account: admin, to: pin.controller, data: openData, value: 0n}), mainnetFeeQuote(client),
    Promise.all(['pending', 'latest'].map(blockTag => client.getTransactionCount({address: admin, blockTag}))),
  ]);
  assert.equal(nonces[0], nonces[1], 'Resolve pending administrator transactions before opening');
  const maximumFeeWei = quote.adminFeeCeilings.openSale;
  const offer = quote.fundingMode === 'deferred'
    ? mainnetFeesWithinBudget(estimate, fees, maximumFeeWei, await client.getBalance({address: admin}))
    : mainnetTransactionFees(estimate, fees, maximumFeeWei);
  const plan = {version: 1, chainId: 1, quoteId: id, baseline, maximumFeeWei,
    step: {...offer, nonce: nonces[0], to: pin.controller,
      value: '0', dataHash: keccak256(openData)}};
  validateOpeningPlan(plan, quote, id);
  journal.save('opening-plan-' + digest(plan), plan);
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
  if (updates.length) assert.equal(priceWei, DMX_MAINNET_MINT_PRICE_WEI, 'Current native price differs from the approved active price');
}

async function verifyOpening(client, journal, quote, id) {
  if (!journal.has('open-signed')) return {complete: false, signed: false};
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
  const opening = await checkSaleState(client, inclusion, true, unitPriceWei);
  assert.equal(opening.redemptionsPaused, false);
  const block = await client.getBlock({blockTag: 'finalized'});
  const state = await readSaleState(client, block, true);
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

export async function verifyRecordedOpening(client) {
  const journal = replacementJournal(publicDirectory);
  const {planId} = journal.record('open-signed');
  assert.match(planId, /^[0-9a-f]{64}$/);
  const id = journal.record('opening-plan-' + planId).quoteId;
  const result = await verifyOpening(client, journal, loadQuote(journal, id), id);
  assert.equal(result.complete, true, 'Finalize the original mainnet opening before changing its price');
  await resolvePriorFunding(client, journal, null, id);
  return result.proof;
}

export async function checkRefillDeployment(client, quote, sale = mainnetSaleRelease()) {
  assert.equal(quote.controller, sale.controller, 'Requote the refill for the current controller');
  await Promise.all(['latest', 'finalized'].map(async blockTag =>
    readSaleState(client, await client.getBlock({blockTag}), true, sale)));
}

async function fundGasPayer(client, journalRoot, quote, name, quoteId) {
  assert.ok(quote.fundingMode !== 'deferred', 'Deferred opening authorizes zero gas payer transfers');
  const role = name === 'fund-allocator' ? 'allocation' : 'sponsoredClaim';
  const address = role === 'allocation' ? allocator : claimRelayer;
  const cap = role === 'allocation' ? quote.adminFeeCeilings.fundAllocator : quote.adminFeeCeilings.fundRelayer;
  checkPayerIdentities(quote.controller);
  await resolvePriorFunding(client, journalRoot, name, quoteId);
  const directory = resolve(publicDirectory, name, quoteId);
  privateDirectory(directory, root);
  const journal = replacementJournal(directory);
  if (quote.fundingMode === 'refill') {
    assert.equal(address, quote.refill.address, 'Use the approved refill payer');
    const deploymentReady = async () => {
      if (quote.controller !== pin.controller) return checkRefillDeployment(client, quote);
      assert.ok(journalRoot.has('open-signed'), 'The sale opening needs its canonical private journal');
      const planId = journalRoot.record('open-signed').planId;
      assert.match(planId, /^[0-9a-f]{64}$/);
      const openingId = journalRoot.record('opening-plan-' + planId).quoteId;
      const plan = signedOpeningPlan(journalRoot, loadQuote(journalRoot, openingId), openingId);
      const attempts = readAttempts('open', journalRoot);
      for (const attempt of attempts) {
        assert.deepEqual(attempt.step, plan.step); assert.equal(attempt.admin, admin);
        await validateMainnetRaw(attempt.raw, admin, plan.step, openData, plan.maximumFeeWei);
      }
      const proof = await verifyMainnetAttempt(client, attempts, true);
      assert.ok(proof, 'Finalize the sale opening before using the live refill mode');
      await checkRefillDeployment(client, quote);
    };
    return fundMainnetAllocator({client, journal, profile: {address}, directory, fixedValueWei: quote.refill.amountWei,
      maximumTransferWei: quote.refill.amountWei, maximumFeeWei: cap, deploymentReady});
  }
  assert.ok(!journalRoot.has('open-signed') || journal.has('funding-signed'),
    'Reconcile the signed sale opening before planning any additional funding');
  if (!journal.has('funding') && BigInt(quote[role].deficitWei) === 0n) {
    const balance = await client.getBalance({address, blockTag: 'finalized'});
    assert.ok(balance >= BigInt(quote[role].targetWei), 'Requote the gas payer deficit');
    return {address, funded: true, alreadyFunded: true, targetBalanceWei: quote[role].targetWei};
  }
  return fundMainnetAllocator({client, journal, profile: {address}, directory, targetBalanceWei: quote[role].targetWei,
    maximumFeeWei: cap, maximumTransferWei: quote[role].deficitWei});
}

async function action(args) {
  const {positionals, values} = parseArgs({args, allowPositionals: true, options: {
    fork: {type: 'string'}, provisional: {type: 'boolean'}, 'quote-id': {type: 'string'}, 'plan-id': {type: 'string'},
    payer: {type: 'string'}, 'amount-wei': {type: 'string'}, 'maximum-activation-fee-wei': {type: 'string'},
    'maximum-opening-fee-wei': {type: 'string'}}});
  const command = positionals[0];
  assert.ok(positionals.length === 1 && ['quote', 'quote-deferred', 'quote-refill', 'fund-allocator', 'fund-relayer', 'prepare-open', 'open', 'verify'].includes(command));
  privateDirectory(publicDirectory, root);
  const journal = replacementJournal(publicDirectory);
  const client = mainnetProvider();
  assert.equal(await client.getChainId(), 1);
  if (command.startsWith('quote')) {
    assert.ok(!values['quote-id'] && !values['plan-id']);
    assert.ok(command === 'quote' || (!values.provisional && !values.fork));
    assert.ok(command === 'quote-refill' || (!values.payer && !values['amount-wei']));
    assert.ok(command === 'quote-deferred' || (!values['maximum-opening-fee-wei'] && !values['maximum-activation-fee-wei']));
    const commitments = values.provisional ? null : await feeCommitments();
    let quote;
    if (command === 'quote') {
      assert.ok(values.fork, 'Provide --fork with fresh local rehearsal evidence');
      quote = await quotePublicSale(client, JSON.parse(readFileSync(values.fork, 'utf8')), commitments);
    } else {
      const refill = command === 'quote-refill' ? {payer: values.payer, amountWei: values['amount-wei']} : null;
      quote = await quoteLimitedOperation(client, commitments, refill);
      if (command === 'quote-deferred') {
        quote = boundDeferredQuote(quote, {activateRedemption: values['maximum-activation-fee-wei'],
          openSale: values['maximum-opening-fee-wei']});
      }
    }
    const quoteId = digest(quote);
    journal.save('quote-' + quoteId, quote);
    return {quoteId, file: resolve(publicDirectory, 'quote-' + quoteId + '.json'), ...quote};
  }
  assert.ok(values.fork === undefined && !values.provisional && !values.payer && !values['amount-wei'] &&
    !values['maximum-opening-fee-wei'] && !values['maximum-activation-fee-wei']);
  const recovery = !command.startsWith('fund-') && journal.has('open-signed') ? journal.record('open-signed') : null;
  if (recovery) assert.match(recovery.planId, /^[0-9a-f]{64}$/);
  const recoveredId = recovery && journal.record('opening-plan-' + recovery.planId).quoteId;
  if (recoveredId && values['quote-id']) assert.equal(values['quote-id'], recoveredId, 'Resume the signed opening quote');
  const id = values['quote-id'] ?? recoveredId;
  const quote = loadQuote(journal, id);
  const anchor = await client.getBlock({blockNumber: BigInt(quote.block)});
  assert.equal(anchor.hash, quote.blockHash, 'The approved funding quote anchor changed');
  return withMetadataLock(resolve(publicDirectory, '.mainnet.lock'), async () => {
    if (command === 'verify') return verifyOpening(client, journal, quote, id);
    if (command.startsWith('fund-')) return fundGasPayer(client, journal, quote, command, id);
    assert.ok(quote.fundingMode !== 'refill', 'A refill quote funds a gas payer only');
    await resolvePriorFunding(client, journal, null, id);
    if (command === 'prepare-open') {
      const plan = await prepareOpening(client, journal, quote, id);
      return {planId: digest(plan), plan};
    }
    if (recovery && values['plan-id']) assert.equal(values['plan-id'], recovery.planId, 'Resume the original signed opening plan');
    const planId = values['plan-id'] ?? recovery?.planId;
    assert.match(planId ?? '', /^[0-9a-f]{64}$/, 'Provide the frozen --plan-id');
    const plan = validateOpeningPlan(journal.record('opening-plan-' + planId), quote, id);
    assert.equal(digest(plan), planId);
    if (journal.has('open-signed')) assert.deepEqual(signedOpeningPlan(journal, quote, id), plan);
    const check = async () => {
      assert.equal((await client.getBlock({blockNumber: BigInt(plan.baseline.block)})).hash, plan.baseline.blockHash);
      await readyToOpen(client, quote);
      await checkMainnetOffer(client, admin, plan.step, openData);
    };
    const signedJournal = {...journal, save: (name, value) => journal.save(name, name === 'open-signed' ? {...value, planId} : value)};
    await runMainnetTransaction({client, journal: signedJournal, name: 'open', admin, step: plan.step, data: openData,
      maximumFeeWei: plan.maximumFeeWei, beforeSign: check, beforeBroadcast: check,
      sign: (step, data) => signMainnetAdmin(step, data, {directory: publicDirectory, admin})});
    const result = await verifyOpening(client, journal, quote, id);
    if (result.complete && !journal.has('open-complete')) journal.save('open-complete', result);
    return result;
  });
}

if (import.meta.main) action(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => {console.error(safeMainnetFailure(error)); process.exitCode = 1;});
