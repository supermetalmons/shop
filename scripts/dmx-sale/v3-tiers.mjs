import assert from 'node:assert/strict';
import {lstatSync, readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {isDeepStrictEqual, parseArgs} from 'node:util';
import {encodeFunctionData, isAddress, keccak256, parseEventLogs, zeroAddress, zeroHash} from 'viem';
import {matchingRuntime} from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import {validDmxUnitPrice} from '../../shared/ethereum/dmxSale.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {createD1MaintenanceRunner} from '../shared/d1MaintenanceRunner.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {replacementJournal} from './adminNonce.mjs';
import {admin, collection, collectionAbi, digest, mainnetProvider, root, sameBlock} from './mainnet-state.mjs';
import {checkMainnetOffer, mainnetFeeQuote, mainnetFeesWithinBudget, readAttempts, runMainnetTransaction,
  validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {signMainnetAdmin} from './signing.mjs';
import {poolHash, v2} from './v3-inventory.mjs';
import {buildProofs, storeProofs} from './v3-proofs.mjs';
import {frozenV3Source} from './v3-source.mjs';

const releaseDirectory = resolve(root, '.operations/dmx-sale-mainnet-v3');
const operationRoot = resolve(releaseDirectory, 'tiers');
const configureName = round => round ? 'configure-retry-' + round : 'configure';
const listKey = (tierId, hash) => 'list-' + tierId + '-' + hash;
const validCount = n => Number.isInteger(n) && n >= 0 && n <= 499;
const validRevision = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 1n << 256n;
const terms = ({unitPriceWei, walletAllowance, totalCap, paused, tiers}) => ({unitPriceWei, walletAllowance, totalCap,
  paused, tiers: tiers.map(({tierId, root, unitPriceWei, cap, enabled}) => ({tierId, root, unitPriceWei, cap, enabled}))});

function fields(value, allowed) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)), 'Unexpected tier configuration field');
}

export function proposedTiers(controller, current, config) {
  fields(config, ['expectedRevision', 'unitPriceWei', 'walletAllowance', 'totalCap', 'paused', 'edits']);
  assert.ok(validRevision(config.expectedRevision) && config.expectedRevision === current.revision, 'Pricing revision changed');
  const {expectedRevision, edits = [], ...controls} = config;
  const proposed = {...terms(current), ...controls};
  assert.ok(validDmxUnitPrice(proposed.unitPriceWei, true) && validCount(proposed.walletAllowance) &&
    validCount(proposed.totalCap) && proposed.totalCap >= current.totalUsed && typeof proposed.paused === 'boolean',
  'Invalid global price or discount limits');
  assert.ok(Array.isArray(edits) && edits.length <= 8);
  const changed = new Set();
  const lists = {};
  for (const edit of edits) {
    fields(edit, ['tierId', 'wallets', 'unitPriceWei', 'cap', 'enabled']);
    const {tierId, wallets, ...values} = edit;
    assert.ok(Number.isInteger(tierId) && tierId >= 0 && tierId < 8 && !changed.has(tierId), 'Unexpected or repeated tier');
    changed.add(tierId);
    const tier = proposed.tiers[tierId];
    Object.assign(tier, values);
    if (wallets !== undefined) {
      const data = buildProofs(controller, tierId, wallets);
      tier.root = data.root;
      lists[listKey(tierId, data.root)] = data.addresses;
    }
  }
  for (const tier of proposed.tiers) {
    assert.ok(validCount(tier.cap) && tier.cap >= current.tiers[tier.tierId].used && typeof tier.enabled === 'boolean' &&
      validDmxUnitPrice(tier.unitPriceWei, tier.enabled), 'Invalid tier cap or unit price');
    if (tier.enabled) assert.ok(tier.root !== zeroHash && tier.cap > 0 && BigInt(tier.unitPriceWei) < BigInt(proposed.unitPriceWei),
      'Enabled tiers need a list, a positive cap and a price below the public price');
  }
  assert.ok(!isDeepStrictEqual(proposed, terms(current)), 'The requested terms are already active');
  return {expectedRevision, proposed, edits: proposed.tiers.filter(tier => changed.has(tier.tierId)), lists};
}

