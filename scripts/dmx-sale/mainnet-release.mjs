import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {encodeDeployData, encodeFunctionData, getContractAddress, keccak256, zeroAddress} from 'viem';
import {matchingRuntime} from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {buildInput} from './controller-build.mjs';
import {replacementJournal} from './replacement.mjs';
import {signMainnetAdmin} from './signing.mjs';
import {admin, collection, collectionAbi, digest, mainnetBaseline, mainnetDirectory, mainnetProvider, mainnetState,
  quoteSigner, readMainnetCredentials, reservedIds, root, safeMainnetFailure, sameBlock, unitPriceWei} from './mainnet-state.mjs';
import {checkMainnetOffer, mainnetCreationGasCap, mainnetFeeQuote, mainnetGasCap, mainnetTransactionFees,
  readAttempts, runMainnetTransaction, validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';

export const mainnetReleaseSteps = Object.freeze(['deploy', 'nominate', 'accept', 'allocator']);
export const acceptedV2SourceSha256 = '5532fafc5cf60da4be8e0b59523fbcf1ab69232118845e547ae2be1329686a69';

export function mainnetReleaseAddress(source) {
  return getContractAddress({from: source.admin, nonce: BigInt(source.startNonce)}).toLowerCase();
}

export function mainnetReleaseCall(name, source, artifact) {
  assert.ok(mainnetReleaseSteps.includes(name), 'This release does not include a public opening');
  if (name === 'deploy') return {to: null, data: encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object,
    args: [source.collection, source.admin, reservedIds.map(BigInt), BigInt(source.unitPriceWei)]})};
  if (name === 'nominate') return {to: source.collection,
    data: encodeFunctionData({abi: collectionAbi, functionName: 'transferOwnership', args: [source.address]})};
  return {to: source.address, data: encodeFunctionData({abi: artifact.abi,
    functionName: name === 'accept' ? 'acceptCollectionOwnership' : 'setAllocationOperator',
    args: name === 'allocator' ? [source.allocator] : []})};
}

export function fitMainnetReleaseFees(estimates, quote, maximumFeeWei) {
  assert.equal(estimates.length, mainnetReleaseSteps.length);
  const ceiling = BigInt(maximumFeeWei);
  assert.ok(ceiling > 0n);
  const gasLimits = estimates.map((estimate, i) => {
    const cap = i === 0 ? mainnetCreationGasCap : mainnetGasCap;
    assert.ok(estimate > 0n && estimate <= cap);
    const padded = (estimate * 120n + 99n) / 100n;
    return padded > cap ? cap : padded;
  });
  const gas = gasLimits.reduce((sum, value) => sum + value, 0n);
  const affordable = ceiling / gas;
  const maxFee = BigInt(quote.maxFeePerGas) < affordable ? BigInt(quote.maxFeePerGas) : affordable;
  assert.ok(maxFee >= BigInt(quote.baseFeePerGas) + BigInt(quote.maxPriorityFeePerGas),
    'Existing wallet budget cannot cover the current mainnet quote');
  const boundedQuote = {...quote, maxFeePerGas: maxFee.toString()};
  const fees = estimates.map((estimate, i) => mainnetTransactionFees(estimate, boundedQuote, ceiling,
    i === 0 ? mainnetCreationGasCap : mainnetGasCap));
  const maximum = fees.reduce((sum, value) => sum + BigInt(value.maximumFeeWei), 0n);
  assert.ok(maximum <= ceiling);
  return {fees, quote: boundedQuote, aggregateMaximumFeeWei: maximum.toString(), cappedToBudget: maxFee < BigInt(quote.maxFeePerGas)};
}

export class MainnetClosedRelease {
  constructor({client, journal, directory = mainnetDirectory, sign = signMainnetAdmin,
    readBuild = () => buildInput('DMXSaleControllerV2'), readCredentials = readMainnetCredentials,
    baseline = mainnetBaseline, verifyAttempt = verifyMainnetAttempt, transact = runMainnetTransaction}) {
    Object.assign(this, {client, journal, directory, sign, readBuild, readCredentials, baseline, verifyAttempt, transact});
  }

