import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { decodeEventLog, encodeFunctionData, keccak256, parseAbi, parseTransaction, recoverTransactionAddress,
  toHex, zeroHash } from 'viem';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { abandonNativePurchase, nativePurchaseDraft, withAdminNonceLock } from './adminNonce.mjs';
import { privateDirectory } from '../tarot/claimLinks.ts';
import { boundedFees, perTxCap, transactionGasCap } from './deployment.mjs';
import { canonicalAttempt, waitForWinner } from './releaseRecovery.mjs';
import { replacementDirectory, replacementJournal, ReplacementRelease } from './replacement.mjs';
import { replacementAddress } from './replacementSupport.mjs';
import { digest, provider, root, safeFailure, sameBlock } from './sepolia.mjs';
import { signSepoliaAdmin } from './signing.mjs';

const saleAbi = parseAbi(['function buy(uint256) payable', 'function PRICE() view returns(uint256)',
  'function remaining() view returns(uint256)', 'function saleOpen() view returns(bool)',
  'function allocationOrderOf(uint256) view returns(bytes32)', 'event CardsPurchased(address indexed buyer,uint256[] cardIds)']);
const tokenAbi = parseAbi(['function ownerOf(uint256) view returns(address)']);
const purchaseTopic = keccak256(toHex('CardsPurchased(address,uint256[])'));
const callData = encodeFunctionData({abi: saleAbi, functionName: 'buy', args: [1n]});
export const nativeAcceptanceDirectory = resolve(replacementDirectory, 'native-acceptance');

export async function validateNativeAttempt(attempt, plan) {
  assert.equal(plan.version, 1);
  assert.equal(plan.chainId, 11155111);
  assert.equal(plan.quantity, 1);
  assert.match(plan.value, /^[1-9][0-9]*$/);
  assert.equal(plan.value, plan.unitPriceWei);
  const {raw, hash, step} = attempt;
  assert.equal(hash, keccak256(raw));
  assert.deepEqual(step, {...plan.fees, nonce: plan.nonce, to: plan.controller, value: plan.value,
    dataHash: keccak256(callData)});
  const transaction = parseTransaction(raw);
  assert.equal(transaction.type, 'legacy');
  assert.equal(transaction.chainId, 11155111);
  assert.equal((await recoverTransactionAddress({serializedTransaction: raw})).toLowerCase(), plan.admin);
  assert.equal(transaction.to?.toLowerCase(), plan.controller);
  assert.equal(transaction.nonce, plan.nonce);
  assert.equal(transaction.value, BigInt(plan.value));
  assert.equal(transaction.data, callData);
  assert.equal(transaction.gas.toString(), plan.fees.gasLimit);
  assert.equal(transaction.gasPrice.toString(), plan.fees.gasPrice);
  assert.equal(transaction.gas * transaction.gasPrice, BigInt(plan.fees.maximumFeeWei));
  assert.ok(transaction.gas > 0n && transaction.gas <= transactionGasCap && transaction.gas * transaction.gasPrice <= perTxCap);
}

export function nativePurchaseCard(receipt, plan, eligibleIds) {
  const events = receipt.logs.filter(log => log.address?.toLowerCase() === plan.controller && log.topics?.[0] === purchaseTopic);
  assert.equal(events.length, 1, 'Expected one native purchase event');
  const event = decodeEventLog({abi: saleAbi, data: events[0].data, topics: events[0].topics});
  assert.equal(event.eventName, 'CardsPurchased');
  assert.equal(event.args.buyer.toLowerCase(), plan.admin, 'Native purchase recipient does not match');
  assert.equal(event.args.cardIds.length, 1, 'Native purchase quantity does not match');
  const cardId = Number(event.args.cardIds[0]);
  assert.ok(Number.isSafeInteger(cardId) && eligibleIds.includes(cardId), 'Native purchase card is outside the frozen pool');
  return cardId;
}