export function configureData(abi, changes) {
  const {expectedRevision, proposed, edits} = changes;
  return encodeFunctionData({abi, functionName: 'configure', args: [BigInt(expectedRevision), BigInt(proposed.unitPriceWei),
    BigInt(proposed.walletAllowance), BigInt(proposed.totalCap), proposed.paused,
    edits.map(tier => ({...tier, tierId: BigInt(tier.tierId), unitPriceWei: BigInt(tier.unitPriceWei), cap: BigInt(tier.cap)}))]});
}

export async function readTierState(client, release, block, wallet = zeroAddress) {
  assert.equal(await client.getChainId(), 1);
  assert.ok(isAddress(wallet));
  const {source, artifact} = release;
  const address = source.address;
  const [runtime, values] = await Promise.all([
    client.getCode({address, blockNumber: block.number}),
    client.multicall({blockNumber: block.number, allowFailure: false, contracts: [
      ...['owner', 'pendingOwner'].map(functionName => ({address: collection, abi: collectionAbi, functionName})),
      ...['owner', 'pendingOwner', 'collection', 'predecessor', 'originalPoolHash', 'initialCount', 'saleOpen',
        'remaining', 'PRICE'].map(functionName => ({address, abi: artifact.abi, functionName})),
      {address, abi: artifact.abi, functionName: 'discountState', args: [wallet]},
    ]}),
  ]);
  assert.ok(runtime && keccak256(runtime) === source.runtimeKeccak256 &&
    matchingRuntime(artifact.deployedBytecode.object, runtime, artifact.deployedBytecode.immutableReferences ?? {}),
  'Active runtime differs from the frozen V3 release');
  assert.deepEqual(values.slice(0, 7).map(value => value.toLowerCase()),
    [address, zeroAddress, admin, zeroAddress, collection, v2, poolHash], 'Check the V3 ownership handoff');
  const [initial, saleOpen, stock, price, [revision, allowance, used, cap, total, paused, rows]] = values.slice(7);
  assert.ok(initial > 0n && initial <= 499n && stock <= initial && rows.length === 8 && revision > 0n);
  await sameBlock(client, block);
  return {chainId: 1, controller: address, block: Number(block.number), blockHash: block.hash, saleOpen, remaining: Number(stock),
    revision: String(revision), unitPriceWei: String(price), walletAllowance: Number(allowance), totalCap: Number(cap),
    totalUsed: Number(total), totalLeft: Number(cap - total), paused,
    ...(wallet !== zeroAddress && {wallet, used: Number(used), walletLeft: Math.max(0, Number(allowance - used))}),
    tiers: rows.map((tier, tierId) => ({tierId, root: tier.root, unitPriceWei: String(tier.unitPriceWei),
      enabled: tier.enabled, cap: Number(tier.cap), used: Number(tier.used), left: Number(tier.cap - tier.used)}))};
}

function membership(controller, state, lists, archive, required) {
  const counts = new Map();
  const datasets = [];
  const missing = [];
  for (const {tierId, root, enabled} of state.tiers) {
    const key = listKey(tierId, root);
    if (!enabled && !lists[key]) continue;
    const addresses = lists[key] ?? (archive.has(key) ? archive.record(key) : null);
    if (!addresses) {
      assert.ok(!required || state.paused, 'Provide the existing wallet list for tier ' + tierId);
      missing.push(tierId);
      continue;
    }
    const dataset = buildProofs(controller, tierId, addresses);
    assert.equal(dataset.root, root, 'Archived tier list differs from its root');
    datasets.push(dataset);
    if (enabled) for (const wallet of dataset.addresses) counts.set(wallet, (counts.get(wallet) ?? 0) + 1);
  }
  return {counts, datasets, missing};
}

