import assert from 'node:assert/strict';
import {encodeAbiParameters, encodeDeployData, encodeFunctionData, keccak256, parseAbi, zeroAddress, zeroHash} from 'viem';
import release from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import nft from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import {DMX_MAINNET_MINT_PRICE_WEI} from '../../shared/ethereum/dmxSale.ts';
import {admin, collection, collectionAbi, reservedIds, sameBlock} from './mainnet-state.mjs';

export const v2 = release.controller;
export const allocator = release.allocationOperator;
export const price = BigInt(DMX_MAINNET_MINT_PRICE_WEI);
export const idsHash = ids => keccak256(encodeAbiParameters([{type:'uint256[]'}], [ids.map(BigInt)]));
export const poolHash = idsHash(reservedIds);
assert.equal(poolHash, '0x6c03631e04e5eed3ac0cd54840edec9a4aa07c0381f286ca8d3bf6776b509cf9');
export const nftAbi = [...collectionAbi, ...parseAbi(['function ownerOf(uint256) view returns(address)',
  'function claimTo(address,uint256,uint256,bytes)', 'function usedRedemptionOrders(uint256) view returns(bool)'])];
export const saleAbi = parseAbi([
  'function collection() view returns(address)', 'function owner() view returns(address)',
  'function pendingOwner() view returns(address)', 'function allocationOperator() view returns(address)',
  'function remaining() view returns(uint256)', 'function allocatedCount() view returns(uint256)',
  'function allocatedCards(bytes32) view returns(uint256[])','function allocationOrderOf(uint256) view returns(bytes32)',
  'function saleOpen() view returns(bool)', 'function PRICE() view returns(uint256)', 'function MAX_QUANTITY() view returns(uint256)',
  'event PaidOrderAllocated(bytes32 indexed orderId,uint256[] cardIds)', 'event CardsPurchased(address indexed buyer,uint256[] cardIds)',
]);
export const calldata = (abi, functionName, args = []) => encodeFunctionData({abi, functionName, args});
export function deploymentData(artifact) {
  return encodeDeployData({abi:artifact.abi, bytecode:artifact.bytecode.object, args:[v2, admin, poolHash, price, allocator]});
}
export function openingData(artifact, freeHash) {
  return calldata(artifact.abi, 'initializeAcceptAndOpen', [reservedIds.map(BigInt), freeHash]);
}

export function partitionInventory(issued, orders, remaining, allocatedCount) {
  assert.equal(issued.length, reservedIds.length);
  assert.equal(orders.length, issued.length);
  const allocated = [], native = [], free = [], unclaimed = [];
  reservedIds.forEach((id, i) => {
    assert.equal(typeof issued[i], 'boolean');
    assert.match(orders[i], /^0x[0-9a-f]{64}$/);
    if (orders[i] !== zeroHash) {
      allocated.push(id);
      if (!issued[i]) unclaimed.push(id);
    } else (issued[i] ? native : free).push(id);
  });
  assert.equal(allocated.length, Number(allocatedCount), 'Paid allocation count differs from the original pool');
  assert.equal(free.length, Number(remaining), 'Unassigned count differs from controller stock');
  return {allocated, native, free, unclaimed, freeHash:idsHash(free), allocatedIdsHash:idsHash(allocated)};
}

export async function checkHistory(client, address, startBlock, blockNumber, inventory, orders) {
  const events = saleAbi.filter(item => item.type === 'event');
  const purchased = [], allocated = [];
  for (let fromBlock = BigInt(startBlock); fromBlock <= blockNumber; fromBlock += 10000n) {
    const toBlock = fromBlock + 9999n > blockNumber ? blockNumber : fromBlock + 9999n;
    const logs = await client.getLogs({address, events, fromBlock, toBlock, strict:true});
    for (const {eventName, args} of logs) {
      const ids = args.cardIds.map(Number);
      if (eventName === 'CardsPurchased') purchased.push(...ids);
      else {
        assert.ok(ids.every(id => orders[reservedIds.indexOf(id)] === args.orderId), 'Recorded payment order mismatch');
        const mapped = await client.readContract({address, abi:saleAbi, functionName:'allocatedCards', args:[args.orderId], blockNumber});
        assert.deepEqual(mapped, args.cardIds, 'Payment allocation order differs from its event');
        allocated.push(...ids);
      }
    }
  }
  assert.equal(idsHash(purchased.sort((a,b) => a-b)), idsHash(inventory.native), 'Purchase history mismatch');
  assert.equal(idsHash(allocated.sort((a,b) => a-b)), inventory.allocatedIdsHash, 'Allocation history mismatch');
}

export async function snapshotV2(client, block, {nominated = zeroAddress, history = true} = {}) {
  const blockNumber = block.number;
  const sale = (functionName, ...args) => ({address:v2, abi:saleAbi, functionName, args});
  const token = (functionName, ...args) => ({address:collection, abi:nftAbi, functionName, args});
  const batch = contracts => client.multicall({allowFailure:false, blockNumber, batchSize:6600, contracts});
  assert.equal(await client.getChainId(), 1);
  const [code, tokenCode, controls, balance] = await Promise.all([
    client.getCode({address:v2,blockNumber}), client.getCode({address:collection,blockNumber}),
    batch([...['owner','pendingOwner','quoteSigner','renderer','mintingPaused','redemptionsPaused'].map(n=>token(n)),
      ...['collection','owner','pendingOwner','allocationOperator','remaining','allocatedCount','saleOpen','PRICE','MAX_QUANTITY'].map(n=>sale(n))]),
    client.getBalance({address:v2,blockNumber}),
  ]);
  assert.equal(keccak256(code),release.runtimeKeccak256);
  assert.equal(keccak256(tokenCode),nft.collection.runtimeKeccak256);
  const [owner,pending,signer,renderer,mintPaused,redeemPaused,bound,operator,next,allocation,remaining,count,open,unit,max] = controls;
  assert.deepEqual([owner,pending,signer,renderer,bound,operator,next,allocation].map(v=>v.toLowerCase()),
    [v2,nominated,nft.collection.quoteSigner,release.renderer,collection,admin,zeroAddress,allocator]);
  assert.deepEqual([mintPaused,redeemPaused,open,unit,max],[false,false,nominated===zeroAddress,price,15n]);
  const issued = await batch(reservedIds.map(id=>token('issued',BigInt(id))));
  const orders = await batch(reservedIds.map(id=>sale('allocationOrderOf',BigInt(id))));
  const inventory = partitionInventory(issued,orders,remaining,count);
  assert.ok(inventory.free.length > 0,'Public sale sold out');
  if (history) await checkHistory(client,v2,release.deploymentBlock,blockNumber,inventory,orders);
  const custody = inventory.native.length ? await batch(inventory.native.map(id=>token('ownerOf',BigInt(id+999999)))) : [];
  await sameBlock(client,block);
  const summary = {block:Number(blockNumber),blockHash:block.hash,remaining:Number(remaining),native:inventory.native.length,
    allocatedCount:Number(count),unclaimed:inventory.unclaimed.length,allocatedIdsHash:inventory.allocatedIdsHash,
    freeHash:inventory.freeHash,receiptsHeld:custody.filter(addr=>addr.toLowerCase()===v2).length,
    receiptOwnersHash:keccak256(encodeAbiParameters([{type:'address[]'}],[custody])),balanceWei:balance.toString()};
  return {summary, inventory, signer, renderer, orders};
}
