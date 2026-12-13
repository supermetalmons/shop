import assert from 'node:assert/strict';
import {existsSync, lstatSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs, parseEnv} from 'node:util';
import {createPublicClient, encodeFunctionData, http, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, zeroAddress} from 'viem';
import {mainnet, sepolia} from 'viem/chains';
import mainnetCollection from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import sepoliaCollection from '../../releases/dmx-sepolia-v3/collection-deployment.json' with {type: 'json'};
import mainnetController from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import sepoliaController from '../../releases/dmx-sale-sepolia-v2/verification.json' with {type: 'json'};
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {writeJsonOnce} from '../shared/durableJsonJournal.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {boundedFees, perTxCap} from '../dmx-sale/deployment.mjs';
import {root} from '../dmx-sale/controller-build.mjs';
import {mainnetSaleRelease} from '../dmx-sale/mainnet-controller.mjs';
import {mainnetFeeQuote, mainnetFeesWithinBudget} from '../dmx-sale/mainnet-transactions.mjs';
import {canonicalAttempt, waitForWinner} from '../dmx-sale/releaseRecovery.mjs';
import {withRedemptionNonce} from '../dmx-sale/releaseNonce.mjs';
import {withMainnetNonce} from '../dmx-sale/adminNonce.mjs';
import {signMainnetAdmin, signSepoliaAdmin} from '../dmx-sale/signing.mjs';

const activationGasCap = 200_000n;
export const activationAbi = parseAbi([
  'function owner() view returns(address)', 'function pendingOwner() view returns(address)',
  'function collection() view returns(address)', 'function quoteSigner() view returns(address)',
  'function renderer() view returns(address)', 'function mintingPaused() view returns(bool)',
  'function redemptionsPaused() view returns(bool)', 'function MAX_BATCH_SIZE() view returns(uint256)',
  'function MAX_AUTHORIZATION_LIFETIME() view returns(uint256)', 'function saleOpen() view returns(bool)',
  'function PRICE() view returns(uint256)', 'function allocationOperator() view returns(address)',
  'function predecessor() view returns(address)', 'function initialCount() view returns(uint256)',
  'function pricingRevision() view returns(uint256)',
  'function setRedemptionsPaused(bool)',
]);
export const activationData = encodeFunctionData({abi: activationAbi, functionName: 'setRedemptionsPaused', args: [false]});

export function activationPin(network, mainnetRelease = mainnetController) {
  assert.ok(network === 'sepolia' || network === 'mainnet', 'Choose sepolia or mainnet');
  const collection = network === 'mainnet' ? mainnetCollection.collection : sepoliaCollection;
  const controller = network === 'mainnet' ? mainnetRelease : sepoliaController;
  const v3 = network === 'mainnet' && controller.controller !== mainnetController.controller;
  if (v3) {
    assert.equal(controller.collection, collection.contractAddress);
    assert.equal(controller.controllerOwner, collection.admin);
  }
  return {network, chainId: collection.chainId, collection: collection.contractAddress, controller: controller.controller,
    ...(v3 && {predecessor: mainnetController.controller}),
    admin: collection.admin, quoteSigner: collection.quoteSigner, collectionRuntime: collection.runtimeKeccak256,
    controllerRuntime: controller.runtimeKeccak256 ?? controller.runtimeHash};
}

export function activeActivationPin(network, settings, readRelease) {
  return network === 'mainnet' ? activationPin(network, mainnetSaleRelease(settings, readRelease)) : activationPin(network);
}

function activationJournal(directory) {
  const path = name => resolve(directory, `${name}.json`);
  return {
    directory,
    has: name => existsSync(path(name)),
    record: name => {
      const stat = lstatSync(path(name));
      assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe activation journal');
      return JSON.parse(readFileSync(path(name), 'utf8'));
    },
    save: (name, value) => writeJsonOnce(path(name), value),
  };
}

