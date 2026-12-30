import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {encodeAbiParameters, getContractAddress, keccak256, parseAbi, parseEventLogs, zeroAddress, zeroHash} from 'viem';
import legacy from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import token from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import {DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS} from '../../shared/ethereum/dmxStripe.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {withDmxMainnetMaintenance} from '../shared/dmxMainnetFeeCommitments.ts';
import {replacementJournal} from './adminNonce.mjs';
import {admin, collection, digest, mainnetProvider, reservedIds, root, sameBlock} from './mainnet-state.mjs';
import {readAttempts, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {allocator, calldata, checkHistory, idsHash, nftAbi, openingData, poolHash, price, saleAbi, snapshotV2, v2} from './v3-inventory.mjs';
import {acceptedV3SourceSha256, frozenV3Source, requireV3SourceVerification, verifyV3SourceDeployment} from './v3-source.mjs';
import published from '../../releases/dmx-sale-mainnet-v3/deployment.json' with {type: 'json'};

const directory = resolve(root, '.operations/dmx-sale-mainnet-v3');
const budget = 15_000_000_000_000_000n;
const fundingLimit = 100_000_000_000_000n;

function fundingQuote(balance) {
  assert.ok(balance >= 0n);
  return {adminBalanceWei: balance.toString(), topUpWei: (balance >= budget ? 0n : budget - balance).toString()};
}

const ownership = parseAbi([
  'event OwnershipTransferStarted(address indexed previousOwner,address indexed newOwner)',
  'event OwnershipTransferred(address indexed previousOwner,address indexed newOwner)',
]);
const blockOf = proof => ({number: BigInt(proof.block), hash: proof.blockHash});
const batch = (client, block, contracts) => contracts.length
  ? client.multicall({allowFailure: false, blockNumber: block.number, batchSize: 6600, contracts}) : [];
const read = (address, abi, functionName, ...args) => ({address, abi, functionName, args});
const normalize = value => typeof value === 'string' ? value.toLowerCase() : value;

function releaseJournal() {
  privateDirectory(directory, root, 'existing');
  return replacementJournal(directory);
}

async function verifyTransactions(client, journal, bundle, latestOnly) {
  const {source, creationCode, artifact} = bundle;
  const v3 = source.address;
  assert.equal(getContractAddress({from: admin, nonce: BigInt(source.nonce)}).toLowerCase(), v3);
  assert.equal(source.predecessor, v2);
  assert.equal(source.allocator, allocator);
  assert.equal(source.poolHash, poolHash);
  assert.equal(source.maximumFeeWei, budget.toString());
  assert.equal(source.creationHash, keccak256(creationCode));
  const rehearsal = journal.record('rehearsal');
  assert.equal(source.forkHash, digest(rehearsal));
  assert.equal(rehearsal.runtimeHash, source.runtimeKeccak256);
  assert.equal(rehearsal.controller, v3);
  assert.equal(rehearsal.creationHash, source.creationHash);
  const transactions = {};
  let spent = 0n;
  let priorBlock = 0;
  const verify = async (name, sender, to, nonce, data, value, limit) => {
    const attempts = readAttempts(name, journal);
    assert.equal(attempts.length, 1, 'Missing or ambiguous signed release step');
    const [attempt] = attempts;
    assert.equal(attempt.admin, sender);
    assert.equal(attempt.step.to, to);
    assert.equal(attempt.step.nonce, nonce);
    assert.equal(attempt.step.value, value.toString());
    assert.equal(attempt.step.dataHash, keccak256(data), 'Release calldata changed');
    const maximum = BigInt(attempt.step.maximumFeeWei);
    assert.ok(maximum <= limit && spent + maximum <= budget, 'Release fee exceeds its frozen ceiling');
    const proof = await verifyMainnetAttempt(client, attempts, !latestOnly || name === 'deploy' || name === 'fund');
    assert.ok(proof, 'Waiting for required mainnet confirmations');
    assert.ok(proof.block > priorBlock, 'Release transactions are out of order');
    priorBlock = proof.block;
    const saved = journal.record(name + '-verified');
    assert.deepEqual({...proof, finalized: false}, saved, 'Canonical release proof differs from the journal');
    assert.ok(BigInt(proof.feeWei) <= maximum);
    spent += BigInt(proof.feeWei);
    transactions[name] = {...proof, gasUsed: Number(BigInt(proof.gasUsed))};
  };
  if (journal.has('fund-unneeded')) {
    assert.ok(!journal.has('fund-signed') && !journal.has('fund-reserved'));
    const balance = BigInt(journal.record('fund-unneeded').balance);
    assert.ok(balance >= budget);
    if (source.funding !== undefined) assert.deepEqual(source.funding, fundingQuote(balance));
  } else {
    const transfer = journal.record('fund-signed');
    const amount = BigInt(transfer.step.value);
    assert.ok(amount > 0n && amount <= budget && transfer.step.gasLimit === '21000');
    if (source.funding !== undefined) assert.deepEqual(source.funding, fundingQuote(budget - amount), 'Unexpected funding amount');
    assert.deepEqual(journal.record('fund-reserved'), {hash: transfer.hash, nonce: transfer.step.nonce});
    await verify('fund', allocator, admin, transfer.step.nonce, '0x', amount, fundingLimit);
  }
  await verify('deploy', admin, null, source.nonce, creationCode, 0n, 7_500_000_000_000_000n);
  await verify('nominate', admin, v2, source.nonce + 1, calldata(artifact.abi, 'transferCollectionOwnership', [v3]), 0n, 300_000_000_000_000n);
  const frozen = journal.record('import-' + transactions.nominate.blockHash);
  await verify('switch', admin, v3, source.nonce + 2, openingData(artifact, frozen.freeHash), 0n, budget);
  const deployment = await verifyV3SourceDeployment(client, journal, bundle);
  assert.equal(deployment.runtimeKeccak256, source.runtimeKeccak256);
  requireV3SourceVerification(journal, transactions.deploy, source.runtimeKeccak256);
  return {transactions, frozen, spent};
}

async function handoff(client, journal, bundle, transactions, frozen) {
  const {artifact, source} = bundle;
  const v3 = source.address;
  const original = await snapshotV2(client, blockOf(transactions.nominate), v3);
  assert.deepEqual(original.summary, frozen, 'V2 nomination snapshot differs from the journal');
  const drained = journal.record('drained-' + frozen.allocatedIdsHash);
  assert.ok(drained.controller === v2 && drained.unresolved === 0 && drained.allocatedCount === frozen.allocatedCount &&
    drained.allocatedIdsHash === frozen.allocatedIdsHash, 'Paid V2 inventory disagrees with the drain');
  const logs = async (proof, expected) => {
    const receipt = await client.getTransactionReceipt({hash: proof.hash});
    assert.equal(receipt.transactionHash, proof.hash);
    assert.equal(receipt.blockHash, proof.blockHash);
    assert.equal(receipt.logs.length, expected.length, 'Unexpected events during V3 handoff');
    expected.forEach(([address, eventName, args], i) => {
      const log = receipt.logs[i];
      assert.equal(log.address.toLowerCase(), address);
      const parsed = parseEventLogs({abi: address === collection ? ownership : artifact.abi, logs: [log], eventName, strict: true});
      assert.equal(parsed.length, 1, 'Missing handoff event');
      assert.deepEqual(Object.values(parsed[0].args).map(normalize), args, 'Handoff event disagrees with the frozen plan');
    });
  };
  await logs(transactions.nominate, [[v2, 'SaleOpenUpdated', [false]], [collection, 'OwnershipTransferStarted', [v2, v3]]]);
  await logs(transactions.switch, [[v3, 'InventoryInitialized', [frozen.freeHash, BigInt(frozen.remaining)]],
    [collection, 'OwnershipTransferred', [v2, v3]], [v3, 'SaleOpenUpdated', [true]]]);
  return original;
}

function inventoryAtHead(original, issued, orders, remaining, count) {
  const imported = new Set(original.inventory.free);
  const outstanding = new Set(original.inventory.unclaimed);
  const prior = new Set(original.inventory.allocated);
  const legacyOrders = new Set(original.orders);
  const allocations = [], native = [], free = [];
  let oldClaims = 0, newClaims = 0;
  assert.equal(issued.length, reservedIds.length);
  assert.equal(orders.length, reservedIds.length);
  reservedIds.forEach((id, i) => {
    assert.equal(typeof issued[i], 'boolean');
    assert.match(orders[i], /^0x[0-9a-f]{64}$/);
    if (!imported.has(id)) {
      assert.equal(orders[i], zeroHash, 'V3 allocated a card outside the handoff');
      assert.ok(issued[i] || outstanding.has(id), 'A pre-existing issuance disappeared');
      if (prior.has(id) && issued[i]) oldClaims++;
    } else if (orders[i] !== zeroHash) {
      assert.ok(!legacyOrders.has(orders[i]), 'V3 repeated a V2 payment order');
      allocations.push(id);
      if (issued[i]) newClaims++;
    } else (issued[i] ? native : free).push(id);
  });
  assert.equal(BigInt(free.length), remaining, 'V3 stock differs from unissued, unallocated cards');
  assert.equal(BigInt(allocations.length), count, 'V3 allocation count differs from the reverse mappings');
  return {native, free, allocated: allocations, allocatedIdsHash: idsHash(allocations), oldClaims, newClaims};
}

async function checkHead(client, bundle, original, block, opening) {
  const {source, artifact} = bundle;
  const {summary, inventory: legacyInventory} = original;
  const v3 = source.address;
  const blockNumber = block.number;
  const controls = [
    [collection, nftAbi, {owner: v3, pendingOwner: zeroAddress, quoteSigner: original.signer, renderer: original.renderer,
      mintingPaused: false, redemptionsPaused: false}],
    [v2, saleAbi, {collection, owner: admin, pendingOwner: zeroAddress, saleOpen: false, allocationOperator: allocator,
      remaining: BigInt(summary.remaining), allocatedCount: BigInt(summary.allocatedCount), PRICE: price}],
    [v3, artifact.abi, {collection, owner: admin, pendingOwner: zeroAddress, saleOpen: true, allocationOperator: allocator,
      predecessor: v2, originalPoolHash: poolHash, initialCount: BigInt(summary.remaining), initialPoolHash: summary.freeHash,
      MAX_QUANTITY: 15n, PRICE: price, pricingRevision: 1n, discountsPaused: true, maxDiscountedMints: 0n,
      discountAllowance: 1n, totalDiscountedMints: 0n}],
  ];
  const [values, codes, balances] = await Promise.all([
    batch(client, block, [...controls.flatMap(([address, abi, expected]) => Object.keys(expected).map(key => read(address, abi, key))),
      read(v3, artifact.abi, 'remaining'), read(v3, artifact.abi, 'allocatedCount')]),
    Promise.all(controls.map(([address]) => client.getCode({address, blockNumber}))),
    Promise.all([v2, v3].map(address => client.getBalance({address, blockNumber}))),
  ]);
  assert.deepEqual(codes.map(code => keccak256(code)), [token.collection.runtimeKeccak256, legacy.runtimeKeccak256, source.runtimeKeccak256]);
  assert.deepEqual(values.slice(0, -2).map(normalize), controls.flatMap(([, , expected]) => Object.values(expected).map(normalize)), 'V3 launch controls changed');
  const [remaining, allocatedCount] = values.slice(-2);
  const forPool = (address, abi, method, offset = 0) => batch(client, block,
    reservedIds.map(id => read(address, abi, method, BigInt(id + offset))));
  const [issued, receipts, oldOrders, orders] = await Promise.all([
    forPool(collection, nftAbi, 'issued'), forPool(collection, nftAbi, 'issued', 999999),
    forPool(v2, saleAbi, 'allocationOrderOf'), forPool(v3, artifact.abi, 'allocationOrderOf'),
  ]);
  assert.deepEqual(oldOrders, original.orders, 'V2 allocations changed after closing');
  assert.deepEqual(issued, receipts, 'Card issuance differs from paired NFC receipt issuance');
  const inventory = inventoryAtHead(original, issued, orders, remaining, allocatedCount);
  await checkHistory(client, v3, opening, blockNumber, inventory, orders);
  const paidClaims = [...legacyInventory.allocated, ...inventory.allocated].filter(id => issued[reservedIds.indexOf(id)]);
  const owners = await batch(client, block, [...legacyInventory.native, ...inventory.native, ...paidClaims]
    .map(id => read(collection, nftAbi, 'ownerOf', BigInt(id + 999999))));
  const prior = owners.slice(0, legacyInventory.native.length);
  assert.equal(keccak256(encodeAbiParameters([{type: 'address[]'}], [prior])), summary.receiptOwnersHash, 'V2 NFC receipt custody changed');
  assert.ok(owners.slice(prior.length, prior.length + inventory.native.length).every(owner => normalize(owner) === v3),
    'V3 NFC receipt custody changed');
  assert.ok(owners.every(owner => normalize(owner) !== zeroAddress), 'A paid NFC receipt disappeared');
  assert.equal(balances[0].toString(), summary.balanceWei, 'V2 proceeds changed');
  assert.equal(balances[1], price * BigInt(inventory.native.length), 'V3 proceeds disagree with public purchases');
  await sameBlock(client, block);
  return {block: Number(blockNumber), blockHash: block.hash, remaining: Number(remaining), allocatedCount: Number(allocatedCount),
    nativePurchased: inventory.native.length, paidClaimed: inventory.newClaims, legacyPaidClaimed: inventory.oldClaims,
    legacyReceiptsHeld: summary.receiptsHeld, receiptsHeld: inventory.native.length,
    legacyProceedsWei: summary.balanceWei, proceedsWei: balances[1].toString()};
}

async function storefront() {
  const response = await fetch('https://api.mons.shop/ethereum/dmx-sale/mainnet/config', {
    headers: {Origin: 'https://mons.shop'}, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  assert.ok(response.ok, 'Storefront configuration unavailable');
  return response.json();
}

async function applicationReady(source, deployment, readSettings, readShop) {
  const [settings, shop] = await Promise.all([readSettings(), readShop()]);
  assert.equal(typeof settings.stripeEnabled, 'boolean');
  assert.deepEqual(settings, {controllerAddress: source.address, version: '3', deploymentBlock: deployment.block,
    deploymentBlockHash: deployment.blockHash, stripeEnabled: settings.stripeEnabled, stripeUnitAmountCents: DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS});
  assert.ok(shop.chainId === 1 && shop.collectionAddress === collection && shop.controllerAddress === source.address &&
    shop.storefrontVisible && shop.v3 && shop.saleOpen && shop.priceWei === price.toString(), 'V3 storefront does not match the active controller');
  assert.equal(shop.stripeCheckout?.enabled === true, settings.stripeEnabled, 'Stripe readiness differs between Worker and storefront');
  if (settings.stripeEnabled) assert.equal(shop.stripeCheckout.unitAmountCents, DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS);
  return {stripeEnabled: settings.stripeEnabled, stripeUnitAmountCents: settings.stripeUnitAmountCents};
}

export async function verifyV3({latestOnly = false, historicalDeployment, client = mainnetProvider(), journal = releaseJournal(),
  readSettings = () => withDmxMainnetMaintenance(binding => binding.v3Readiness()), readShop = storefront} = {}) {
  const historical = historicalDeployment !== undefined;
  assert.ok(!(historical && latestOnly), 'Historical verification requires finality');
  assert.equal(await client.getChainId(), 1);
  const bundle = frozenV3Source(journal);
  const {source} = bundle;
  const {transactions, frozen, spent} = await verifyTransactions(client, journal, bundle, latestOnly);
  const original = await handoff(client, journal, bundle, transactions, frozen);
  const anchor = blockTag => client.getBlock({blockTag});
  const opening = blockOf(transactions.switch);
  const latest = await anchor('latest');
  const finalized = latestOnly ? null : await anchor('finalized');
  assert.ok(latest.number >= opening.number + 3n && (!finalized || finalized.number >= opening.number && finalized.number <= latest.number));
  const state = new Map();
  const inspect = async block => {
    if (!state.has(block.hash)) state.set(block.hash, await checkHead(client, bundle, original, block, opening.number));
    return state.get(block.hash);
  };
  const handoffState = await inspect(opening);
  const finalizedState = finalized && !historical ? await inspect(finalized) : null;
  const latestState = historical ? null : await inspect(latest);
  const application = historical ? null : await applicationReady(source, transactions.deploy, readSettings, readShop);
  if (!historical && !latestOnly) assert.ok(application.stripeEnabled, 'Resume Stripe checkout before final verification');
  for (const block of [...Object.values(transactions).map(blockOf), latest, ...(finalized ? [finalized] : [])]) await sameBlock(client, block);
  assert.ok((await anchor('latest')).number >= latest.number, 'Latest head moved backwards');
  if (finalized) assert.ok((await anchor('finalized')).number >= finalized.number, 'Finalized head moved backwards');
  const deployment = {version: 1, chainId: 1, contractName: 'DMXSaleControllerV3', controller: source.address, predecessor: v2,
    collection, collectionOwner: source.address, controllerOwner: admin, allocationOperator: allocator, quoteSigner: original.signer,
    renderer: original.renderer, unitPriceWei: price.toString(), maxQuantity: 15, saleOpen: true, pricingRevision: 1,
    discountsPaused: true, discountAllowance: 1, maxDiscountedMints: 0,
    originalPoolHash: poolHash, initialPoolHash: frozen.freeHash, initialCount: frozen.remaining,
    legacyAllocatedCount: frozen.allocatedCount, legacyNativePurchased: frozen.native, handoff: handoffState,
    deploymentBlock: transactions.deploy.block, deploymentBlockHash: transactions.deploy.blockHash,
    initializationBlock: transactions.switch.block, initializationBlockHash: transactions.switch.blockHash,
    runtimeKeccak256: source.runtimeKeccak256, acceptedControllerSourceSha256: acceptedV3SourceSha256,
    artifactSha256: source.artifactHash, standardInputSha256: source.compilerInputHash,
    maximumOperationFeeWei: budget.toString(), actualFeeWei: spent.toString(), allTransactionsFinalized: !latestOnly, transactions};
  if (historical) assert.deepEqual(deployment, historicalDeployment, 'V3 deployment differs from the finalized handoff');
  return {deployment, latest: latestState, finalized: finalizedState, application};
}

if (import.meta.main) {
  try {
    const [action = 'verify', ...extra] = process.argv.slice(2);
    assert.ok(!extra.length && ['latest', 'verify', 'historical'].includes(action), 'Use latest, verify or historical');
    const result = await verifyV3({latestOnly: action === 'latest', historicalDeployment: action === 'historical' ? published : undefined});
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    const line = error.stack?.split('\n').find(value => value.includes('v3-verify.mjs:'));
    console.error('V3 launch verification failed.', error instanceof assert.AssertionError && !error.generatedMessage ? error.message.split('\n')[0] : '', line);
    process.exitCode = 1;
  }
}