async function buyerUsage(client, abi, current, deploymentBlock) {
  const usage = new Map();
  if (!current.totalUsed) return usage;
  const event = abi.find(entry => entry.type === 'event' && entry.name === 'DiscountApplied');
  let counted = 0;
  for (let to = current.block; counted < current.totalUsed && to >= deploymentBlock; to -= 10000) {
    const events = await client.getLogs({address: current.controller, event, strict: true,
      fromBlock: BigInt(Math.max(deploymentBlock, to - 9999)), toBlock: BigInt(to)});
    for (const {args} of events) {
      const buyer = args.buyer.toLowerCase();
      const quantity = Number(args.quantity);
      usage.set(buyer, (usage.get(buyer) ?? 0) + quantity);
      counted += quantity;
    }
  }
  assert.equal(counted, current.totalUsed, 'Discount history and usage disagree');
  await sameBlock(client, {number: BigInt(current.block), hash: current.blockHash});
  return usage;
}

export function tierPreview(controller, current, changes, archive, usage = new Map()) {
  const before = membership(controller, current, {}, archive, false);
  const after = membership(controller, changes.proposed, changes.lists, archive, true);
  const unknown = before.missing.length || after.missing.length;
  const eligible = (state, membership) => {
    const wallets = new Set();
    if (state.paused || !current.saleOpen || !current.remaining || current.totalUsed >= state.totalCap) return wallets;
    for (const {tierId, addresses} of membership.datasets) {
      const tier = state.tiers[tierId];
      if (!tier.enabled || tier.cap <= current.tiers[tierId].used) continue;
      for (const address of addresses) if ((usage.get(address) ?? 0) < state.walletAllowance) wallets.add(address);
    }
    return wallets;
  };
  const previous = eligible(current, before);
  const next = eligible(changes.proposed, after);
  return {lists: after.datasets.map(({tierId, addresses}) => ({tierId, wallets: addresses.length})),
    uniqueWallets: after.counts.size, overlappingWallets: [...after.counts.values()].filter(n => n > 1).length,
    missingCurrentLists: before.missing, missingProposedLists: after.missing,
    newlyEligible: unknown ? null : [...next].filter(wallet => !previous.has(wallet))};
}

export function verifyTierEvents(receipt, abi, address, changes) {
  const {proposed, edits, expectedRevision} = changes;
  const logs = receipt.logs.filter(log => log.address.toLowerCase() === address);
  const pricing = parseEventLogs({abi, logs, eventName: 'PricingUpdated', strict: true});
  assert.equal(pricing.length, 1, 'Expected one V3 pricing revision');
  assert.deepEqual(pricing[0].args, {revision: BigInt(expectedRevision) + 1n, unitPriceWei: BigInt(proposed.unitPriceWei),
    walletAllowance: BigInt(proposed.walletAllowance), totalCap: BigInt(proposed.totalCap), paused: proposed.paused});
  const tiers = parseEventLogs({abi, logs, eventName: 'TierUpdated', strict: true});
  assert.deepEqual(tiers.map(event => event.args), edits.map(tier => ({...tier, tierId: BigInt(tier.tierId),
    unitPriceWei: BigInt(tier.unitPriceWei), cap: BigInt(tier.cap)})));
}

export class TierOperation {
  constructor({client, release, journal, archive, directory, database, run = runMainnetTransaction,
    sign = signMainnetAdmin, read = readTierState}) {
    Object.assign(this, {client, release, journal, archive, directory, database, run, sign, read});
    this.controller = release.source.address;
    this.abi = release.artifact.abi;
  }

  async status(wallet, blockTag = 'latest') {
    return this.read(this.client, this.release, await this.client.getBlock({blockTag}), wallet);
  }

