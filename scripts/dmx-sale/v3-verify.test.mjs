import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {encodeAbiParameters, encodeEventTopics, getAddress, getContractAddress, keccak256, parseAbi, stringToHex, toHex, zeroAddress, zeroHash} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';

const administrator = privateKeyToAccount('0x' + 'ab'.repeat(32));
const operator = privateKeyToAccount('0x' + 'cd'.repeat(32));
const tokenURL = new URL('../../releases/dmx-mainnet-v1/deployments.json', import.meta.url);
const saleURL = new URL('../../releases/dmx-sale-mainnet-v2/deployment.json', import.meta.url);
const nft = JSON.parse(readFileSync(tokenURL, 'utf8')).collection;
const legacy = JSON.parse(readFileSync(saleURL, 'utf8'));
nft.admin = administrator.address.toLowerCase();
nft.runtimeKeccak256 = keccak256('0x6000');
legacy.runtimeKeccak256 = keccak256('0x6001');
legacy.allocationOperator = operator.address.toLowerCase();
const hooks = registerHooks({load(url, context, next) {
  if (url === tokenURL.href || url === saleURL.href) return {format: 'json', shortCircuit: true,
    source: JSON.stringify(url === tokenURL.href ? {collection: nft} : legacy)};
  return next(url, context);
}});
const {verifyV3} = await import('./v3-verify.mjs');
const {frozenV3Source} = await import('./v3-source.mjs');
const {allocator, calldata, deploymentData, idsHash, openingData, partitionInventory, poolHash, price, snapshotV2, v2} = await import('./v3-inventory.mjs');
const {admin, collection, digest, reservedIds} = await import('./mainnet-state.mjs');
hooks.deregister();

const nonce = 7;
const v3 = getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase();
const hash = n => toHex(n, {size: 32});
const heights = {fund: legacy.deploymentBlock + 10, deploy: legacy.deploymentBlock + 20,
  nominate: legacy.deploymentBlock + 30, switch: legacy.deploymentBlock + 40};
const [sold, paid, newSale, newPaid, lastSale] = reservedIds;
const freeHash = idsHash(reservedIds.slice(2));
const order = hash(1234), newOrder = hash(2345);
const runtime = '0x6002';
const abi = parseAbi(['constructor(address,address,bytes32,uint256,address)',
  'function transferCollectionOwnership(address)', 'function initializeAcceptAndOpen(uint256[],bytes32)',
  'event SaleOpenUpdated(bool open)', 'event InventoryInitialized(bytes32 indexed freeHash,uint256 count)',
  'event OwnershipTransferStarted(address indexed previousOwner,address indexed newOwner)',
  'event OwnershipTransferred(address indexed previousOwner,address indexed newOwner)']);
function log(address, eventName, args, type, value) {
  return {address, topics: encodeEventTopics({abi, eventName, args}), data: type ? encodeAbiParameters([{type}], [value]) : '0x'};
}

