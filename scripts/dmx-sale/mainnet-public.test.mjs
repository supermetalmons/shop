import assert from 'node:assert/strict';
import test from 'node:test';
import {keccak256, toHex, zeroAddress} from 'viem';
import token from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {allocator, boundDeferredQuote, claimRelayer, pin, proposedCap, quoteLimitedOperation, reserveTarget,
  validateCommitments, workerMaxFeePerGas} from './mainnet-public-quote.mjs';
import {checkOpeningFunding, checkRefillDeployment, loadQuote, validateStagedProjection, verifyOpeningAccounting} from './mainnet-public.mjs';
import {digest, reservedIds} from './mainnet-state.mjs';
import {mainnetFeesWithinBudget} from './mainnet-transactions.mjs';

const allocation = reserveTarget(499, 150724, 2n, 0n, 25n);
const sponsoredClaim = reserveTarget(499, 116430, 2n, 0n, 17n);
const quote = {count: 499, allocation, sponsoredClaim, maximumAllocationGasEstimate: 901729,
  proposedAllocatorFeeCapWei: '2164150', proposedRelayerFeeCapWei: '279432'};
const commitments = {chainId: 1, allocatorAddress: allocator, relayerAddress: claimRelayer, allocatorOutstandingFeeWei: '25',
  relayerOutstandingFeeWei: '17', allocatorMaximumFeeWei: '2164150', relayerMaximumFeeWei: '279432',
  stripeEnabled: true, sponsorshipEnabled: true, observedAtMs: Date.now()};
const balances = [BigInt(allocation.targetWei), BigInt(sponsoredClaim.targetWei)];
const history = {baseFeePerGas: [1n, 2n, 3n, 4n, 15n, 99n], reward: [[2n], [8n], [5n], [7n], [1n]]};

test('the live signers use the mined base fee and clamped five-block median tip', () => {
  assert.equal(workerMaxFeePerGas(history), 100_000_030n);
  assert.equal(workerMaxFeePerGas({...history, reward: [[3n], [666_000_000n], [2n], [900_000_000n], [880_000_000n]]}), 666_000_030n);
  assert.equal(workerMaxFeePerGas({...history, reward: Array(5).fill([9_000_000_000n])}), 2_000_000_030n);
  assert.throws(() => workerMaxFeePerGas({...history, reward: [[1n]]}));
});

test('a complete reserve covers 499 individual jobs per wallet plus its signed fees, subtracting existing balance once', () => {
  assert.equal(allocation.signedGas, '180869'); assert.equal(sponsoredClaim.signedGas, '139716');
  assert.equal(BigInt(allocation.targetWei), 499n * 180869n * 2n + 25n);
  assert.equal(reserveTarget(499, 150724, 2n, balances[0] - 1n, 25n).deficitWei, '1');
  assert.equal(reserveTarget(499, 150724, 2n, balances[0] + 85n, 25n).deficitWei, '0');
});

test('commitments require both dedicated live identities, finite recent observation and canonical amounts', () => {
  assert.equal(validateCommitments(commitments), commitments);
  for (const change of [{chainId: 11155111}, {allocatorAddress: claimRelayer}, {relayerAddress: allocator},
    {observedAtMs: 0}, {observedAtMs: Date.now() + 120000}, {relayerOutstandingFeeWei: '-1'}, {allocatorMaximumFeeWei: '1e10'}]) {
    assert.throws(() => validateCommitments({...commitments, ...change}));
  }
});

test('opening checks actual deployed admission and fee caps for 15-card allocation and single-card sponsorship', () => {
  checkOpeningFunding(quote, commitments, 2n, balances);
  for (const change of [{stripeEnabled: false}, {sponsorshipEnabled: false}, {allocatorMaximumFeeWei: '2164149'},
    {relayerMaximumFeeWei: '279431'}, {allocatorMaximumFeeWei: '2164151'}, {relayerMaximumFeeWei: '279433'},
    {allocatorOutstandingFeeWei: '26'}, {relayerOutstandingFeeWei: '18'}]) {
    assert.throws(() => checkOpeningFunding(quote, {...commitments, ...change}, 2n, balances));
  }
  assert.throws(() => checkOpeningFunding(quote, commitments, 3n, balances));
});