  source() {
    const source = this.journal.record('source');
    assert.equal(source.version, 1); assert.equal(source.chainId, 1);
    assert.equal(source.admin, admin); assert.equal(source.collection, collection);
    assert.equal(source.unitPriceWei, unitPriceWei); assert.equal(source.reserveHash, digest(reservedIds));
    assert.equal(source.acceptedSourceSha256, acceptedV2SourceSha256);
    assert.equal(source.address, mainnetReleaseAddress(source));
    assert.match(source.allocator, /^0x[0-9a-f]{40}$/);
    assert.ok(![zeroAddress, admin, collection, quoteSigner, source.address].includes(source.allocator));
    assert.ok(Number.isSafeInteger(source.startNonce) && source.startNonce >= 0);
    const artifact = this.journal.record('controller-artifact');
    assert.equal(digest(artifact), source.artifactHash);
    assert.equal(digest(this.journal.record('compiler-input')), source.compilerInputHash);
    assert.deepEqual(Object.keys(source.steps), mainnetReleaseSteps);
    let total = 0n;
    for (const [i, name] of mainnetReleaseSteps.entries()) {
      const call = mainnetReleaseCall(name, source, artifact);
      const step = source.steps[name];
      assert.equal(step.nonce, source.startNonce + i);
      assert.equal(step.to, call.to); assert.equal(step.value, '0'); assert.equal(step.dataHash, keccak256(call.data));
      assert.equal(step.maxFeePerGas, source.quote.maxFeePerGas);
      assert.equal(step.maxPriorityFeePerGas, source.quote.maxPriorityFeePerGas);
      assert.equal(BigInt(step.gasLimit) * BigInt(step.maxFeePerGas), BigInt(step.maximumFeeWei));
      total += BigInt(step.maximumFeeWei);
    }
    assert.equal(total.toString(), source.aggregateMaximumFeeWei);
    assert.ok(total <= BigInt(source.maximumFeeWei));
    return {source, artifact};
  }

  async prepare(allocator, maximumFeeWei, deferAllocatorFunding = false) {
    assert.match(allocator ?? '', /^0x[0-9a-f]{40}$/, 'Provide the verified mainnet allocator');
    assert.match(maximumFeeWei ?? '', /^[1-9][0-9]*$/, 'Provide the mainnet operation fee ceiling');
    if (this.journal.has('source')) {
      const {source} = this.source();
      assert.equal(source.allocator, allocator); assert.equal(source.maximumFeeWei, maximumFeeWei);
      assert.equal(source.allocatorFundingDeferred, deferAllocatorFunding);
      return this.summary(source);
    }
    assert.ok(!this.journal.files().some(file => /-(signed|verified)(?:-\d+)?\.json$/.test(file)), 'Recover the original frozen source manifest');
    const baseline = await this.baseline(this.client, this.readCredentials);
    const {artifact, standardInput} = this.readBuild();
    const sourceHash = createHash('sha256').update(readFileSync(resolve(root, 'onchain/ethereum/src/DMXSaleControllerV2.sol'))).digest('hex');
    assert.equal(sourceHash, acceptedV2SourceSha256, 'Keep the reviewed V2 source unchanged');
    const finalized = await this.client.getBlock({blockTag: 'finalized'});
    const [allocatorCode, allocatorBalance, ownerBalance, quote] = await Promise.all([
      this.client.getCode({address: allocator}), this.client.getBalance({address: allocator, blockNumber: finalized.number}),
      this.client.getBalance({address: admin}), mainnetFeeQuote(this.client),
    ]);
    assert.ok(!allocatorCode || allocatorCode === '0x', 'Use an externally owned allocation operator');
    assert.ok(deferAllocatorFunding || allocatorBalance > 0n, 'Fund the allocator or explicitly defer funding until opening');
    assert.ok(BigInt(maximumFeeWei) <= ownerBalance, 'The mainnet operation ceiling exceeds the existing wallet balance');
    const source = {version: 1, chainId: 1, admin, collection, allocator, allocatorFundingDeferred: deferAllocatorFunding,
      allocatorBalanceWei: allocatorBalance.toString(), unitPriceWei, startNonce: baseline.nonce,
      reserveHash: digest(reservedIds), acceptedSourceSha256: sourceHash, artifactHash: digest(artifact),
      compilerInputHash: digest(standardInput), baseline, maximumFeeWei};
    source.address = mainnetReleaseAddress(source);
    assert.ok(![zeroAddress, admin, collection, quoteSigner, source.address].includes(allocator), 'Use a distinct allocation operator');
    const occupied = await this.client.getCode({address: source.address});
    assert.ok(!occupied || occupied === '0x', 'Predicted mainnet controller address is occupied');
    const calls = mainnetReleaseSteps.map((name, i) => ({account: admin, ...mainnetReleaseCall(name, source, artifact),
      nonce: source.startNonce + i, value: 0n, gas: i === 0 ? mainnetCreationGasCap : 300_000n,
      maxFeePerGas: BigInt(quote.maxFeePerGas), maxPriorityFeePerGas: BigInt(quote.maxPriorityFeePerGas)}));
    const simulated = await this.client.simulateBlocks({blocks: [{stateOverrides: [{address: admin, balance: 10n ** 20n}], calls}], validation: false});
    assert.equal(simulated.length, 1); assert.equal(simulated[0].calls.length, mainnetReleaseSteps.length);
    const estimates = simulated[0].calls.map(result => {
      assert.equal(result.status, 'success', 'Closed mainnet release simulation failed');
      return result.maxUsedGas && result.maxUsedGas > result.gasUsed ? result.maxUsedGas : result.gasUsed;
    });
    const fees = fitMainnetReleaseFees(estimates, quote, maximumFeeWei);
    Object.assign(source, {quote: fees.quote, aggregateMaximumFeeWei: fees.aggregateMaximumFeeWei, quoteCappedToBudget: fees.cappedToBudget,
      steps: Object.fromEntries(mainnetReleaseSteps.map((name, i) => [name, {...fees.fees[i], nonce: source.startNonce + i,
        to: calls[i].to, value: '0', dataHash: keccak256(calls[i].data)}]))});
    assert.deepEqual(await Promise.all(['latest', 'pending'].map(blockTag => this.client.getTransactionCount({address: admin, blockTag}))),
      [source.startNonce, source.startNonce], 'Administrator nonce changed during preparation');
    assert.deepEqual(this.readCredentials(), baseline.credentials, 'Credential controls changed during preparation');
    this.journal.save('controller-artifact', artifact);
    this.journal.save('compiler-input', standardInput);
    this.journal.save('source', source);
    return this.summary(source);
  }