  async supersession(planId, round, anchor) {
    const prior = this.load(planId);
    assert.equal(prior.name, configureName(round - 1), 'Wrong signed attempt for this revision');
    const attempts = await this.signedAttempts(prior);
    const [attempt] = attempts;
    assert.ok(attempt && !this.journal.has(prior.name + '-verified') && !this.journal.has(prior.name + '-complete'),
      'Reconcile the original signed attempt before proceeding');
    const {hash, step: {nonce}} = attempt;
    const finalized = await this.client.getBlock({blockTag: 'finalized'});
    const block = anchor ? {number: BigInt(anchor.block), hash: anchor.blockHash} : finalized;
    assert.ok(block.number >= BigInt(prior.plan.current.block) && block.number <= finalized.number,
      'Wait for the usage evidence to finalize');
    const [state, observations, ...nonces] = await Promise.all([
      this.read(this.client, this.release, block),
      Promise.all(attempts.flatMap(({hash}) => ['eth_getTransactionByHash', 'eth_getTransactionReceipt'].map(method =>
        this.client.request({method, params: [hash]})))),
      ...['finalized', 'latest', 'pending'].map(blockTag => this.client.getTransactionCount({address: admin, blockTag})),
    ]);
    assert.ok(observations.every(value => value === null), 'A signed transaction is visible. Reconcile it before retrying.');
    assert.deepEqual(nonces, [nonce, nonce, nonce], 'The original administrator nonce must be free and finalized');
    assert.equal(state.revision, prior.plan.current.revision, 'Pricing revision changed');
    assert.deepEqual(terms(state), terms(prior.plan.current), 'Prior terms differ from the finalized state');
    const tier = prior.changes.edits.find(edit => state.tiers[edit.tierId].used > edit.cap);
    const cap = tier ? tier.cap : prior.changes.proposed.totalCap;
    const used = tier ? state.tiers[tier.tierId].used : state.totalUsed;
    assert.ok(used > cap, 'Finalized usage must exceed a cap in the signed edit');
    await sameBlock(this.client, block);
    return {hash, nonce, block: Number(block.number), blockHash: block.hash, tierId: tier?.tierId ?? null, cap, used};
  }

  async retryContext(supersedePlanId) {
    let round = 0;
    while (this.journal.has(configureName(round) + '-signed')) ++round;
    if (supersedePlanId !== undefined) {
      assert.ok(round && this.journal.record(configureName(round - 1) + '-signed').planId === supersedePlanId,
        'Supply the latest signed plan ID for this revision');
      return {round, planId: supersedePlanId, supersession: await this.supersession(supersedePlanId, round)};
    }
    if (!round) return;
    const {planId} = this.journal.record(configureName(round - 1) + '-signed');
    const {proof, consumedBy} = await this.verify(planId, configureName(round - 1));
    assert.ok(proof?.reverted, 'Resume the signed operation for this revision');
    const nonce = await this.client.getTransactionCount({address: admin, blockTag: 'finalized'});
    assert.ok(nonce > proof.nonce, 'Wait for the reverted administrator nonce to finalize');
    return {round, planId, proof, ...(consumedBy && {consumedBy})};
  }