async function fixture() {
  const file = 'src/DMXSaleControllerV3.sol';
  const content = readFileSync(new URL('../../onchain/ethereum/' + file, import.meta.url), 'utf8');
  const version = '0.8.38+commit.1835d247';
  const settings = {optimizer: {enabled: true, runs: 200}, metadata: {bytecodeHash: 'none'}, evmVersion: 'prague'};
  const input = {language: 'Solidity', settings, sources: {[file]: {content}}};
  const artifact = {abi, bytecode: {object: '0x6020'}, deployedBytecode: {object: runtime, immutableReferences: {}},
    metadata: {compiler: {version}, settings: {...settings, compilationTarget: {[file]: 'DMXSaleControllerV3'}},
      sources: {[file]: {keccak256: keccak256(stringToHex(content))}}}};
  const creation = deploymentData(artifact);
  const rehearsal = {controller: v3, runtimeHash: keccak256(runtime), creationHash: keccak256(creation)};
  const source = {chainId: 1, collection, admin, predecessor: v2, address: v3, nonce, allocator, poolHash, unitPriceWei: price.toString(),
    maximumFeeWei: '15000000000000000', artifactHash: digest(artifact), compilerInputHash: digest(input),
    runtimeKeccak256: rehearsal.runtimeHash, creationHash: rehearsal.creationHash, forkHash: digest(rehearsal)};
  const records = {source, 'compiler-input': input, 'controller-artifact': artifact, rehearsal};
  const journal = {has: key => Object.hasOwn(records, key), record: key => {
    assert.ok(Object.hasOwn(records, key), 'Missing journal entry');
    return structuredClone(records[key]);
  }};
  const receipts = {}, transactions = {};
  for (const [name, signer, n, to, data, value] of [
    ['fund', operator, 3, admin, '0x', 10_000n], ['deploy', administrator, nonce, null, creation, 0n],
    ['nominate', administrator, nonce + 1, v2, calldata(abi, 'transferCollectionOwnership', [v3]), 0n],
    ['switch', administrator, nonce + 2, v3, openingData(artifact, freeHash), 0n],
  ]) {
    const gas = name === 'fund' ? 21000n : 5000000n;
    const raw = await signer.signTransaction({type: 'eip1559', chainId: 1, nonce: n, ...(to && {to}), data, value,
      gas, maxFeePerGas: 1000n, maxPriorityFeePerGas: 2n});
    const id = keccak256(raw), from = signer.address.toLowerCase(), block = heights[name], blockHash = hash(block);
    records[name + '-signed'] = {admin: from, hash: id, raw, step: {nonce: n, to, value: value.toString(),
      dataHash: keccak256(data), gasLimit: gas.toString(), maxFeePerGas: '1000', maxPriorityFeePerGas: '2', maximumFeeWei: String(gas * 1000n)}};
    records[name + '-verified'] = {hash: id, nonce: n, block, blockHash, gasUsed: '0x5208', effectiveGasPriceWei: '100', feeWei: '2100000', finalized: false};
    if (name === 'fund') records['fund-reserved'] = {hash: id, nonce: n};
    const common = {from, to, blockNumber: toHex(block), blockHash};
    transactions[id] = {...common, hash: id, chainId: '0x1', type: '0x2', nonce: toHex(n), value: toHex(value), input: data,
      gas: toHex(gas), maxFeePerGas: toHex(1000), maxPriorityFeePerGas: '0x2'};
    receipts[id] = {...common, transactionHash: id, status: '0x1', contractAddress: name === 'deploy' ? v3 : null,
      gasUsed: '0x5208', effectiveGasPrice: '0x64', logs: name === 'nominate' ? [
        log(v2, 'SaleOpenUpdated', {}, 'bool', false),
        log(collection, 'OwnershipTransferStarted', {previousOwner: v2, newOwner: v3})] : name === 'switch' ? [
        log(v3, 'InventoryInitialized', {freeHash}, 'uint256', 497n),
        log(collection, 'OwnershipTransferred', {previousOwner: v2, newOwner: v3}), log(v3, 'SaleOpenUpdated', {}, 'bool', true)] : []};
  }
  const report = {chainId: 1, contractName: 'DMXSaleControllerV3', contractAddress: v3, transactionHash: records['deploy-signed'].hash,
    deploymentBlock: heights.deploy, deploymentBlockHash: hash(heights.deploy), artifactSha256: source.artifactHash,
    standardInputSha256: source.compilerInputHash, runtimeKeccak256: source.runtimeKeccak256, compilerVersion: version,
    verified: true, frozenSourcesMatch: true, compilerSettingsMatch: true, constructorArgsMatch: true,
    sourceSha256: frozenV3Source(journal).sourceSha256, match: 'exact_match'};
  records['sourcify-verification'] = {...report, runtimeMatch: 'match', creationMatch: 'match', creationBytecodeMatch: true, runtimeBytecodeMatch: true};
  records['etherscan-verification'] = {...report, abiMatches: true};

  const state = {latest: heights.switch + 12, finalized: heights.switch + 6, stripe: true, changed: ''};
  const view = (address, key, args, block) => {
    const active = block >= heights.switch;
    const later = block >= heights.switch + 2, latest = block >= heights.switch + 8;
    const id = Number(args?.[0]);
    if (key === 'issued') return [sold, ...(active ? [newSale] : []), ...(later ? [paid] : []),
      ...(latest ? [lastSale, newPaid] : [])].includes(id > 999999 ? id - 999999 : id);
    if (key === 'ownerOf') return id === sold + 999999 && !(active && state.changed === 'custody') ? v2 : v3;
    if (address === collection) return {owner: active ? v3 : v2, pendingOwner: active ? zeroAddress : v3, quoteSigner: getAddress(nft.quoteSigner),
      renderer: getAddress(legacy.renderer), mintingPaused: latest && state.changed === 'pause', redemptionsPaused: false}[key];
    const sale = {collection, owner: admin, pendingOwner: zeroAddress, allocationOperator: allocator, PRICE: price, MAX_QUANTITY: 15n};
    if (address === v2) return {...sale, saleOpen: false, remaining: 497n, allocatedCount: 1n,
      allocationOrderOf: id === paid ? order : zeroHash}[key];
    if (key === 'allocationOrderOf' && active && id === paid && state.changed === 'overlap') return newOrder;
    return {...sale, saleOpen: active, predecessor: v2, originalPoolHash: poolHash, initialCount: active ? 497n : 0n,
      initialPoolHash: active ? freeHash : zeroHash, remaining: active ? latest ? 494n : later ? 495n : 496n : 0n,
      allocatedCount: later ? 1n : 0n, allocationOrderOf: later && id === newPaid ? newOrder : zeroHash,
      pricingRevision: 1n, discountsPaused: true, discountAllowance: 1n, maxDiscountedMints: 0n, totalDiscountedMints: 0n}[key];
  };
  const client = {
    getChainId: async () => 1, getBlockNumber: async () => BigInt(state.latest),
    getBlock: async ({blockTag, blockNumber}) => {
      const number = blockNumber ?? BigInt(state[blockTag]);
      return {number, hash: hash(number)};
    },
    getCode: async ({address}) => address === v2 ? '0x6001' : address === collection ? '0x6000' : runtime,
    getBalance: async ({address, blockNumber}) => address === v2 ? (state.changed === 'withdraw' ? 0n : price)
      : blockNumber >= heights.switch + 8 ? 2n * price : price,
    multicall: async ({blockNumber, contracts}) => contracts.map(c => view(c.address, c.functionName, c.args, Number(blockNumber))),
    readContract: async ({address}) => [BigInt(address === v2 ? paid : newPaid)],
    getLogs: async ({address, toBlock}) => {
      const soldEvent = id => ({eventName: 'CardsPurchased', args: {cardIds: [BigInt(id)]}});
      const allocatedEvent = (id, orderId) => ({eventName: 'PaidOrderAllocated', args: {orderId, cardIds: [BigInt(id)]}});
      return address === v2 ? [soldEvent(sold), allocatedEvent(paid, order)] : [soldEvent(newSale),
        ...(toBlock >= heights.switch + 2 ? [allocatedEvent(newPaid, newOrder)] : []),
        ...(toBlock >= heights.switch + 8 ? [soldEvent(lastSale)] : [])];
    },
    request: async ({method, params: [id]}) => {
      assert.ok(method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash');
      return (method === 'eth_getTransactionReceipt' ? receipts : transactions)[id];
    },
    getTransactionReceipt: async ({hash: id}) => receipts[id],
  };
  const {summary} = await snapshotV2(client, {number: BigInt(heights.nominate), hash: hash(heights.nominate)}, v3);
  records['import-' + summary.blockHash] = summary;
  records['drained-' + summary.allocatedIdsHash] = {unresolved: 0, controller: v2, allocatedIdsHash: summary.allocatedIdsHash, allocatedCount: 1};
  const run = latestOnly => verifyV3({client, journal, latestOnly,
    readSettings: async () => ({version: '3', controllerAddress: v3, deploymentBlock: heights.deploy,
      deploymentBlockHash: hash(heights.deploy), stripeEnabled: state.stripe, stripeUnitAmountCents: 19900}),
    readShop: async () => ({chainId: 1, controllerAddress: v3, collectionAddress: collection, priceWei: price.toString(),
      storefrontVisible: true, saleOpen: true, v3: true, ...(state.stripe && {stripeCheckout: {enabled: true, unitAmountCents: 19900}})})});
  const historical = historicalDeployment => verifyV3({client, journal, historicalDeployment,
    readShop: () => assert.fail('Unexpected live storefront read'),
    readSettings: () => assert.fail('Unexpected maintenance request')});
  return {run, historical, state, records, receipts};
}

test('V3 readiness before finality and aggregate final release evidence tolerate live purchases and late legacy claims', async () => {
  const f = await fixture();
  const finalHeight = f.state.finalized;
  f.state.finalized = heights.nominate - 1;
  f.state.stripe = false;
  const provisional = await f.run(true);
  assert.equal(provisional.deployment.allTransactionsFinalized, false);
  assert.equal(provisional.finalized, null);
  assert.equal(provisional.application.stripeEnabled, false);
  await assert.rejects(f.run(false), /confirmations/);
  f.state.finalized = finalHeight;
  await assert.rejects(f.run(false), /Stripe checkout/);
  f.state.stripe = true;
  const result = await f.run(false);
  assert.equal(result.deployment.allTransactionsFinalized, true);
  assert.equal(result.deployment.handoff.remaining, 496);
  assert.equal(result.deployment.initialCount, 497);
  assert.equal(result.finalized.remaining, 495);
  assert.equal(result.latest.remaining, 494);
  assert.equal(result.latest.legacyPaidClaimed, 1);
  assert.equal(result.latest.paidClaimed, 1);
  assert.equal(result.deployment.actualFeeWei, '8400000');
  assert.ok(!JSON.stringify(result).includes(order));
  assert.ok(!JSON.stringify(result).includes(f.records['switch-signed'].raw));
  f.state.latest++;
  assert.deepEqual((await f.run(false)).deployment, result.deployment);
});

test('V3 launch verification refuses altered journals, handoff events, allocation overlap, custody, proceeds and head controls', async () => {
  const f = await fixture();
  f.records.source.funding = {adminBalanceWei: '14999999999989999', topUpWei: '10001'};
  await assert.rejects(f.run(true), /Unexpected funding amount/);
  f.records.source.funding = {adminBalanceWei: '14999999999990000', topUpWei: '10000'};
  await f.run(true);
  for (const change of ['custody', 'overlap', 'pause', 'withdraw']) {
    f.state.changed = change;
    await assert.rejects(f.run(true));
  }
  f.state.changed = '';
  const logs = f.receipts[f.records['switch-signed'].hash].logs;
  const opening = logs.pop();
  await assert.rejects(f.run(true), /Unexpected events/);
  logs.push(opening);
  f.records['fund-reserved'].nonce++;
  await assert.rejects(f.run(true), /nonce/);
  f.records['fund-reserved'].nonce--;
  f.records['nominate-signed'].step.nonce++;
  await assert.rejects(f.run(true), /nonce|strictly equal/);
});

test('historical verification pins the finalized evidence even after the application changes', async () => {
  const f = await fixture();
  const {deployment} = await f.run(false);
  f.state.changed = 'pause';
  f.state.stripe = false;
  const verified = await f.historical(deployment);
  assert.deepEqual(verified, {deployment, latest: null, finalized: null, application: null});
  await assert.rejects(f.historical({...deployment, initialCount: deployment.initialCount + 1}), /differs from the finalized handoff/);
  f.state.finalized = heights.nominate;
  await assert.rejects(f.historical(deployment), /confirmations/);
});

test('V2 inventory excludes paid cards before and after claims and keeps burned cards outside the import', () => {
  const issued = reservedIds.map((_, i) => i === 0 || i === 1);
  const orders = reservedIds.map((_, i) => i === 1 || i === 2 ? keccak256('0x11') : zeroHash);
  const before = partitionInventory(issued, orders, 496n, 2n);
  assert.equal(before.freeHash, idsHash(reservedIds.slice(3)));
  assert.deepEqual(before.native, reservedIds.slice(0, 1));
  assert.deepEqual(before.unclaimed, reservedIds.slice(2, 3));
  issued[2] = true;
  const after = partitionInventory(issued, orders, 496n, 2n);
  assert.equal(before.freeHash, after.freeHash);
  assert.equal(before.allocatedIdsHash, after.allocatedIdsHash);
  assert.equal(after.unclaimed.length, 0);
  assert.throws(() => partitionInventory(issued, orders, 497n, 2n));
  assert.throws(() => partitionInventory(issued, orders, 496n, 1n));
});