  summary(source, extra = {}) {
    return {chainId: 1, controller: source.address, collection, admin, allocator: source.allocator, unitPriceWei,
      remaining: reservedIds.length, saleOpen: false, allocatorFundingDeferred: source.allocatorFundingDeferred,
      maximumFeeWei: source.maximumFeeWei, aggregateMaximumFeeWei: source.aggregateMaximumFeeWei,
      startNonce: source.startNonce, ...extra};
  }

  async controllerState(source, artifact, block) {
    const names = ['collection', 'owner', 'pendingOwner', 'PRICE', 'MAX_QUANTITY', 'remaining', 'saleOpen', 'allocationOperator', 'allocatedCount'];
    const [code, values] = await Promise.all([
      this.client.getCode({address: source.address, blockNumber: block.number}),
      this.client.multicall({allowFailure: false, blockNumber: block.number,
        contracts: names.map(functionName => ({address: source.address, abi: artifact.abi, functionName}))}),
    ]);
    assert.ok(code && matchingRuntime(artifact.deployedBytecode.object, code, artifact.deployedBytecode.immutableReferences ?? {}),
      'Wrong mainnet controller runtime');
    const [bound, owner, pending, price, maximum, remaining, open, allocator, allocated] = values;
    assert.equal(bound.toLowerCase(), collection); assert.equal(owner.toLowerCase(), admin); assert.equal(pending, zeroAddress);
    assert.equal(price.toString(), unitPriceWei); assert.equal(maximum, 15n); assert.equal(remaining, BigInt(reservedIds.length));
    assert.equal(open, false, 'Public mainnet sale must stay closed'); assert.equal(allocated, 0n);
    return {runtimeHash: keccak256(code), allocator: allocator.toLowerCase(), remaining: Number(remaining), saleOpen: open, allocatedCount: Number(allocated)};
  }

  async state(source, artifact, through, block) {
    const credentials = this.readCredentials();
    assert.deepEqual(credentials, source.baseline.credentials, 'Original mainnet credential controls changed');
    const chain = await mainnetState(this.client, block, credentials);
    assert.equal(chain.renderer, source.baseline.latest.renderer, 'Collection renderer changed during release');
    assert.equal(chain.redemptionsPaused, source.baseline.latest.redemptionsPaused);
    assert.equal(chain.owner, ['accept', 'allocator'].includes(through) ? source.address : admin);
    assert.equal(chain.pendingOwner, through === 'nominate' ? source.address : zeroAddress);
    const sale = through ? await this.controllerState(source, artifact, block) : null;
    if (sale) assert.equal(sale.allocator, through === 'allocator' ? source.allocator : zeroAddress);
    await sameBlock(this.client, block);
    return {...chain, ...sale};
  }

  async validatedAttempts(source, artifact) {
    const names = [];
    for (const name of mainnetReleaseSteps) {
      const attempts = readAttempts(name, this.journal);
      if (!attempts.length) continue;
      assert.equal(name, mainnetReleaseSteps[names.length], 'Mainnet release journal is missing a predecessor');
      const call = mainnetReleaseCall(name, source, artifact);
      for (const attempt of attempts) {
        assert.equal(attempt.admin, admin); assert.deepEqual(attempt.step, source.steps[name]);
        assert.equal(attempt.hash, keccak256(attempt.raw));
        await validateMainnetRaw(attempt.raw, admin, attempt.step, call.data, source.maximumFeeWei,
          name === 'deploy' ? mainnetCreationGasCap : mainnetGasCap);
      }
      names.push(name);
    }
    assert.ok(!this.journal.files().some(file => /^open-/.test(file)), 'A closed mainnet release cannot contain an opening transaction');
    return names;
  }