test('the proposed per-job ceiling retains a sufficient deployed cap and raises only a verified shortfall', () => {
  assert.equal(proposedCap('8000', '1000'), '8000');
  assert.equal(proposedCap('3000', '8000'), '8000');
});

test('explicit deferred opening preserves both live caps with zero gas payer transfers even when gas or balances block jobs', () => {
  const deferred = {fundingMode: 'deferred', proposedAllocatorFeeCapWei: commitments.allocatorMaximumFeeWei,
    proposedRelayerFeeCapWei: commitments.relayerMaximumFeeWei};
  checkOpeningFunding(deferred, commitments, 1_000_000_000_000n, [0n, 0n]);
  for (const change of [{stripeEnabled: false}, {sponsorshipEnabled: false}, {allocatorMaximumFeeWei: '0'},
    {relayerMaximumFeeWei: '99999999'}]) assert.throws(() => checkOpeningFunding(deferred, {...commitments, ...change}, 1n, [0n, 0n]));
  assert.throws(() => checkOpeningFunding({...deferred, fundingMode: 'refill'}, commitments, 1n, [0n, 0n]));
});

test('deferred fees clip the market offer without increasing an approved budget or sacrificing the current base and tip', () => {
  const fee = {baseFeePerGas: '10', maxPriorityFeePerGas: '2', maxFeePerGas: '22'};
  assert.equal(mainnetFeesWithinBudget(100n, fee, '2160', 1800n).maxFeePerGas, '15');
  assert.equal(mainnetFeesWithinBudget(100n, fee, '1560', 1800n).maxFeePerGas, '13');
  assert.throws(() => mainnetFeesWithinBudget(100n, fee, '1439', 1800n), /fee ceiling/);
  const observation = {adminGasEstimates: {activateRedemption: '100', openSale: '1000'}, adminFeeQuote: fee,
    adminFeeCeilings: {activateRedemption: '2640', openSale: '26400'}, adminBalanceWei: '15600', adminTotalWei: '29040', adminTopUpWei: '13440'};
  const result = boundDeferredQuote(observation, {activateRedemption: '2000', openSale: '20000'});
  assert.equal(result.suggestedOfferWithinBounds, false); assert.equal(result.currentOfferWithinBounds, true);
  assert.equal(result.currentWalletCanComplete, true); assert.equal(result.minimumInitialBalanceAtCurrentFeesWei, '15600');
  assert.equal(result.minimumTopUpAtCurrentFeesWei, '0'); assert.equal(result.adminTopUpWei, '6400');
  assert.equal(result.walletFeeOffersWei.openSale, '14400');
  const short = boundDeferredQuote({...observation, adminBalanceWei: '15599'}, {});
  assert.equal(short.minimumTopUpAtCurrentFeesWei, '1'); assert.equal(short.currentWalletCanComplete, false);
  const ceiling = boundDeferredQuote(observation, {openSale: '14399'});
  assert.equal(ceiling.currentOfferWithinBounds, false); assert.equal(ceiling.currentWalletCanComplete, false);
});

test('opening requires the actual served hidden projection and the closed, correctly pinned mainnet sale', () => {
  const hidden = {chainId: 1, collectionAddress: pin.collection, storefrontVisible: false, controllerAddress: null, saleOpen: false};
  const actual = {...hidden, controllerAddress: pin.controller, priceWei: '120000000000000000', remaining: 499, maxQuantity: 15};
  validateStagedProjection(hidden, actual);
  for (const change of [{storefrontVisible: true}, {storefrontVisible: undefined}, {controllerAddress: pin.controller},
    {saleOpen: true}, {stripeCheckout: {enabled: true}}]) assert.throws(() => validateStagedProjection({...hidden, ...change}, actual));
  for (const change of [{controllerAddress: pin.collection}, {saleOpen: true}, {priceWei: '0'}, {chainId: 11155111}]) {
    assert.throws(() => validateStagedProjection(hidden, {...actual, ...change}));
  }
});