  async preview(config, maximumFeeWei, supersedePlanId) {
    assert.match(maximumFeeWei ?? '', /^[1-9][0-9]{0,77}$/, 'Provide a positive gas budget in wei');
    const retry = await this.retryContext(supersedePlanId);
    const current = await this.status();
    const changes = proposedTiers(this.controller, current, config);
    const usage = changes.proposed.paused ? new Map() :
      await buyerUsage(this.client, this.abi, current, this.release.deploymentBlock);
    const {newlyEligible, ...audience} = tierPreview(this.controller, current, changes, this.archive, usage);
    const data = configureData(this.abi, changes);
    const [estimate, quote, balance, nonces] = await Promise.all([
      this.client.estimateGas({account: admin, to: this.controller, data}), mainnetFeeQuote(this.client),
      this.client.getBalance({address: admin}), Promise.all(['latest', 'pending'].map(blockTag =>
        this.client.getTransactionCount({address: admin, blockTag}))),
    ]);
    assert.equal(nonces[0], nonces[1], 'Settle pending administrator transactions first');
    if (retry?.proof) assert.ok(nonces[0] > retry.proof.nonce, 'Administrator nonce has not advanced');
    if (retry?.supersession) assert.equal(nonces[0], retry.supersession.nonce, 'Administrator nonce changed');
    const step = {...mainnetFeesWithinBudget(estimate, quote, maximumFeeWei, balance), nonce: nonces[0],
      to: this.controller, value: '0', dataHash: keccak256(data)};
    await checkMainnetOffer(this.client, admin, step, data);
    const plan = {version: 1, admin, runtime: this.release.source.runtimeKeccak256, current, config,
      audience, newlyEligible, maximumFeeWei, step, ...(retry && {retry})};
    const hash = digest(plan);
    this.journal.save('plan-' + hash, plan);
    return {planId: current.revision + '-' + hash, current, proposed: changes.proposed, audience, ...(retry && {retry}),
      newlyEligibleCount: newlyEligible?.length ?? null, maximumFeeWei, step};
  }

  load(planId) {
    const [revision, hash] = parsePlanId(planId);
    const plan = this.journal.record('plan-' + hash);
    assert.equal(digest(plan), hash);
    assert.equal(plan.version, 1);
    assert.equal(plan.admin, admin);
    assert.equal(plan.runtime, this.release.source.runtimeKeccak256);
    assert.equal(plan.current.chainId, 1);
    assert.equal(plan.current.controller, this.controller);
    assert.equal(plan.current.revision, revision);
    const changes = proposedTiers(this.controller, plan.current, plan.config);
    const data = configureData(this.abi, changes);
    const {step} = plan;
    assert.equal(step.to, this.controller);
    assert.equal(step.value, '0');
    assert.equal(step.dataHash, keccak256(data));
    assert.equal(BigInt(step.maximumFeeWei), BigInt(step.gasLimit) * BigInt(step.maxFeePerGas));
    assert.ok(BigInt(step.maximumFeeWei) > 0n && BigInt(step.maximumFeeWei) <= BigInt(plan.maximumFeeWei));
    const name = configureName(plan.retry?.round);
    if (this.journal.has(name + '-signed')) {
      const signed = this.journal.record(name + '-signed');
      assert.equal(signed.planId, planId, 'Resume the signed plan for this revision');
      assert.equal(signed.supersedes, plan.retry?.supersession?.hash, 'The signed replacement differs from its approved plan');
    }
    return {plan, changes, data, name};
  }

  proofs(changes, write) {
    const {datasets} = membership(this.controller, changes.proposed, changes.lists, this.archive, true);
    for (const dataset of datasets) {
      const key = listKey(dataset.tierId, dataset.root);
      if (changes.proposed.paused && !changes.lists[key]) continue;
      storeProofs(this.database, dataset, write && !!changes.lists[key]);
      if (write && !this.archive.has(key)) this.archive.save(key, dataset.addresses);
    }
  }