async function stableBlock(client, block) {
  assert.equal((await client.getBlock({blockNumber: block.number})).hash, block.hash, 'Activation snapshot reorganized');
}

export async function readActivationState(client, pin, blockTag = 'latest') {
  assert.equal(await client.getChainId(), pin.chainId, 'Wrong activation chain');
  const block = typeof blockTag === 'object' ? blockTag : await client.getBlock({blockTag});
  const tokenFields = ['owner', 'pendingOwner', 'quoteSigner', 'renderer', 'mintingPaused', 'redemptionsPaused',
    'MAX_BATCH_SIZE', 'MAX_AUTHORIZATION_LIFETIME'];
  const saleFields = ['owner', 'pendingOwner', 'collection', 'saleOpen', 'PRICE', 'allocationOperator'];
  if (pin.predecessor) saleFields.push('predecessor', 'initialCount', 'pricingRevision');
  const [tokenCode, saleCode, values] = await Promise.all([
    client.getCode({address: pin.collection, blockNumber: block.number}),
    client.getCode({address: pin.controller, blockNumber: block.number}),
    client.multicall({allowFailure: false, blockNumber: block.number, contracts: [
      ...tokenFields.map(functionName => ({address: pin.collection, abi: activationAbi, functionName})),
      ...saleFields.map(functionName => ({address: pin.controller, abi: activationAbi, functionName})),
    ]}),
  ]);
  assert.equal(keccak256(tokenCode), pin.collectionRuntime, 'DMX collection runtime changed');
  assert.equal(keccak256(saleCode), pin.controllerRuntime, 'DMX controller runtime changed');
  const [owner, pendingOwner, signer, renderer, mintingPaused, redemptionsPaused, batchSize, lifetime,
    controllerOwner, controllerPendingOwner, collection, saleOpen, price, allocator, predecessor, initialCount, revision] = values;
  assert.equal(owner.toLowerCase(), pin.controller, 'The active controller must own the collection');
  assert.equal(pendingOwner, zeroAddress, 'Collection ownership transfer is pending');
  assert.equal(controllerOwner.toLowerCase(), pin.admin, 'Unexpected controller administrator');
  assert.equal(controllerPendingOwner, zeroAddress, 'Controller ownership transfer is pending');
  assert.equal(collection.toLowerCase(), pin.collection, 'The controller identifies a different collection');
  assert.equal(signer.toLowerCase(), pin.quoteSigner, 'DMX authorization signer changed');
  assert.equal(batchSize, 50n);
  assert.equal(lifetime, 600n);
  assert.equal(typeof mintingPaused, 'boolean');
  assert.equal(typeof redemptionsPaused, 'boolean');
  assert.equal(typeof saleOpen, 'boolean');
  if (pin.predecessor) {
    assert.equal(predecessor.toLowerCase(), pin.predecessor, 'Unexpected V3 predecessor');
    assert.ok(initialCount > 0n && initialCount <= 499n && revision > 0n, 'V3 handoff is incomplete');
  }
  await stableBlock(client, block);
  return {block: Number(block.number), blockHash: block.hash, redemptionsPaused,
    controls: {renderer: renderer.toLowerCase(), mintingPaused, saleOpen, priceWei: price.toString(), allocator: allocator.toLowerCase(),
      ...(pin.predecessor && {pricingRevision: revision.toString(), initialCount: Number(initialCount)})}};
}

