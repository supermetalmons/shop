import assert from 'node:assert/strict';
import test from 'node:test';
import {keccak256, toHex, zeroAddress} from 'viem';
import handoff from '../../releases/dmx-sale-mainnet-v3/deployment.json' with {type: 'json'};
import token from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import {mainnetSaleRelease} from './mainnet-controller.mjs';
import {DMX_MAINNET_MINT_PRICE_WEI} from '../../shared/ethereum/dmxSale.ts';
import {allocator, claimRelayer, pin, proposedCap, quoteRefill, validateCommitments} from './mainnet-public-quote.mjs';
import {checkRefillDeployment, lastOpenV2Block, loadQuote, verifyOpeningAccounting, verifyPriceSinceOpening} from './mainnet-public.mjs';
import {digest, reservedIds, unitPriceWei} from './mainnet-state.mjs';

const commitments = {chainId: 1, allocatorAddress: allocator, relayerAddress: claimRelayer, allocatorOutstandingFeeWei: '25',
  relayerOutstandingFeeWei: '17', allocatorMaximumFeeWei: '2164150', relayerMaximumFeeWei: '279432',
  stripeEnabled: true, sponsorshipEnabled: true, observedAtMs: Date.now()};
test('commitments require both dedicated live identities, finite recent observation and canonical amounts', () => {
  assert.equal(validateCommitments(commitments), commitments);
  for (const change of [{chainId: 11155111}, {allocatorAddress: claimRelayer}, {relayerAddress: allocator},
    {observedAtMs: 0}, {observedAtMs: Date.now() + 120000}, {relayerOutstandingFeeWei: '-1'}, {allocatorMaximumFeeWei: '1e10'}]) {
    assert.throws(() => validateCommitments({...commitments, ...change}));
  }
});

test('the proposed per-job ceiling retains a sufficient deployed cap and raises only a verified shortfall', () => {
  assert.equal(proposedCap('8000', '1000'), '8000');
  assert.equal(proposedCap('3000', '8000'), '8000');
});

test('historical verification stops immediately before the canonical V2 closing transaction', async () => {
  const {block, blockHash} = handoff.transactions.nominate;
  const closing = {number: BigInt(block), hash: blockHash, parentHash: toHex(100, {size: 32})};
  const client = {getBlock: async args => {
    assert.deepEqual(args, {blockNumber: BigInt(block)});
    return closing;
  }};
  assert.deepEqual(await lastOpenV2Block(client), {number: BigInt(block - 1), hash: closing.parentHash});
  closing.hash = toHex(101, {size: 32});
  await assert.rejects(lastOpenV2Block(client), /closing block changed/);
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
    const value = await quoteRefill(client, commitments, {payer, amountWei: '50000'},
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
    const opening = {...prior, fundingMode: 'deferred', count: 499, adminTransferPrincipalWei: '0'};
    assert.throws(() => load(opening));
    assert.equal(load(opening, true).controller, pin.controller);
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

test('the original opening has its own historical price and canonical subsequent price events establish the active price', () => {
  const previous = BigInt(unitPriceWei), next = BigInt(DMX_MAINNET_MINT_PRICE_WEI);
  const update = {args: {previousPrice: previous, newPrice: next}};
  verifyPriceSinceOpening(unitPriceWei, []);
  verifyPriceSinceOpening(DMX_MAINNET_MINT_PRICE_WEI, [update]);
  assert.throws(() => verifyPriceSinceOpening(DMX_MAINNET_MINT_PRICE_WEI, []));
  assert.throws(() => verifyPriceSinceOpening(unitPriceWei, [update]));
  assert.throws(() => verifyPriceSinceOpening('123', [{args: {previousPrice: previous, newPrice: 123n}}]));
});