  async apply(planId, {revalidate = false} = {}) {
    const {plan, changes, data, name} = this.load(planId);
    const supersedes = plan.retry?.supersession?.hash;
    const next = configureName((plan.retry?.round ?? 0) + 1);
    assert.ok(!this.journal.has(next + '-signed'), 'A later attempt was signed. Resume the latest plan.');
    if (revalidate) assert.ok(this.journal.has(name + '-signed'), 'Only an existing signature can be revalidated');
    const checkPricing = state => {
      assert.deepEqual(terms(state), terms(plan.current), 'Current pricing differs from the approved preview');
      assert.deepEqual(proposedTiers(this.controller, state, plan.config), changes);
    };
    const check = async () => {
      const number = BigInt(plan.current.block);
      if (revalidate) {
        const block = await this.client.getBlock({blockNumber: number});
        assert.ok(block.number === number && block.hash !== plan.current.blockHash, 'The preview block must be orphaned');
        assert.ok((await this.client.getBlock({blockTag: 'finalized'})).number >= number, 'Wait for the replacement block to finalize');
        checkPricing(await this.read(this.client, this.release, block));
      } else await sameBlock(this.client, {number, hash: plan.current.blockHash});
      checkPricing(await this.status());
      const tags = revalidate ? ['finalized', 'latest', 'pending'] : ['latest', 'pending'];
      const nonces = await Promise.all(tags.map(blockTag =>
        this.client.getTransactionCount({address: admin, blockTag})));
      assert.ok(nonces.every(nonce => nonce === plan.step.nonce), 'Administrator nonce changed');
      await checkMainnetOffer(this.client, admin, plan.step, data);
      if (supersedes) {
        const {round, planId: priorId, supersession} = plan.retry;
        assert.equal(plan.step.nonce, supersession.nonce);
        assert.deepEqual(await this.supersession(priorId, round, supersession), supersession,
          'Finalized evidence for the superseded transaction changed');
      }
    };
    const journal = {...this.journal, save: (key, value) =>
      this.journal.save(key, key === name + '-signed' ? {...value, planId, ...(supersedes && {supersedes})} : value)};
    await this.run({client: this.client, journal, name, admin, step: plan.step, data, supersedes,
      maximumFeeWei: plan.maximumFeeWei, sign: (step, payload) => this.sign(step, payload, {directory: this.directory, admin}),
      beforeSign: async () => {
        assert.ok(!revalidate, 'Revalidation cannot sign a new transaction');
        if (!supersedes) assert.deepEqual(await this.retryContext(), plan.retry, 'The previous attempt changed. Review a fresh plan.');
        await check();
        this.proofs(changes, true);
        await check();
      },
      beforeBroadcast: async () => {this.proofs(changes, false); await check();}});
    const result = await this.verify(planId);
    if (result.complete && !journal.has(name + '-complete')) journal.save(name + '-complete', result);
    return result;
  }

  async signedAttempts({plan, name, data}) {
    const attempts = readAttempts(name, this.journal);
    if (!attempts.length) return attempts;
    assert.equal(attempts.length, 1);
    const [attempt] = attempts;
    assert.equal(attempt.admin, admin);
    assert.equal(attempt.hash, keccak256(attempt.raw));
    assert.deepEqual(attempt.step, plan.step);
    await validateMainnetRaw(attempt.raw, admin, plan.step, data, plan.maximumFeeWei);
    if (attempt.supersedes) {
      const prior = this.load(plan.retry.planId);
      assert.equal(prior.name, configureName(plan.retry.round - 1), 'Missing prior tier edit');
      assert.equal(prior.plan.current.revision, plan.current.revision);
      assert.equal(prior.plan.step.nonce, plan.step.nonce);
      const earlier = await this.signedAttempts(prior);
      assert.equal(earlier[0]?.hash, attempt.supersedes, 'The superseded transaction changed');
      attempts.push(...earlier);
    }
    return attempts;
  }