function validateActivationPlan(plan, pin) {
  assert.equal(plan.version, 1);
  assert.deepEqual(plan.pin, pin, 'Activation plan identifies a different deployment');
  assert.match(plan.maximumFeeWei, /^[1-9][0-9]*$/);
  assert.ok(pin.chainId === 1 || BigInt(plan.maximumFeeWei) <= perTxCap, 'Sepolia fee ceiling exceeded');
  assert.equal(plan.baseline.redemptionsPaused, true);
  assert.ok(Number.isSafeInteger(plan.baseline.block) && plan.baseline.block > 0);
  assert.match(plan.baseline.blockHash, /^0x[0-9a-f]{64}$/i);
  const step = plan.step;
  assert.equal(step.to, pin.controller);
  assert.equal(step.value, '0');
  assert.equal(step.dataHash, keccak256(activationData));
  assert.ok(Number.isSafeInteger(step.nonce) && step.nonce >= 0);
  assert.ok(BigInt(step.gasLimit) > 0n && BigInt(step.gasLimit) <= activationGasCap);
  const price = BigInt(pin.chainId === 1 ? step.maxFeePerGas : step.gasPrice);
  assert.ok(price > 0n);
  assert.equal((BigInt(step.gasLimit) * price).toString(), step.maximumFeeWei);
  assert.ok(BigInt(step.maximumFeeWei) <= BigInt(plan.maximumFeeWei), 'Activation exceeds the frozen fee ceiling');
  if (pin.chainId === 1) assert.ok(BigInt(step.maxPriorityFeePerGas) >= 0n && BigInt(step.maxPriorityFeePerGas) <= price);
  return plan;
}

export async function validateActivationAttempt(attempt, plan) {
  validateActivationPlan(plan, plan.pin);
  assert.deepEqual(attempt.step, plan.step);
  assert.equal(attempt.hash, keccak256(attempt.raw));
  const tx = parseTransaction(attempt.raw);
  assert.equal(tx.type, plan.pin.chainId === 1 ? 'eip1559' : 'legacy');
  assert.equal(tx.chainId, plan.pin.chainId);
  assert.equal((await recoverTransactionAddress({serializedTransaction: attempt.raw})).toLowerCase(), plan.pin.admin);
  assert.equal(tx.to?.toLowerCase(), plan.pin.controller);
  assert.equal(tx.nonce, plan.step.nonce);
  assert.equal(tx.value ?? 0n, 0n);
  assert.equal(tx.data, activationData);
  assert.equal(tx.gas?.toString(), plan.step.gasLimit);
  assert.deepEqual(tx.accessList ?? [], []);
  if (plan.pin.chainId === 1) {
    assert.equal(tx.maxFeePerGas?.toString(), plan.step.maxFeePerGas);
    assert.equal(tx.maxPriorityFeePerGas?.toString(), plan.step.maxPriorityFeePerGas);
  } else assert.equal(tx.gasPrice?.toString(), plan.step.gasPrice);
}

export class DmxRedemptionActivation {
  constructor({client, pin, journal, directory, sign, discover, wait = waitForWinner}) {
    Object.assign(this, {client, pin, journal, directory, sign, discover, wait});
  }

  async identity() {
    const config = await this.discover();
    assert.equal(config.chainId, this.pin.chainId);
    assert.equal(config.collectionAddress, this.pin.collection, 'The storefront collection changed');
    assert.equal(config.controllerAddress, this.pin.controller, 'The storefront controller changed');
    if (this.pin.predecessor) assert.equal(config.v3, true, 'The storefront has not enabled the V3 controller');
  }

  plan() { return validateActivationPlan(this.journal.record('plan'), this.pin); }

