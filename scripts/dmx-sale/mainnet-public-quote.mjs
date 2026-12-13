import assert from 'node:assert/strict';
import {lstatSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve} from 'node:path';
import {encodeFunctionData, parseAbi, zeroAddress} from 'viem';
import {DMX_MAINNET_MINT_PRICE_WEI, validDmxUnitPrice} from '../../shared/ethereum/dmxSale.ts';
import release from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {activationData, activationPin, readActivationState} from '../dmx-redemption/activation.mjs';
import {readMainnetAllocatorProfile} from './mainnet-allocator.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {admin, collection, digest, reservedIds, root, sameBlock, unitPriceWei} from './mainnet-state.mjs';
import {mainnetFeeQuote} from './mainnet-transactions.mjs';
import {replacementJournal} from './replacement.mjs';

export const pin = activationPin('mainnet');
export const claimRelayer = '0xbf9ffdaa802c2863d2961f84a039615d71da3791';
export const allocator = release.allocationOperator;
export const publicDirectory = resolve(root, '.operations/dmx-sale-mainnet-public-v1');
export const saleAbi = parseAbi(['function remaining() view returns(uint256)', 'function allocatedCount() view returns(uint256)',
  'function MAX_QUANTITY() view returns(uint256)', 'function setSaleOpen(bool)',
  'event SaleOpenUpdated(bool open)', 'event CardsPurchased(address indexed buyer,uint256[] cardIds)',
  'event PaidOrderAllocated(bytes32 indexed orderId,uint256[] cardIds)', 'event PriceUpdated(uint256 previousPrice,uint256 newPrice)']);
export const openData = encodeFunctionData({abi: saleAbi, functionName: 'setSaleOpen', args: [true]});
const decimal = /^(0|[1-9][0-9]*)$/;
const maxAgeMs = 24 * 60 * 60 * 1000;
const padGas = gas => (gas * 120n + 99n) / 100n;

export function checkPayerIdentities(controller = pin.controller) {
  assert.equal(readMainnetAllocatorProfile().address, allocator, 'The provisioned allocator differs from the on-chain operator');
  const profile = replacementJournal(resolve(root, '.operations/dmx-claim-relayers-v1')).record('setup').wallets
    .filter(wallet => wallet.chainId === 1);
  assert.equal(profile.length, 1);
  const [wallet] = profile;
  assert.equal(wallet.address.toLowerCase(), claimRelayer); assert.equal(wallet.binding, 'ETHEREUM_TAROT_MAINNET_RELAYER_SECRET');
  assert.equal(wallet.keystore, resolve(homedir(), '.foundry/keystores/mons-shop-dmx-mainnet-relayer'));
  const stat = lstatSync(wallet.keystore);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe claim relayer keystore');
  assert.ok(Number.isFinite(Date.parse(wallet.verifiedAt)), 'Claim relayer keystore provenance is missing');
  assert.equal(new Set([claimRelayer, allocator, admin, pin.quoteSigner, controller, collection, zeroAddress]).size, 7);
}

export function workerMaxFeePerGas(history) {
  assert.ok(Array.isArray(history.reward) && history.reward.length === 5 && history.baseFeePerGas?.length === 6);
  const rewards = history.reward.map(row => {
    assert.ok(Array.isArray(row) && row.length === 1 && typeof row[0] === 'bigint' && row[0] >= 0n);
    return row[0];
  }).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const tip = rewards[2] < 100_000_000n ? 100_000_000n : rewards[2] > 2_000_000_000n ? 2_000_000_000n : rewards[2];
  const base = history.baseFeePerGas.at(-2);
  assert.ok(typeof base === 'bigint' && base >= 0n);
  return base * 2n + tip;
}

