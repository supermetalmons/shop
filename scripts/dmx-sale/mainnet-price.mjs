import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {encodeFunctionData, keccak256, parseAbi, parseEventLogs} from 'viem';
import {DMX_MAINNET_MINT_PRICE_WEI} from '../../shared/ethereum/dmxSale.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {checkSaleState, pin, publicDirectory} from './mainnet-public-quote.mjs';
import {verifyRecordedOpening} from './mainnet-public.mjs';
import {admin, digest, mainnetProvider, root, safeMainnetFailure, sameBlock, unitPriceWei} from './mainnet-state.mjs';
import {checkMainnetOffer, mainnetFeeQuote, mainnetFeesWithinBudget, readAttempts, runMainnetTransaction,
  validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {replacementJournal} from './replacement.mjs';
import {signMainnetAdmin} from './signing.mjs';

const maximumOperationFeeWei = 1_000_000_000_000_000n;
const targetPriceWei = '130000000000000000';
const directory = resolve(root, '.operations/dmx-sale-mainnet-price-v1');
const priceAbi = parseAbi(['function setPrice(uint256 unitPriceWei)', 'event PriceUpdated(uint256 previousPrice,uint256 newPrice)']);
const data = encodeFunctionData({abi: priceAbi, functionName: 'setPrice', args: [BigInt(targetPriceWei)]});
const hashPattern = /^0x[0-9a-f]{64}$/;

function checkBudget(maximumFeeWei) {
  assert.match(maximumFeeWei, /^[1-9][0-9]*$/);
  assert.ok(BigInt(maximumFeeWei) <= maximumOperationFeeWei, 'Price update exceeds its approved 0.001 ETH gas ceiling');
}

function loadPlan(journal, planId) {
  assert.match(planId ?? '', /^[0-9a-f]{64}$/, 'Supply the prepared --plan-id');
  const plan = journal.record('plan-' + planId);
  assert.equal(digest(plan), planId);
  assert.equal(plan.version, 1); assert.equal(plan.chainId, 1); assert.equal(plan.admin, admin);
  assert.equal(plan.controller, pin.controller); assert.equal(plan.collection, pin.collection);
  assert.equal(plan.previousPriceWei, unitPriceWei); assert.equal(plan.newPriceWei, targetPriceWei);
  assert.equal(plan.step.to, pin.controller); assert.equal(plan.step.value, '0'); assert.equal(plan.step.dataHash, keccak256(data));
  assert.ok(Number.isSafeInteger(plan.step.nonce) && plan.step.nonce >= 0);
  checkBudget(plan.maximumFeeWei);
  assert.equal(BigInt(plan.step.maximumFeeWei), BigInt(plan.step.gasLimit) * BigInt(plan.step.maxFeePerGas));
  assert.ok(BigInt(plan.step.maximumFeeWei) > 0n && BigInt(plan.step.maximumFeeWei) <= BigInt(plan.maximumFeeWei));
  for (const anchor of [plan.opening, plan.baseline]) {
    assert.ok(Number.isSafeInteger(anchor.block) && anchor.block > 0); assert.match(anchor.blockHash, hashPattern);
  }
  assert.match(plan.opening.hash, hashPattern);
  assert.ok(plan.baseline.block >= plan.opening.block);
  return plan;
}

function fixedControls(state) {
  assert.equal(state.redemptionsPaused, false, 'Inventory redemption must remain active');
  const {priceWei, ...controls} = state.controls;
  return controls;
}

export function requirePriceEvent(receipt, proof) {
  assert.equal(receipt.transactionHash, proof.hash); assert.equal(receipt.blockHash, proof.blockHash);
  assert.equal(receipt.logs.length, 1, 'The price update must emit only its price event');
  assert.equal(receipt.logs[0].address.toLowerCase(), pin.controller);
  const events = parseEventLogs({abi: priceAbi, eventName: 'PriceUpdated', logs: receipt.logs});
  assert.equal(events.length, 1, 'Missing controller PriceUpdated event');
  assert.equal(events[0].args.previousPrice, BigInt(unitPriceWei));
  assert.equal(events[0].args.newPrice, BigInt(targetPriceWei));
}

export class MainnetPriceOperation {
  constructor({client, journal, readState = checkSaleState, opening = verifyRecordedOpening,
    sign = signMainnetAdmin, run = runMainnetTransaction}) {
    Object.assign(this, {client, journal, readState, opening, sign, run});
  }

  async statesAtPrice(expected) {
    const [latestBlock, finalBlock] = await Promise.all(['latest', 'finalized'].map(blockTag => this.client.getBlock({blockTag})));
    const [latest, finalized] = await Promise.all([latestBlock, finalBlock].map(block => this.readState(this.client, block, true, expected)));
    assert.deepEqual(fixedControls(latest), fixedControls(finalized), 'A mainnet sale control has an unfinalized change');
    return {latest, finalized};
  }

  async prepare(maximumFeeWei = maximumOperationFeeWei.toString()) {
    checkBudget(maximumFeeWei);
    if (this.journal.has('price-signed')) {
      const {planId} = this.journal.record('price-signed');
      const plan = loadPlan(this.journal, planId);
      assert.equal(plan.maximumFeeWei, maximumFeeWei, 'Resume the approved price plan and its original gas budget');
      return {planId, plan};
    }
    assert.equal(DMX_MAINNET_MINT_PRICE_WEI, targetPriceWei, 'The application price policy differs from the approved update');
    const opening = await this.opening(this.client);
    const {finalized} = await this.statesAtPrice(unitPriceWei);
    const [estimate, quote, balance, nonces] = await Promise.all([
      this.client.estimateGas({account: admin, to: pin.controller, data, value: 0n}), mainnetFeeQuote(this.client),
      this.client.getBalance({address: admin}), Promise.all(['latest', 'pending'].map(blockTag =>
        this.client.getTransactionCount({address: admin, blockTag}))),
    ]);
    assert.equal(nonces[0], nonces[1], 'Resolve pending administrator transactions before changing price');
    const fees = mainnetFeesWithinBudget(estimate, quote, maximumFeeWei, balance);
    const step = {...fees, nonce: nonces[0], to: pin.controller, value: '0', dataHash: keccak256(data)};
    await checkMainnetOffer(this.client, admin, step, data);
    const plan = {version: 1, chainId: 1, admin, collection: pin.collection, controller: pin.controller,
      previousPriceWei: unitPriceWei, newPriceWei: targetPriceWei, maximumFeeWei,
      opening: {hash: opening.hash, block: opening.block, blockHash: opening.blockHash},
      baseline: {block: finalized.block, blockHash: finalized.blockHash, controls: fixedControls(finalized)},
      availableBalanceWei: balance.toString(), quote, step};
    const planId = digest(plan);
    this.journal.save('plan-' + planId, plan);
    loadPlan(this.journal, planId);
    return {planId, plan};
  }

  async apply(requestedId) {
    const signedId = this.journal.has('price-signed') ? this.journal.record('price-signed').planId : undefined;
    if (signedId && requestedId) assert.equal(requestedId, signedId, 'Recover the original signed price update');
    const planId = requestedId ?? signedId;
    const plan = loadPlan(this.journal, planId);
    const check = async () => {
      assert.equal(DMX_MAINNET_MINT_PRICE_WEI, targetPriceWei);
      const opening = await this.opening(this.client);
      assert.equal(opening.hash, plan.opening.hash); assert.equal(opening.blockHash, plan.opening.blockHash);
      const {latest} = await this.statesAtPrice(unitPriceWei);
      assert.deepEqual(fixedControls(latest), plan.baseline.controls);
      assert.equal((await this.client.getBlock({blockNumber: BigInt(plan.baseline.block)})).hash, plan.baseline.blockHash);
      await checkMainnetOffer(this.client, admin, plan.step, data);
    };
    const journal = {...this.journal, save: (name, value) =>
      this.journal.save(name, name === 'price-signed' ? {...value, planId} : value)};
    await this.run({client: this.client, journal, name: 'price', admin, step: plan.step, data,
      maximumFeeWei: plan.maximumFeeWei, sign: (step, payload) => this.sign(step, payload, {directory, admin}),
      beforeSign: check, beforeBroadcast: check});
    const result = await this.verify();
    if (result.complete && !this.journal.has('price-complete')) this.journal.save('price-complete', result);
    return result;
  }

  async verify() {
    if (!this.journal.has('price-signed')) return {chainId: 1, complete: false, signed: false};
    const {planId} = this.journal.record('price-signed');
    const plan = loadPlan(this.journal, planId);
    const attempts = readAttempts('price', this.journal);
    assert.equal(attempts.length, 1, 'Only the original one-transaction price journal is supported');
    assert.equal(attempts[0].admin, admin); assert.deepEqual(attempts[0].step, plan.step);
    await validateMainnetRaw(attempts[0].raw, admin, plan.step, data, plan.maximumFeeWei);
    const proof = await verifyMainnetAttempt(this.client, attempts, true);
    if (!proof) {
      const included = await verifyMainnetAttempt(this.client, attempts);
      return {chainId: 1, complete: false, signed: true, transactionHash: attempts[0].hash, confirmed: !!included};
    }
    const [receipt, inclusion, baseline, opening] = await Promise.all([
      this.client.getTransactionReceipt({hash: proof.hash}),
      ...[proof, plan.baseline, plan.opening].map(anchor => this.client.getBlock({blockNumber: BigInt(anchor.block)})),
    ]);
    requirePriceEvent(receipt, proof);
    assert.equal(inclusion.hash, proof.blockHash); assert.equal(baseline.hash, plan.baseline.blockHash);
    assert.equal(opening.hash, plan.opening.blockHash); assert.ok(proof.block > plan.opening.block);
    const atReceipt = await this.readState(this.client, inclusion, true, targetPriceWei);
    const {latest, finalized} = await this.statesAtPrice(targetPriceWei);
    for (const state of [atReceipt, latest, finalized]) assert.deepEqual(fixedControls(state), plan.baseline.controls);
    await sameBlock(this.client, inclusion);
    return {complete: true, chainId: 1, controller: pin.controller, previousPriceWei: unitPriceWei,
      newPriceWei: targetPriceWei, transactionValueWei: '0', maximumFeeWei: plan.maximumFeeWei, feeWei: proof.feeWei,
      proof, latest: {block: latest.block, blockHash: latest.blockHash, priceWei: latest.controls.priceWei},
      finalized: {block: finalized.block, blockHash: finalized.blockHash, priceWei: finalized.controls.priceWei}};
  }
}

async function command(args) {
  const {values, positionals} = parseArgs({args, allowPositionals: true, options: {
    'maximum-fee-wei': {type: 'string'}, 'plan-id': {type: 'string'}}});
  const action = positionals[0];
  assert.ok(positionals.length === 1 && ['prepare', 'apply', 'verify'].includes(action));
  assert.ok(action === 'prepare' || values['maximum-fee-wei'] === undefined);
  assert.ok(action === 'apply' || values['plan-id'] === undefined);
  privateDirectory(directory, root, action === 'prepare' ? 'create' : 'existing');
  privateDirectory(publicDirectory, root, 'existing');
  const client = mainnetProvider();
  assert.equal(await client.getChainId(), 1);
  const operation = new MainnetPriceOperation({client, journal: replacementJournal(directory)});
  if (action === 'verify') return operation.verify();
  return withMetadataLock(resolve(publicDirectory, '.mainnet.lock'), () =>
    action === 'prepare' ? operation.prepare(values['maximum-fee-wei']) : operation.apply(values['plan-id']));
}

if (import.meta.main) command(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => {console.error(safeMainnetFailure(error)); process.exitCode = 1;});