export async function nativeAcceptance({client, release, journal, directory = nativeAcceptanceDirectory,
  sign = signSepoliaAdmin, wait = waitForWinner, readOnly = false, draft}) {
  assert.equal(await client.getChainId(), 11155111);
  const loaded = await release.validateJournal();
  const {source, inventory} = loaded;
  assert.ok(inventory && loaded.names.includes('open'), 'Native acceptance requires the opened V2 release');
  const state = await release.verify();
  const controller = replacementAddress(source);
  assert.equal(state.controller, controller);
  assert.equal(state.collection, source.collection);
  assert.equal(state.verifiedThrough, 'open');
  assert.equal(state.open, true, 'The V2 sale is not open');
  assert.ok(state.transactions.open?.hash, 'Missing canonical opening proof');
  draft ??= await nativePurchaseDraft(journal, readOnly ? undefined : client, source.admin);
  if (!draft.plan) {
    assert.ok(!readOnly, 'No native acceptance purchase has been prepared');
    assert.ok(!journal.has('purchase-signed') && !journal.has('purchase-complete'), 'The native purchase plan is missing');
    const block = await client.getBlock({blockTag: 'latest'});
    const [values, nonces] = await Promise.all([
      client.multicall({allowFailure: false, blockNumber: block.number,
        contracts: ['PRICE', 'remaining', 'saleOpen'].map(functionName => ({address: controller, abi: saleAbi, functionName}))}),
      Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: source.admin, blockTag}))),
    ]);
    const [price, remaining, open] = values;
    assert.ok(price > 0n && remaining > 0n && open, 'The native acceptance purchase is unavailable');
    if (draft.name !== 'purchase') {
      const original = journal.record('purchase');
      assert.equal(original.sourceHash, digest(source), 'Orphaned purchase belongs to a different release');
      assert.equal(original.inventoryHash, inventory.idsHash, 'Orphaned purchase has a different inventory');
      assert.ok(price <= BigInt(original.value), 'The native purchase now exceeds the original price');
    }
    assert.equal(nonces[0], nonces[1], 'Resolve pending administrator transactions before native acceptance');
    const estimate = await client.estimateGas({account: source.admin, to: controller, data: callData, value: price, gas: transactionGasCap});
    const fees = boundedFees(estimate, await client.getGasPrice());
    await sameBlock(client, block);
    journal.save(draft.name, {version: 1, chainId: 11155111, collection: source.collection, controller,
      admin: source.admin, quantity: 1, unitPriceWei: price.toString(), value: price.toString(), nonce: nonces[0], fees,
      sourceHash: digest(source), inventoryHash: inventory.idsHash, openingHash: state.transactions.open.hash,
      block: Number(block.number), blockHash: block.hash});
  }
  const plan = journal.record(draft.name);
  assert.equal(plan.collection, source.collection);
  assert.equal(plan.controller, controller);
  assert.equal(plan.admin, source.admin);
  assert.equal(plan.sourceHash, digest(source), 'Native acceptance identifies a different frozen release');
  assert.equal(plan.inventoryHash, inventory.idsHash);
  assert.equal(plan.openingHash, state.transactions.open.hash);
  if (draft.name !== 'purchase') assert.ok(BigInt(plan.value) <= BigInt(journal.record('purchase').value), 'The native purchase now exceeds the original price');
  assert.ok(!journal.has('purchase-complete') || journal.has('purchase-signed'), 'The completed purchase lost its signed transaction');
  const check = async () => {
    assert.equal(await client.getChainId(), 11155111);
    const [values, balance] = await Promise.all([
      client.multicall({allowFailure: false,
        contracts: ['PRICE', 'remaining', 'saleOpen'].map(functionName => ({address: controller, abi: saleAbi, functionName}))}),
      client.getBalance({address: source.admin, blockTag: 'latest'}),
    ]);
    assert.equal(values[0].toString(), plan.value, 'The native purchase price changed');
    assert.ok(values[1] > 0n && values[2], 'The native acceptance purchase is unavailable');
    assert.ok(balance >= BigInt(plan.value) + BigInt(plan.fees.maximumFeeWei), 'Insufficient administrator balance');
    await client.call({account:source.admin, to:controller, data:callData, value:BigInt(plan.value), gas:BigInt(plan.fees.gasLimit)});
  };
  if (!journal.has('purchase-signed')) {
    assert.ok(!readOnly, 'The native acceptance purchase has not been signed');
    await check();
    assert.deepEqual(await Promise.all(['latest', 'pending'].map(blockTag => client.getTransactionCount({address: source.admin, blockTag}))),
      [plan.nonce, plan.nonce], 'The administrator nonce changed before native acceptance');
    assert.ok(BigInt(plan.fees.gasPrice) >= await client.getGasPrice(), 'The native purchase fee quote changed');
    await sameBlock(client, {number:BigInt(plan.block), hash:plan.blockHash});
    const step = {...plan.fees, nonce: plan.nonce, to: controller, value: plan.value, dataHash: keccak256(callData)};
    const raw = await sign(step, callData, {directory, admin: source.admin});
    const attempt = {raw, hash: keccak256(raw), step};
    await validateNativeAttempt(attempt, plan);
    journal.save('purchase-signed', attempt);
  }
  const attempt = journal.record('purchase-signed');
  await validateNativeAttempt(attempt, plan);
  if (!readOnly) await wait(client, [attempt], {address: source.admin, beforeBroadcast: check});
  const finalized = await client.getBlock({blockTag: 'finalized'});
  const winner = await canonicalAttempt(client, [attempt], finalized.number);
  if (!winner) return {success: false, transactionHash: attempt.hash, count: 0};
  const receipt = winner.receipt;
  assert.equal(receipt.status, '0x1', 'The native acceptance purchase reverted');
  assert.equal(receipt.from.toLowerCase(), source.admin);
  assert.equal(receipt.to.toLowerCase(), controller);
  assert.equal(BigInt(receipt.effectiveGasPrice), BigInt(plan.fees.gasPrice));
  assert.ok(BigInt(receipt.gasUsed) <= BigInt(plan.fees.gasLimit));
  const cardId = nativePurchaseCard(receipt, plan, inventory.ids);
  const prior = journal.has('purchase-complete') ? journal.record('purchase-complete') : null;
  const observedBlock = prior ? await client.getBlock({blockNumber: BigInt(prior.observedBlock)}) : finalized;
  if (prior) {
    assert.equal(prior.transactionHash, attempt.hash);
    assert.equal(prior.receiptBlockHash, receipt.blockHash);
    assert.equal(prior.cardId, cardId);
    assert.equal(observedBlock.hash, prior.observedBlockHash, 'Native ownership proof was reorganized');
    assert.ok(observedBlock.number <= finalized.number, 'Native ownership proof lost finality');
  }
  const [cardOwner, receiptOwner, order] = await client.multicall({allowFailure: false, blockNumber: observedBlock.number, contracts: [
    {address: source.collection, abi: tokenAbi, functionName: 'ownerOf', args: [BigInt(cardId)]},
    {address: source.collection, abi: tokenAbi, functionName: 'ownerOf', args: [BigInt(999_999 + cardId)]},
    {address: controller, abi: saleAbi, functionName: 'allocationOrderOf', args: [BigInt(cardId)]},
  ]});
  assert.equal(cardOwner.toLowerCase(), source.admin, 'The native card was not delivered to the administrator');
  assert.equal(receiptOwner.toLowerCase(), controller, 'The native receipt was not retained by V2');
  assert.equal(order, zeroHash, 'The native card overlaps a paid allocation');
  await sameBlock(client, observedBlock);
  if (!readOnly) journal.save('purchase-complete', {transactionHash: attempt.hash, receiptBlockHash: receipt.blockHash, cardId,
    observedBlock: Number(observedBlock.number), observedBlockHash: observedBlock.hash});
  return {success: true, transactionHash: attempt.hash, count: 1};
}