export function reserveTarget(count, estimateGas, price, balance, outstanding) {
  assert.ok(Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(estimateGas) && estimateGas > 0);
  assert.ok(price > 0n && balance >= 0n && outstanding >= 0n);
  const signedGas = padGas(BigInt(estimateGas));
  const perCard = signedGas * price;
  const target = perCard * BigInt(count) + outstanding;
  return {estimateGas, signedGas: signedGas.toString(), maximumFeePerCardWei: perCard.toString(),
    outstandingFeeWei: outstanding.toString(), targetWei: target.toString(), balanceWei: balance.toString(),
    deficitWei: (target > balance ? target - balance : 0n).toString()};
}

export function proposedCap(current, required) {
  return (BigInt(current) > BigInt(required) ? BigInt(current) : BigInt(required)).toString();
}

export function validateCommitments(value, now = Date.now()) {
  assert.equal(value?.chainId, 1); assert.equal(value.allocatorAddress, allocator); assert.equal(value.relayerAddress, claimRelayer);
  for (const key of ['allocatorOutstandingFeeWei', 'relayerOutstandingFeeWei', 'allocatorMaximumFeeWei', 'relayerMaximumFeeWei']) {
    assert.ok(typeof value[key] === 'string' && decimal.test(value[key]), 'Invalid production fee commitment or cap');
  }
  assert.ok(typeof value.stripeEnabled === 'boolean' && typeof value.sponsorshipEnabled === 'boolean');
  assert.ok(Number.isSafeInteger(value.observedAtMs) && value.observedAtMs <= now + 10_000 && now - value.observedAtMs < 120_000,
    'Refresh the production fee-commitment snapshot');
  return value;
}

export async function feeCommitments() {
  const {readDmxMainnetFeeCommitments} = await import('../shared/dmxMainnetFeeCommitments.ts');
  return validateCommitments(await readDmxMainnetFeeCommitments());
}

export async function readSaleState(client, block, open, sale = release) {
  const target = activationPin('mainnet', sale);
  const state = await readActivationState(client, target, block);
  const values = await client.multicall({allowFailure: false, blockNumber: block.number,
    contracts: ['remaining', 'allocatedCount', 'MAX_QUANTITY'].map(functionName => ({address: target.controller, abi: saleAbi, functionName}))});
  assert.equal(state.controls.saleOpen, open); assert.equal(state.controls.mintingPaused, false);
  assert.ok(validDmxUnitPrice(state.controls.priceWei, open)); assert.equal(state.controls.allocator, allocator);
  assert.equal(state.controls.renderer, release.renderer); assert.equal(values[2], 15n);
  if (target.predecessor) {
    assert.equal(sale.allTransactionsFinalized, true);
    assert.equal(sale.predecessor, target.predecessor);
    assert.equal(sale.allocationOperator, allocator);
    assert.equal(state.controls.initialCount, sale.initialCount);
    assert.ok(block.number >= BigInt(sale.initializationBlock), 'Wait for the V3 handoff to finalize');
    await sameBlock(client, {number: BigInt(sale.initializationBlock), hash: sale.initializationBlockHash});
  }
  assert.ok(values[0] + values[1] <= BigInt(state.controls.initialCount ?? reservedIds.length));
  if (!open) {assert.equal(values[0], BigInt(reservedIds.length)); assert.equal(values[1], 0n);}
  await sameBlock(client, block);
  return {...state, remaining: Number(values[0]), allocated: Number(values[1])};
}

export async function checkSaleState(client, block, open, expectedPriceWei = open ? DMX_MAINNET_MINT_PRICE_WEI : unitPriceWei) {
  const state = await readSaleState(client, block, open);
  assert.equal(state.controls.priceWei, expectedPriceWei, 'Unexpected mainnet native mint price');
  return state;
}