test('finalized opening accepts intervening purchases and paid allocations, rejects double-counting or unexplained inventory', () => {
  const [a,b,c] = reservedIds.map(BigInt);
  const event = (...cardIds) => ({args: {cardIds}});
  verifyOpeningAccounting(499, 0, [], []);
  verifyOpeningAccounting(496, 2, [event(a)], [event(b,c)]);
  assert.throws(() => verifyOpeningAccounting(496, 2, [event(a)], [event(a,c)]), /overlap/);
  assert.throws(() => verifyOpeningAccounting(495, 2, [event(a)], [event(b,c)]), /Inventory/);
  assert.throws(() => verifyOpeningAccounting(496, 1, [event(a)], [event(b,c)]), /Paid allocation/);
});

test('live refills follow V3 inventory and current price while V2 opening and funding journals stay readable', async t => {
  const sale = {...mainnetSaleRelease(), runtimeKeccak256: keccak256('0x6001')};
  assert.equal(sale.predecessor, pin.controller);
  t.mock.property(token.collection, 'runtimeKeccak256', keccak256('0x6000'));
  const tokenState = {owner: sale.controller, pendingOwner: zeroAddress, quoteSigner: pin.quoteSigner, renderer: sale.renderer,
    mintingPaused: false, redemptionsPaused: false, MAX_BATCH_SIZE: 50n, MAX_AUTHORIZATION_LIFETIME: 600n};
  const state = {owner: pin.admin, pendingOwner: zeroAddress, collection: pin.collection, saleOpen: true, PRICE: 99n,
    allocationOperator: allocator, predecessor: pin.controller, initialCount: BigInt(sale.initialCount), pricingRevision: 5n,
    remaining: BigInt(sale.initialCount - 10), allocatedCount: 2n, MAX_QUANTITY: 15n};
  const opening = BigInt(sale.initializationBlock);
  const client = {
    getChainId: async () => 1, getGasPrice: async () => 10n, estimateMaxPriorityFeePerGas: async () => 1n,
    getBalance: async () => 1000000n, getBlock: async ({blockTag, blockNumber}) => {
      const number = blockNumber ?? opening + (blockTag === 'finalized' ? 10n : 20n);
      return {number, hash: number === opening ? sale.initializationBlockHash : toHex(number, {size: 32}), baseFeePerGas: 5n};
    },
    getCode: async ({address}) => address === sale.controller ? '0x6001' : address === pin.collection ? '0x6000' : undefined,
    multicall: async ({contracts}) => contracts.map(({address, functionName}) => {
      assert.ok(address === sale.controller || address === pin.collection);
      return (address === sale.controller ? state : tokenState)[functionName];
    }),
  };
  const load = (value, historical) => loadQuote({record: () => value}, digest(value), historical);
  for (const [payer, address] of [['allocator', allocator], ['relayer', claimRelayer]]) {
    const value = await quoteLimitedOperation(client, commitments, {payer, amountWei: '50000'},
      {sale, checkPayers: controller => assert.equal(controller, sale.controller)});
    assert.equal(value.controller, sale.controller);
    assert.equal(value.refill.address, address);
    assert.equal(value.nativePurchased, 8);
    assert.equal(value.unitPriceWei, String(state.PRICE));
    state.PRICE++;
    await checkRefillDeployment(client, load(value), sale);
    const prior = {...value, controller: pin.controller};
    assert.throws(() => load(prior));
    assert.equal(load(prior, true).controller, pin.controller);
    assert.equal(load({...prior, fundingMode: 'deferred', count: 499, adminTransferPrincipalWei: '0'}).controller, pin.controller);
    await assert.rejects(checkRefillDeployment(client, prior, sale), /Requote/);
    await assert.rejects(checkRefillDeployment(client, value, {...sale, initializationBlockHash: toHex(42)}), /reorganized/);
    for (const [key, replacement] of [['remaining', state.initialCount], ['PRICE', 0n], ['saleOpen', false],
      ['predecessor', zeroAddress], ['initialCount', 499n]]) {
      const old = state[key];
      state[key] = replacement;
      await assert.rejects(checkRefillDeployment(client, value, sale));
      state[key] = old;
    }
  }
});