  async prepare(maximumFeeWei) {
    await this.identity();
    if (this.journal.has('plan')) {
      const plan = this.plan();
      if (maximumFeeWei !== undefined) assert.equal(maximumFeeWei, plan.maximumFeeWei, 'The original activation budget is frozen');
      return plan;
    }
    assert.ok(!this.journal.has('activate-signed') && !this.journal.has('activation-complete'), 'The original activation plan is missing');
    assert.match(maximumFeeWei ?? '', /^[1-9][0-9]*$/, 'Provide --maximum-fee-wei');
    const baseline = await readActivationState(this.client, this.pin, 'finalized');
    const latest = await readActivationState(this.client, this.pin);
    assert.ok(baseline.redemptionsPaused && latest.redemptionsPaused, 'DMX redemptions are already active');
    assert.deepEqual(latest.controls, baseline.controls, 'Collection controls are not finalized');
    const [nonces, estimate] = await Promise.all([
      Promise.all(['latest', 'pending'].map(blockTag => this.client.getTransactionCount({address: this.pin.admin, blockTag}))),
      this.client.estimateGas({account: this.pin.admin, to: this.pin.controller, data: activationData, value: 0n}),
    ]);
    assert.equal(nonces[0], nonces[1], 'Resolve pending administrator transactions before activation');
    assert.ok(estimate > 0n && estimate <= activationGasCap);
    const fees = this.pin.chainId === 1
      ? mainnetFeesWithinBudget(estimate, await mainnetFeeQuote(this.client), maximumFeeWei,
        await this.client.getBalance({address: this.pin.admin}), activationGasCap)
      : boundedFees(estimate, await this.client.getGasPrice(), activationGasCap);
    const plan = {version: 1, pin: this.pin, baseline, maximumFeeWei, step: {...fees, nonce: nonces[0],
      to: this.pin.controller, value: '0', dataHash: keccak256(activationData)}};
    validateActivationPlan(plan, this.pin);
    await this.checkOffer(plan);
    this.journal.save('plan', plan);
    return plan;
  }

  async checkOffer(plan) {
    await this.identity();
    const state = await readActivationState(this.client, this.pin);
    assert.ok(state.redemptionsPaused, 'DMX redemptions were activated outside this journal');
    assert.deepEqual(state.controls, plan.baseline.controls, 'Unrelated DMX controls changed');
    assert.equal((await this.client.getBlock({blockNumber: BigInt(plan.baseline.block)})).hash, plan.baseline.blockHash,
      'The frozen activation baseline reorganized');
    const [balance, estimate] = await Promise.all([
      this.client.getBalance({address: this.pin.admin}),
      this.client.estimateGas({account: this.pin.admin, to: this.pin.controller, data: activationData, value: 0n}),
    ]);
    assert.ok(balance >= BigInt(plan.step.maximumFeeWei), 'Administrator balance is below the frozen gas budget');
    assert.ok(estimate <= BigInt(plan.step.gasLimit), 'Activation gas estimate exceeds the frozen limit');
    if (this.pin.chainId === 1) {
      const [pending, priority] = await Promise.all([this.client.getBlock({blockTag: 'pending'}), this.client.estimateMaxPriorityFeePerGas()]);
      assert.ok(BigInt(plan.step.maxFeePerGas) >= pending.baseFeePerGas + priority, 'Activation fee quote expired');
    } else assert.ok(BigInt(plan.step.gasPrice) >= await this.client.getGasPrice(), 'Activation fee quote expired');
    await this.client.call({account: this.pin.admin, to: this.pin.controller, data: activationData,
      value: 0n, gas: BigInt(plan.step.gasLimit)});
  }

  async activate() {
    const plan = this.plan();
    if (this.pin.chainId === 1) return withMainnetNonce({journal: this.journal, name: 'activate', admin: this.pin.admin,
      step: plan.step}, () => this.activateReserved(plan));
    return this.activateReserved(plan);
  }

  async activateReserved(plan) {
    if (!this.journal.has('activate-signed')) {
      await this.checkOffer(plan);
      const nonces = await Promise.all(['latest', 'pending'].map(blockTag => this.client.getTransactionCount({address: this.pin.admin, blockTag})));
      assert.deepEqual(nonces, [plan.step.nonce, plan.step.nonce], 'Administrator nonce changed before activation');
      const raw = await this.sign(plan.step, activationData, {directory: this.directory, admin: this.pin.admin});
      const attempt = {raw, hash: keccak256(raw), step: plan.step};
      await validateActivationAttempt(attempt, plan);
      this.journal.save('activate-signed', attempt);
    }
    const attempt = this.journal.record('activate-signed');
    await validateActivationAttempt(attempt, plan);
    await this.wait(this.client, [attempt], {address: this.pin.admin, chainId: this.pin.chainId,
      timeoutMs: 55_000, beforeBroadcast: () => this.checkOffer(plan)});
    const result = await this.verify();
    if (result.complete) this.journal.save('activation-complete', result);
    return result;
  }