async function validateFork(client, fork, now = Date.now()) {
  assert.ok(fork.mode === 'local-anvil-mainnet-v2-fork' && fork.realSigningKeysUsed === false &&
    fork.publicWrites === 0 && fork.upstreamReadOnly && fork.reusedExistingController);
  assert.equal(fork.chainId, 1); assert.equal(fork.collection, collection); assert.equal(fork.controller, pin.controller);
  assert.equal(fork.controllerRuntimeKeccak256, pin.controllerRuntime); assert.equal(fork.reserveSha256, digest(reservedIds));
  assert.equal(fork.originalReservedCount, reservedIds.length); assert.equal(fork.allocationOperator, allocator);
  const time = Date.parse(fork.checkedAt);
  assert.ok(Number.isFinite(time) && time <= now + 10_000 && now - time <= maxAgeMs, 'Refresh the finalized gas rehearsal');
  assert.ok(Number.isSafeInteger(fork.forkBlock) && fork.forkBlock > 0);
  assert.equal((await client.getBlock({blockNumber: BigInt(fork.forkBlock)})).hash, fork.forkBlockHash, 'Gas rehearsal anchor reorganized');
  for (const estimate of [fork.allocationGas?.[1], fork.allocationGas?.[15], fork.freshRecipientClaimGas]) {
    assert.ok(Number.isSafeInteger(estimate) && estimate > 0, 'Rehearse one and fifteen allocations and a fresh sponsored claim');
  }
  assert.ok(fork.allocationGas[1] < fork.allocationGas[15] && padGas(BigInt(fork.allocationGas[15])) <= 8_000_000n &&
    padGas(BigInt(fork.freshRecipientClaimGas)) <= 600_000n, 'A rehearsed purchase exceeds the Worker gas limit');
}

function administratorBudget(adminFeeQuote, estimates, principal, balance) {
  const adminFeeCeilings = Object.fromEntries(Object.entries(estimates).map(([name, estimate]) =>
    [name, (padGas(estimate) * BigInt(adminFeeQuote.maxFeePerGas)).toString()]));
  const total = Object.values(adminFeeCeilings).reduce((sum, fee) => sum + BigInt(fee), principal);
  const estimatedGas = Object.values(estimates).reduce((sum, gas) => sum + gas, 0n);
  return {adminFeeQuote, adminGasEstimates: Object.fromEntries(Object.entries(estimates).map(([k, v]) => [k, v.toString()])),
    adminFeeCeilings, estimatedAdminFeeWei: (estimatedGas * (BigInt(adminFeeQuote.baseFeePerGas) + BigInt(adminFeeQuote.maxPriorityFeePerGas))).toString(),
    adminTransferPrincipalWei: principal.toString(), adminTotalWei: total.toString(), adminBalanceWei: balance.toString(),
    adminTopUpWei: (total > balance ? total - balance : 0n).toString()};
}

export function boundDeferredQuote(quote, supplied) {
  const offered = quote.adminFeeCeilings;
  const caps = {...offered};
  const minimumPerGas = BigInt(quote.adminFeeQuote.baseFeePerGas) + BigInt(quote.adminFeeQuote.maxPriorityFeePerGas);
  const balance = BigInt(quote.adminBalanceWei);
  const estimatedActivationFee = BigInt(quote.adminGasEstimates.activateRedemption) * minimumPerGas;
  const floor = {}, walletOffers = {};
  for (const step of ['activateRedemption', 'openSale']) {
    if (supplied[step] !== undefined) {
      assert.match(supplied[step], /^[1-9][0-9]*$/);
      if (BigInt(caps[step]) > BigInt(supplied[step])) caps[step] = supplied[step];
    }
    const gas = padGas(BigInt(quote.adminGasEstimates[step]));
    floor[step] = gas * minimumPerGas;
    const projectedBalance = step === 'openSale' ? balance - estimatedActivationFee : balance;
    const usable = projectedBalance < BigInt(caps[step]) ? projectedBalance : BigInt(caps[step]);
    walletOffers[step] = gas === 0n ? '0' : usable >= floor[step] ? (gas * (usable / gas)).toString() : null;
  }
  const approved = Object.values(caps).reduce((total, value) => total + BigInt(value), 0n);
  const finalCallRequirement = estimatedActivationFee + floor.openSale;
  const minimumInitial = floor.activateRedemption > finalCallRequirement ? floor.activateRedemption : finalCallRequirement;
  return {...quote, currentOfferFeeCeilings: offered, currentOfferTotalWei: quote.adminTotalWei,
    currentOfferTopUpWei: quote.adminTopUpWei, suggestedOfferWithinBounds: Object.keys(offered).every(s => BigInt(offered[s]) <= BigInt(caps[s])),
    currentOfferWithinBounds: Object.keys(floor).every(s => floor[s] <= BigInt(caps[s])),
    minimumFeeReservationsWei: Object.fromEntries(Object.entries(floor).map(([s, v]) => [s, v.toString()])),
    minimumInitialBalanceAtCurrentFeesWei: minimumInitial.toString(),
    minimumTopUpAtCurrentFeesWei: (minimumInitial > balance ? minimumInitial - balance : 0n).toString(),
    walletFeeOffersWei: walletOffers, currentWalletCanComplete: Object.values(walletOffers).every(v => v !== null),
    adminFeeCeilings: caps, adminTotalWei: approved.toString(),
    adminTopUpWei: (approved > balance ? approved - balance : 0n).toString()};
}