export async function runNativeAcceptance(action = 'run') {
  assert.ok(['run', 'verify', 'abandon'].includes(action), 'Use run, verify or abandon');
  privateDirectory(replacementDirectory, root, 'existing');
  privateDirectory(nativeAcceptanceDirectory, root, action === 'run' ? 'create' : 'existing');
  return withMetadataLock(resolve(replacementDirectory, 'operation.lock'), () =>
    withMetadataLock(resolve(nativeAcceptanceDirectory, 'operation.lock'), async () => {
      const journal = replacementJournal(nativeAcceptanceDirectory);
      if (action === 'abandon') return withAdminNonceLock(() => abandonNativePurchase(journal));
      const client = provider();
      let draft;
      const run = () => nativeAcceptance({client, release: new ReplacementRelease({client, journal: replacementJournal(replacementDirectory)}),
        journal, readOnly: action === 'verify', draft});
      if (action === 'verify') return run();
      return withAdminNonceLock(run, client, async () => {
        draft = await nativePurchaseDraft(journal, client);
        return draft.plan?.nonce ?? Infinity;
      });
    }));
}

export async function nativeAcceptanceCommand(action, run = runNativeAcceptance, output = console.log) {
  const result = await run(action);
  output(JSON.stringify(result, null, 2));
  return action === 'verify' && !result.success ? 1 : 0;
}

if (import.meta.main) {
  try {
    assert.ok(process.argv.length <= 3, 'Use run, verify or abandon');
    process.exitCode = await nativeAcceptanceCommand(process.argv[2] ?? 'run');
  } catch (error) {console.error(safeFailure(error)); process.exitCode = 1;}
}
