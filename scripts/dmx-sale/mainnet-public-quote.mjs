import assert from 'node:assert/strict';
import {lstatSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve} from 'node:path';
import {encodeFunctionData, parseAbi, zeroAddress} from 'viem';
import {validDmxUnitPrice} from '../../shared/ethereum/dmxSale.ts';
import release from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {activationPin, readActivationState} from '../dmx-redemption/activation.mjs';
import {readMainnetAllocatorProfile} from './mainnet-allocator.mjs';
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {admin, collection, reservedIds, root, sameBlock} from './mainnet-state.mjs';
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
const padGas = gas => (gas * 120n + 99n) / 100n;

export function checkPayerIdentities(controller) {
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

export async function readSaleState(client, block, sale = release) {
  const target = activationPin('mainnet', sale);
  const state = await readActivationState(client, target, block);
  const values = await client.multicall({allowFailure: false, blockNumber: block.number,
    contracts: ['remaining', 'allocatedCount', 'MAX_QUANTITY'].map(functionName => ({address: target.controller, abi: saleAbi, functionName}))});
  assert.equal(state.controls.saleOpen, true); assert.equal(state.controls.mintingPaused, false);
  assert.ok(validDmxUnitPrice(state.controls.priceWei, true)); assert.equal(state.controls.allocator, allocator);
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
  await sameBlock(client, block);
  return {...state, remaining: Number(values[0]), allocated: Number(values[1])};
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

export async function quoteRefill(client, commitments, refill,
  {checkPayers = checkPayerIdentities, sale = mainnetSaleRelease()} = {}) {
  checkPayers(sale.controller); validateCommitments(commitments);
  assert.equal(sale.predecessor, pin.controller, 'Only the active V3 controller supports refills');
  assert.ok(['allocator', 'relayer'].includes(refill.payer));
  assert.match(refill.amountWei ?? '', /^[1-9][0-9]*$/, 'Specify the approved refill principal in wei');
  const [latest, finalized, fees] = await Promise.all([client.getBlock({blockTag: 'latest'}),
    client.getBlock({blockTag: 'finalized'}), mainnetFeeQuote(client)]);
  const read = block => readSaleState(client, block, sale);
  const [state, finalState, now, final] = await Promise.all([read(latest),
    read(finalized), client.getBalance({address: admin, blockNumber: latest.number}),
    client.getBalance({address: admin, blockNumber: finalized.number})]);
  assert.deepEqual(state.controls, finalState.controls);
  assert.equal(state.redemptionsPaused, finalState.redemptionsPaused, 'Wait for the redemption state to finalize before quoting');
  const address = refill.payer === 'allocator' ? allocator : claimRelayer;
  const [code, balance] = await Promise.all([client.getCode({address, blockNumber: latest.number}),
    client.getBalance({address, blockNumber: latest.number})]);
  assert.ok(!code || code === '0x', 'The approved gas payer must be an EOA');
  const estimates = {[refill.payer === 'allocator' ? 'fundAllocator' : 'fundRelayer']: 21000n};
  const refillDetails = {...refill, address, observedBalanceWei: balance.toString()};
  await Promise.all([sameBlock(client, finalized), sameBlock(client, latest)]);
  return {version: 1, chainId: 1, fundingMode: 'refill', controller: sale.controller, allocator, claimRelayer, admin,
    count: state.remaining, allocated: state.allocated, nativePurchased: (state.controls.initialCount ?? reservedIds.length) - state.remaining - state.allocated,
    unitPriceWei: state.controls.priceWei,
    checkedAt: new Date().toISOString(), provisional: false, block: Number(latest.number), blockHash: latest.hash,
    finalizedBlock: Number(finalized.number), finalizedBlockHash: finalized.hash, commitments,
    proposedAllocatorFeeCapWei: commitments.allocatorMaximumFeeWei, proposedRelayerFeeCapWei: commitments.relayerMaximumFeeWei,
    refill: refillDetails,
    ...administratorBudget(fees, estimates, BigInt(refill.amountWei), now < final ? now : final)};
}