  async runStep(name) {
    const {source, artifact} = this.source();
    const index = mainnetReleaseSteps.indexOf(name);
    assert.ok(index >= 0, 'Only the four closed-release steps are permitted');
    await this.validatedAttempts(source, artifact);
    for (const earlier of mainnetReleaseSteps.slice(0, index)) {
      assert.ok(await this.verifyAttempt(this.client, readAttempts(earlier, this.journal)), 'Confirm preceding release transaction first');
    }
    const existing = readAttempts(name, this.journal);
    if (existing.length) {
      const confirmed = await this.verifyAttempt(this.client, existing);
      if (confirmed) return confirmed;
    }
    const call = mainnetReleaseCall(name, source, artifact);
    const step = source.steps[name];
    const check = async () => {
      const block = await this.client.getBlock({blockTag: 'latest'});
      await this.state(source, artifact, index === 0 ? null : mainnetReleaseSteps[index - 1], block);
      const balance = await this.client.getBalance({address: admin});
      const remainingFees = mainnetReleaseSteps.slice(index).reduce((sum, key) => sum + BigInt(source.steps[key].maximumFeeWei), 0n);
      assert.ok(balance >= remainingFees, 'Existing mainnet wallet no longer covers the frozen remaining fee caps');
      await checkMainnetOffer(this.client, admin, step, call.data);
    };
    return this.transact({client: this.client, journal: this.journal, name, admin, step, data: call.data,
      maximumFeeWei: source.maximumFeeWei, gasCap: name === 'deploy' ? mainnetCreationGasCap : mainnetGasCap,
      sign: (frozen, data) => this.sign(frozen, data, {directory: this.directory, admin}), beforeSign: check, beforeBroadcast: check});
  }

  async verify() {
    const {source, artifact} = this.source();
    const names = await this.validatedAttempts(source, artifact);
    const transactions = {};
    let allFinalized = names.length === mainnetReleaseSteps.length;
    let through = null;
    for (const name of names) {
      const attempts = readAttempts(name, this.journal);
      const proof = await this.verifyAttempt(this.client, attempts, true) ?? await this.verifyAttempt(this.client, attempts);
      if (!proof) {allFinalized = false; break;}
      transactions[name] = proof;
      allFinalized &&= proof.finalized;
      through = name;
    }
    const block = await this.client.getBlock({blockTag: allFinalized ? 'finalized' : 'latest'});
    const state = await this.state(source, artifact, through, block);
    const latest = allFinalized ? await this.client.getBlock({blockTag: 'latest'}) : block;
    assert.ok(latest.number >= block.number, 'Latest mainnet state precedes the finalized verification anchor');
    const latestState = allFinalized ? await this.state(source, artifact, through, latest) : state;
    const balance = await this.client.getBalance({address: source.allocator, blockNumber: block.number});
    await Promise.all([sameBlock(this.client, block), ...(allFinalized ? [sameBlock(this.client, latest)] : [])]);
    return this.summary(source, {...state, latestState, controller: source.address, allFinalized, transactions,
      allocatorBalanceWei: balance.toString(), complete: allFinalized && through === 'allocator',
      actualFeeWei: Object.values(transactions).reduce((sum, proof) => sum + BigInt(proof.feeWei), 0n).toString()});
  }
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {
      allocator: {type: 'string'}, 'maximum-fee-wei': {type: 'string'}, 'defer-allocator-funding': {type: 'boolean'},
    }});
    privateDirectory(mainnetDirectory, root);
    const journal = replacementJournal(mainnetDirectory);
    const runner = new MainnetClosedRelease({client: mainnetProvider(), journal});
    const result = await withMetadataLock(resolve(mainnetDirectory, '.release.lock'), async () => {
      const command = positionals[0];
      if (command === 'prepare') return runner.prepare(values.allocator, values['maximum-fee-wei'], values['defer-allocator-funding'] ?? false);
      if (command === 'verify' || command === 'finalize') {
        const proof = await runner.verify();
        if (command === 'finalize') {
          assert.equal(proof.complete, true, 'Wait for finality before completing the closed release');
          if (!journal.has('closed-complete')) journal.save('closed-complete', proof);
        }
        return proof;
      }
      if (command === 'run') {
        for (const name of mainnetReleaseSteps) {
          const proof = await runner.runStep(name);
          console.log(JSON.stringify({step: name, ...proof}));
        }
      } else await runner.runStep(command);
      const proof = await runner.verify();
      if (proof.complete && !journal.has('closed-complete')) journal.save('closed-complete', proof);
      return proof;
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {console.error(safeMainnetFailure(error)); process.exitCode = 1;}
}