export async function quoteLimitedOperation(client, commitments, refill,
  {checkPayers = checkPayerIdentities, sale = refill ? mainnetSaleRelease() : release} = {}) {
  checkPayers(sale.controller); validateCommitments(commitments);
  if (refill) {
    assert.ok(['allocator', 'relayer'].includes(refill.payer));
    assert.match(refill.amountWei ?? '', /^[1-9][0-9]*$/, 'Specify the approved refill principal in wei');
  }
  const [latest, finalized, fees] = await Promise.all([client.getBlock({blockTag: 'latest'}),
    client.getBlock({blockTag: 'finalized'}), mainnetFeeQuote(client)]);
  const read = block => refill ? readSaleState(client, block, true, sale) : checkSaleState(client, block, false);
  const [state, finalState, now, final] = await Promise.all([read(latest),
    read(finalized), client.getBalance({address: admin, blockNumber: latest.number}),
    client.getBalance({address: admin, blockNumber: finalized.number})]);
  assert.deepEqual(state.controls, finalState.controls);
  assert.equal(state.redemptionsPaused, finalState.redemptionsPaused, 'Wait for the redemption state to finalize before quoting');
  let estimates, refillDetails;
  if (refill) {
    const address = refill.payer === 'allocator' ? allocator : claimRelayer;
    const [code, balance] = await Promise.all([client.getCode({address, blockNumber: latest.number}),
      client.getBalance({address, blockNumber: latest.number})]);
    assert.ok(!code || code === '0x', 'The approved gas payer must be an EOA');
    estimates = {[refill.payer === 'allocator' ? 'fundAllocator' : 'fundRelayer']: 21000n};
    refillDetails = {...refill, address, observedBalanceWei: balance.toString()};
  } else {
    const [openSale, activateRedemption] = await Promise.all([client.estimateGas({account: admin, to: pin.controller, data: openData}),
      state.redemptionsPaused ? client.estimateGas({account: admin, to: pin.controller, data: activationData}) : 0n]);
    estimates = {activateRedemption, openSale};
  }
  await Promise.all([sameBlock(client, finalized), sameBlock(client, latest)]);
  return {version: 1, chainId: 1, fundingMode: refill ? 'refill' : 'deferred', controller: sale.controller, allocator, claimRelayer, admin,
    count: state.remaining, allocated: state.allocated, nativePurchased: (state.controls.initialCount ?? reservedIds.length) - state.remaining - state.allocated,
    ...(refill && {unitPriceWei: state.controls.priceWei}),
    checkedAt: new Date().toISOString(), provisional: false, block: Number(latest.number), blockHash: latest.hash,
    finalizedBlock: Number(finalized.number), finalizedBlockHash: finalized.hash, commitments,
    proposedAllocatorFeeCapWei: commitments.allocatorMaximumFeeWei, proposedRelayerFeeCapWei: commitments.relayerMaximumFeeWei,
    ...(refillDetails && {refill: refillDetails}),
    ...administratorBudget(fees, estimates, BigInt(refill?.amountWei ?? '0'), now < final ? now : final)};
}