  async verify({historical = false} = {}) {
    const plan = this.plan();
    if (historical) {
      assert.deepEqual(this.pin, activationPin('mainnet'), 'Only a completed V2 mainnet activation can be checked historically');
      assert.ok(this.journal.has('activation-complete'), 'Missing completed V2 mainnet activation');
    } else await this.identity();
    assert.ok(!this.journal.has('activation-complete') || this.journal.has('activate-signed'), 'The completed activation lost its signed transaction');
    if (!this.journal.has('activate-signed')) return {complete: false, chainId: this.pin.chainId, prepared: true};
    const attempt = this.journal.record('activate-signed');
    await validateActivationAttempt(attempt, plan);
    const finalized = await this.client.getBlock({blockTag: 'finalized'});
    const winner = await canonicalAttempt(this.client, [attempt], finalized.number);
    if (!winner) {
      assert.ok(!historical, 'Original V2 activation is not finalized');
      const head = await this.client.getBlock({blockTag: 'latest'});
      const included = await canonicalAttempt(this.client, [attempt], head.number);
      if (included) assert.equal(included.receipt.status, '0x1', 'Redemption activation reverted');
      return {complete: false, chainId: this.pin.chainId, transactionHash: attempt.hash, included: !!included,
        confirmations: included ? Number(head.number - BigInt(included.receipt.blockNumber) + 1n) : 0};
    }
    const receipt = winner.receipt;
    assert.equal(receipt.status, '0x1', 'Redemption activation reverted');
    assert.equal(receipt.from.toLowerCase(), this.pin.admin);
    assert.equal(receipt.to.toLowerCase(), this.pin.controller);
    assert.ok(BigInt(receipt.gasUsed) <= BigInt(plan.step.gasLimit));
    const fee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
    assert.ok(fee <= BigInt(plan.step.maximumFeeWei), 'Actual activation fee exceeds its frozen limit');
    const inclusion = await this.client.getBlock({blockNumber: BigInt(receipt.blockNumber)});
    const state = await readActivationState(this.client, this.pin, historical ? inclusion : finalized);
    assert.equal(state.redemptionsPaused, false, 'Redemption activation is not finalized');
    assert.deepEqual(state.controls, plan.baseline.controls, 'Unrelated DMX controls changed');
    await stableBlock(this.client, finalized);
    assert.equal(inclusion.hash, receipt.blockHash, 'Activation receipt reorganized');
    assert.equal((await this.client.getBlock({blockNumber: BigInt(plan.baseline.block)})).hash, plan.baseline.blockHash,
      'The frozen activation baseline reorganized');
    const result = {complete: true, chainId: this.pin.chainId, collection: this.pin.collection, controller: this.pin.controller,
      transactionHash: attempt.hash, block: Number(BigInt(receipt.blockNumber)), blockHash: receipt.blockHash,
      feeWei: fee.toString(), redemptionsPaused: false, saleOpen: state.controls.saleOpen};
    if (historical) {
      assert.deepEqual(result, this.journal.record('activation-complete'), 'Historical activation evidence changed');
      return {...result, historical: true};
    }
    return result;
  }
}