  async verify(planId, expectedName) {
    const loaded = this.load(planId);
    if (expectedName) assert.equal(loaded.name, expectedName, 'The latest signed plan changed');
    const {plan, changes} = loaded;
    const attempts = await this.signedAttempts(loaded);
    const [attempt] = attempts;
    if (!attempt) return {planId, complete: false, signed: false};
    const proof = await verifyMainnetAttempt(this.client, attempts, true, {allowFinalizedRevert: true});
    if (!proof) {
      const next = configureName((plan.retry?.round ?? 0) + 1) + '-signed';
      const later = this.journal.has(next) && this.journal.record(next);
      return {planId, complete: false, signed: true, transactionHash: attempt.hash,
        ...(later?.supersedes === attempt.hash && {supersededBy: later.planId})};
    }
    if (proof.reverted) return {planId, complete: false, signed: true, proof,
      ...(proof.hash !== attempt.hash && {consumedBy: attempts.find(item => item.hash === proof.hash).planId})};
    assert.equal(proof.hash, attempt.hash, 'An earlier tier edit succeeded. Verify its plan before continuing.');
    const receipt = await this.client.getTransactionReceipt({hash: proof.hash});
    assert.equal(receipt.transactionHash, proof.hash);
    assert.equal(receipt.blockHash, proof.blockHash);
    verifyTierEvents(receipt, this.abi, this.controller, changes);
    const state = await this.read(this.client, this.release, {number: BigInt(proof.block), hash: proof.blockHash});
    assert.equal(BigInt(state.revision), BigInt(plan.current.revision) + 1n);
    assert.deepEqual(terms(state), changes.proposed);
    this.proofs(changes, false);
    return {planId, complete: true, proof, state};
  }
}

function parsePlanId(planId) {
  assert.match(planId ?? '', /^[1-9][0-9]{0,77}-[0-9a-f]{64}$/, 'Supply the exact preview --plan-id');
  return planId.split('-');
}

function readConfig(path) {
  const file = resolve(root, path);
  privateDirectory(dirname(file), root, 'existing');
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Use a private tier configuration');
  return JSON.parse(readFileSync(file, 'utf8'));
}

async function command(args) {
  const {values, positionals} = parseArgs({args, allowPositionals: true, options: {
    config: {type: 'string'}, wallet: {type: 'string'}, 'maximum-fee-wei': {type: 'string'}, 'plan-id': {type: 'string'},
    'supersede-plan-id': {type: 'string'}, revalidate: {type: 'boolean'},
  }});
  const [action] = positionals;
  const allowed = {status: ['wallet'], preview: ['config', 'maximum-fee-wei', 'supersede-plan-id'], apply: ['plan-id', 'revalidate'], verify: ['plan-id']};
  assert.ok(positionals.length === 1 && Object.hasOwn(allowed, action) &&
    Object.keys(values).every(key => allowed[action].includes(key)), 'Use status, preview, apply or verify');
  privateDirectory(releaseDirectory, root, 'existing');
  const config = action === 'preview' ? readConfig(values.config) : undefined;
  const revision = action === 'status' ? null : config ? config.expectedRevision : parsePlanId(values['plan-id'])[0];
  if (action !== 'status') assert.ok(validRevision(revision));
  const directory = revision ? resolve(operationRoot, 'revision-' + revision) : releaseDirectory;
  privateDirectory(directory, root, action === 'preview' ? 'create' : 'existing');
  const mainnet = replacementJournal(releaseDirectory);
  const release = {...frozenV3Source(mainnet), deploymentBlock: mainnet.record('deploy-verified').block};
  assert.ok(Number.isSafeInteger(release.deploymentBlock) && release.deploymentBlock > 0);
  const operation = new TierOperation({client: mainnetProvider(), release,
    directory, journal: replacementJournal(directory), archive: replacementJournal(operationRoot),
    database: createD1MaintenanceRunner('ops')});
  if (action === 'status') return operation.status(values.wallet);
  if (action === 'verify') return operation.verify(values['plan-id']);
  return withMetadataLock(resolve(root, '.operations/dmx-sale-mainnet-public-v1/.mainnet.lock'), () => action === 'preview'
    ? operation.preview(config, values['maximum-fee-wei'], values['supersede-plan-id']) : operation.apply(values['plan-id'], values));
}

if (import.meta.main) command(process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result, null, 2));
  if (result.complete === false) process.exitCode = 2;
}).catch(error => {
  console.error('DMX V3 tier operation failed.', error.code === 'ERR_ASSERTION' ? error.message.split('\n')[0] : 'Check the private operation and retry.');
  process.exitCode = 1;
});