export async function quotePublicSale(client, fork, commitments) {
  checkPayerIdentities();
  await validateFork(client, fork);
  const finalized = await client.getBlock({blockTag: 'finalized'});
  const latest = await client.getBlock({blockTag: 'latest'});
  const [state, finalState, balances, currentBalances, codes, history, adminQuote, openGas] = await Promise.all([
    checkSaleState(client, latest, false), checkSaleState(client, finalized, false),
    Promise.all([allocator, claimRelayer, admin].map(address => client.getBalance({address, blockNumber: finalized.number}))),
    Promise.all([allocator, claimRelayer, admin].map(address => client.getBalance({address, blockNumber: latest.number}))),
    Promise.all([allocator, claimRelayer].map(address => client.getCode({address, blockNumber: latest.number}))),
    client.getFeeHistory({blockCount: 5, blockNumber: latest.number, rewardPercentiles: [50]}), mainnetFeeQuote(client),
    client.estimateGas({account: admin, to: pin.controller, data: openData, value: 0n}),
  ]);
  assert.ok(codes.every(code => !code || code === '0x'), 'A gas payer is no longer an EOA');
  assert.deepEqual(finalState.controls, state.controls); assert.equal(finalState.redemptionsPaused, state.redemptionsPaused);
  const available = balances.map((value, i) => value < currentBalances[i] ? value : currentBalances[i]);
  const price = workerMaxFeePerGas(history);
  if (commitments) validateCommitments(commitments);
  const count = state.remaining;
  const allocation = reserveTarget(count, fork.allocationGas[1], price, available[0], BigInt(commitments?.allocatorOutstandingFeeWei ?? '0'));
  const sponsoredClaim = reserveTarget(count, fork.freshRecipientClaimGas, price, available[1], BigInt(commitments?.relayerOutstandingFeeWei ?? '0'));
  const maximumAllocationFeeWei = padGas(BigInt(fork.allocationGas[15])) * price;
  const redemptionGas = state.redemptionsPaused ? await client.estimateGas({account: admin, to: pin.controller, data: activationData, value: 0n}) : 0n;
  const estimates = {fundAllocator: BigInt(allocation.deficitWei) > 0n ? 21_000n : 0n,
    fundRelayer: BigInt(sponsoredClaim.deficitWei) > 0n ? 21_000n : 0n, activateRedemption: redemptionGas, openSale: openGas};
  await Promise.all([sameBlock(client, finalized), sameBlock(client, latest)]);
  return {version: 1, chainId: 1, controller: pin.controller, allocator, claimRelayer, admin, count,
    checkedAt: new Date().toISOString(), provisional: !commitments, block: Number(latest.number), blockHash: latest.hash,
    finalizedBlock: Number(finalized.number), finalizedBlockHash: finalized.hash, forkBlock: fork.forkBlock, forkBlockHash: fork.forkBlockHash,
    priceWei: price.toString(), adminFeeQuote: adminQuote, allocation, sponsoredClaim, maximumAllocationGasEstimate: fork.allocationGas[15],
    maximumAllocationFeeWei: maximumAllocationFeeWei.toString(), minimumClaimFeeCapWei: sponsoredClaim.maximumFeePerCardWei,
    requiredAllocationFeeCapWei: maximumAllocationFeeWei.toString(), commitments: commitments ?? null,
    proposedAllocatorFeeCapWei: proposedCap(commitments?.allocatorMaximumFeeWei ?? '0', maximumAllocationFeeWei),
    proposedRelayerFeeCapWei: proposedCap(commitments?.relayerMaximumFeeWei ?? '0', sponsoredClaim.maximumFeePerCardWei),
    ...administratorBudget(adminQuote, estimates, BigInt(allocation.deficitWei) + BigInt(sponsoredClaim.deficitWei), available[2])};
}