export function activationProvider(network) {
  const allowed = ['ETHEREUM_TAROT_MAINNET_RPC_URL', 'ETHEREUM_TAROT_RPC_URL', 'ALCHEMY_API_KEY'];
  for (const name of ['.env.local', '.env']) {
    const file = resolve(root, name);
    if (!existsSync(file)) continue;
    const values = parseEnv(readFileSync(file, 'utf8'));
    for (const key of allowed) if (process.env[key] === undefined && values[key] !== undefined) process.env[key] = values[key];
  }
  const chain = network === 'mainnet' ? mainnet : sepolia;
  const url = process.env[network === 'mainnet' ? 'ETHEREUM_TAROT_MAINNET_RPC_URL' : 'ETHEREUM_TAROT_RPC_URL'] ||
    (process.env.ALCHEMY_API_KEY && `https://eth-${network}.g.alchemy.com/v2/${encodeURIComponent(process.env.ALCHEMY_API_KEY)}`);
  assert.ok(url && new URL(url).protocol === 'https:', 'Configure the network HTTPS RPC');
  return createPublicClient({chain, cacheTime: 0, transport: http(url, {timeout: 20_000, retryCount: 1})});
}

async function discoverActivationConfig(network, fetcher = fetch) {
  const path = network === 'mainnet' ? '/ethereum/dmx-sale/mainnet/state' : '/ethereum/dmx-sale/config';
  const response = await fetcher(`https://api.mons.shop${path}`, {headers: {Origin: 'https://mons.shop'},
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20_000)});
  assert.ok(response.ok, 'The active DMX configuration is unavailable');
  return response.json();
}

async function activationCommand(args = process.argv.slice(2)) {
  const {positionals, values} = parseArgs({args, allowPositionals: true, options: {
    network: {type: 'string'}, directory: {type: 'string'}, 'maximum-fee-wei': {type: 'string'},
    'historical-v2': {type: 'boolean'},
  }});
  const [action] = positionals;
  assert.ok(positionals.length === 1 && ['prepare', 'activate', 'verify', 'status'].includes(action), 'Use status, prepare, activate or verify');
  const historical = values['historical-v2'] === true;
  assert.ok(!historical || values.network === 'mainnet' && action === 'verify', 'Use --historical-v2 only for read-only mainnet verification');
  const pin = historical ? activationPin('mainnet') : activeActivationPin(values.network);
  assert.ok(action === 'prepare' || values['maximum-fee-wei'] === undefined, 'The gas budget is frozen by prepare');
  if (action === 'status') {
    assert.equal(values.directory, undefined, 'Status reads the configured controller directly');
    const client = activationProvider(pin.network);
    const operation = new DmxRedemptionActivation({client, pin, discover: () => discoverActivationConfig(pin.network)});
    await operation.identity();
    return {chainId: pin.chainId, collection: pin.collection, controller: pin.controller,
      ...await readActivationState(client, pin, 'finalized')};
  }
  const directory = resolve(root, values.directory || `.operations/dmx-redemption-${pin.network}-${pin.predecessor ? 'v3' : 'v1'}`);
  privateDirectory(directory, root, action === 'prepare' ? 'create' : 'existing');
  const client = activationProvider(pin.network);
  const journal = activationJournal(directory);
  const run = async () => {
    const operation = new DmxRedemptionActivation({client, pin, directory,
      journal, sign: pin.chainId === 1 ? signMainnetAdmin : signSepoliaAdmin,
      discover: () => discoverActivationConfig(pin.network)});
    const result = action === 'prepare' ? await operation.prepare(values['maximum-fee-wei']) :
      action === 'verify' ? await operation.verify({historical}) : await operation.activate();
    return action === 'prepare' ? {prepared: true, chainId: pin.chainId, directory, controller: pin.controller,
      maximumFeeWei: result.step.maximumFeeWei, nonce: result.step.nonce} : result;
  };
  if (action === 'verify') return run();
  return withMetadataLock(resolve(directory, 'operation.lock'), () =>
    pin.chainId === 11155111 && (action === 'activate' || !journal.has('plan'))
      ? withRedemptionNonce(client, directory, 'activate-signed', run) : run());
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await activationCommand(), null, 2)); }
  catch (error) { console.error(error.name === 'AssertionError' ? error.message : 'DMX activation failed; inspect the private operation and retry.'); process.exitCode = 1; }
}
