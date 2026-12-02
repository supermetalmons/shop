import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { keccak256, zeroAddress } from 'viem';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { privateDirectory, writeTarotJsonOnce } from '../tarot/claimLinks.ts';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { matchingRuntime } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import { admin, chainState, collection, confirmedBlock, digest, ids, idsHash, provider, release, root, safeFailure,
  sameBlock } from './sepolia.mjs';
import { boundedFees, perTxCap, totalCap } from './deployment.mjs';
import { buildInput } from './controller-build.mjs';
import { appendReplacement, canonicalAttempt, inspectAttempts, readAttempts, waitForWinner } from './releaseRecovery.mjs';
import { signSepoliaAdmin } from './signing.mjs';
import { readCredentialState, record as originalRecord, verifyFence } from './credentials.mjs';
import { custodyAbi, frozenInventoryCheck, oldControllerAbi, replacementAddress, replacementCall,
  replacementGasCap, replacementProofCheck, replacementSignedSteps, replacementSourceCheck, replacementSteps, replacementSupply,
  validateReplacementAttempts, validateReplacementRaw } from './replacementSupport.mjs';

const oldRelease = JSON.parse(readFileSync(new URL('../../releases/dmx-sale-sepolia-v1/deployment.json', import.meta.url), 'utf8'));
const sourcePin = {collection, admin, oldController: oldRelease.controller, runtimeHash: oldRelease.runtimeHash, idsHash};
const receiptAbi = [...custodyAbi, {type: 'function', name: 'ownerOf', stateMutability: 'view',
  inputs: [{type: 'uint256', name: 'tokenId'}], outputs: [{type: 'address', name: ''}]}];
export const replacementDirectory = resolve(root, '.operations/dmx-sale-sepolia-v2');

function readReplacementCredentials() {
  loadD1Credentials(root);
  const current = readCredentialState(createD1MaintenanceRunner('ops'));
  verifyFence(current, originalRecord('before-fence'));
  assert.equal(current.otherActive, 278, 'Unaffected credential controls changed');
  return {integrity: current.integrity, controls: current.controls, activated: current.activated,
    activatedIds: current.rows.filter(row => row.revoked_at_ms === null && row.paid_allocation_valid === 1).map(row => row.token_id)};
}

export function replacementJournal(directory) {
  const file = name => resolve(directory, name + '.json');
  return {
    files: () => readdirSync(directory),
    has: name => existsSync(file(name)),
    record: name => {
      const stat = lstatSync(file(name));
      assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe replacement journal file');
      return JSON.parse(readFileSync(file(name), 'utf8'));
    },
    save: (name, value) => writeTarotJsonOnce(file(name), value),
  };
}

export class ReplacementRelease {
  constructor({client, journal, directory = replacementDirectory, sign = signSepoliaAdmin,
    readBuild = () => buildInput('DMXSaleControllerV2'), readCredentials = readReplacementCredentials, fetchConfig = async () => {
      const response = await fetch('https://api.mons.shop/ethereum/dmx-sale/config',
        {headers: {Origin: 'https://mons.shop'}, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000)});
      assert.ok(response.ok, 'Could not discover the active Sepolia sale');
      return response.json();
    }}) {
    Object.assign(this, {client, journal, directory, sign, readBuild, readCredentials, fetchConfig});
  }

  source() {
    const source = this.journal.record('source');
    replacementSourceCheck(source, sourcePin);
    const artifact = this.journal.record('controller-artifact');
    assert.equal(digest(artifact), source.artifactHash, 'Frozen controller artifact changed');
    assert.equal(digest(this.journal.record('compiler-input')), source.compilerInputHash, 'Frozen compiler input changed');
    return source;
  }

  inventory(source = this.source()) {
    const inventory = this.journal.record('inventory');
    frozenInventoryCheck(inventory, source, ids, digest);
    return inventory;
  }

  async validateJournal() {
    const source = this.source();
    const names = replacementSignedSteps(this.journal.files());
    const inventory = this.journal.has('inventory') ? this.inventory(source) : undefined;
    assert.ok(inventory || names.every(name => name === 'close'), 'Deployment requires the original frozen inventory');
    const artifact = this.journal.record('controller-artifact');
    await validateReplacementAttempts(names, this.journal, source, inventory, artifact);
    for (const name of replacementSteps) {
      let version = 0;
      while (this.journal.has(`${name}-verified${version ? '-' + version : ''}`)) {
        replacementProofCheck(this.journal.record(`${name}-verified${version ? '-' + version : ''}`), readAttempts(name, this.journal));
        ++version;
      }
      const files = this.journal.files().filter(file => new RegExp(`^${name}-verified(?:-[0-9]+)?\\.json$`).test(file));
      assert.equal(files.length, version, 'Missing historical replacement proof');
    }
    return {source, names, inventory, artifact};
  }

  async oldState(block, source) {
    const fields = ['collection', 'owner', 'pendingOwner', 'PRICE', 'MAX_QUANTITY', 'remaining', 'saleOpen'];
    const [values, code, balance, tokenBalance] = await Promise.all([
      this.client.multicall({allowFailure: false, blockNumber: block.number,
        contracts: fields.map(functionName => ({address: source.oldController, abi: oldControllerAbi, functionName}))}),
      this.client.getCode({address: source.oldController, blockNumber: block.number}),
      this.client.getBalance({address: source.oldController, blockNumber: block.number}),
      this.client.readContract({address: collection, abi: custodyAbi, functionName: 'balanceOf',
        args: [source.oldController], blockNumber: block.number}),
    ]);
    assert.equal(keccak256(code), source.oldRuntimeHash, 'Old controller runtime changed');
    const [bound, owner, pendingOwner, price, maximum, remaining, open] = values;
    assert.equal(bound.toLowerCase(), collection);
    assert.equal(owner.toLowerCase(), admin);
    assert.equal(pendingOwner, zeroAddress);
    assert.equal(maximum, 15n);
    assert.ok(price > 0n && price <= ((1n << 256n) - 1n) / 15n);
    return {remaining: Number(remaining), priceWei: price.toString(), open,
      balanceWei: balance.toString(), tokenBalance: Number(tokenBalance)};
  }

  collectionState(block) {
    return chainState(this.client, ids, block);
  }

  async checkCredentials(source, allowActivations = false) {
    const current = await this.readCredentials();
    assert.equal(current.integrity, source.credentialIntegrity, 'Original credential identity changed');
    assert.equal(current.controls, source.credentialControls, 'Unaffected credential controls changed');
    if (!allowActivations) assert.equal(current.activated, 0, 'Paid credentials activated before replacement opening');
    return current;
  }

  async prepare(allocator) {
    assert.match(allocator ?? '', /^0x[0-9a-fA-F]{40}$/, 'Provide the public allocation operator address');
    allocator = allocator.toLowerCase();
    if (this.journal.has('source')) {
      const loaded = await this.validateJournal();
      assert.equal(loaded.source.allocator, allocator, 'Resume with the original allocation operator');
      return this.summary(loaded.source, {prepared: true});
    }
    assert.ok(!this.journal.files().some(name => /-(?:signed|verified)(?:-\d+)?\.json$/.test(name)), 'Signed records require the original source manifest');
    const config = await this.fetchConfig();
    assert.equal(config.chainId, 11155111);
    assert.equal(config.collectionAddress, collection);
    assert.equal(config.controllerAddress, oldRelease.controller, 'Active controller is not the pinned predecessor');
    const [block, startNonce, pendingNonce] = await Promise.all([confirmedBlock(this.client),
      this.client.getTransactionCount({address: admin, blockTag: 'latest'}),
      this.client.getTransactionCount({address: admin, blockTag: 'pending'})]);
    assert.equal(startNonce, pendingNonce, 'Resolve pending administrator transactions before preparation');
    const {artifact, standardInput} = this.readBuild();
    const credentials = await this.readCredentials();
    assert.equal(credentials.activated, 0, 'This first replacement requires the original inactive sale credentials');
    const source = {version: 2, chainId: 11155111, collection, admin, oldController: oldRelease.controller,
      oldRuntimeHash: oldRelease.runtimeHash, reservedIdsHash: idsHash, allocator, startNonce,
      artifactHash: digest(artifact), compilerInputHash: digest(standardInput),
      credentialIntegrity: credentials.integrity, credentialControls: credentials.controls};
    replacementSourceCheck(source, sourcePin);
    const [state, old] = await Promise.all([this.collectionState(block), this.oldState(block, source)]);
    assert.equal(state.owner, source.oldController);
    assert.equal(state.pendingOwner, zeroAddress);
    assert.equal(state.signer, release.quoteSigner);
    assert.equal(state.mintingPaused, false);
    assert.equal(old.remaining, ids.length - state.issuedIds.length, 'Old sale supply does not match original reserved inventory');
    assert.ok(old.remaining > 0, 'The old sale has no inventory to replace');
    await sameBlock(this.client, block);
    this.journal.save('controller-artifact', artifact);
    this.journal.save('compiler-input', standardInput);
    this.journal.save('source', {...source, observedPriceWei: old.priceWei, redemptionsPaused: state.redemptionsPaused,
      preparedBlock: Number(block.number), preparedBlockHash: block.hash});
    return this.summary(source, {prepared: true, observedRemaining: old.remaining, priceWei: old.priceWei});
  }

  async canonicalProof(name, block, required = true) {
    const attempts = readAttempts(name, this.journal);
    const winner = await canonicalAttempt(this.client, attempts, block.number);
    if (!winner && !required) return null;
    assert.ok(winner && winner.receipt.status === '0x1', `${name} has no successful canonical receipt at this block`);
    const {attempt, receipt} = winner;
    assert.equal(receipt.from.toLowerCase(), admin);
    assert.equal(receipt.to?.toLowerCase() ?? null, attempt.step.to);
    assert.equal(BigInt(receipt.effectiveGasPrice), BigInt(attempt.step.gasPrice));
    if (name === 'deploy') assert.equal(receipt.contractAddress?.toLowerCase(), replacementAddress(this.source()));
    const proof = {hash: attempt.hash, nonce: attempt.step.nonce, block: Number(BigInt(receipt.blockNumber)),
      blockHash: receipt.blockHash, gasUsed: Number(BigInt(receipt.gasUsed)),
      feeWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString()};
    replacementProofCheck(proof, attempts);
    for (let version = 0; ; ++version) {
      const key = `${name}-verified${version ? '-' + version : ''}`;
      if (!this.journal.has(key)) break;
      const prior = this.journal.record(key);
      if (prior.blockHash === proof.blockHash) assert.deepEqual(prior, proof, 'Conflicting proof for one inclusion');
      else if (BigInt(prior.block) <= block.number) {
        assert.notEqual((await this.client.getBlock({blockNumber: BigInt(prior.block)})).hash, prior.blockHash,
          'Two saved inclusions remain canonical');
      }
    }
    return proof;
  }

  async completedPhase(names, block) {
    let phase = 'prepared';
    for (const name of names) {
      if (!await this.canonicalProof(name, block, false)) break;
      phase = name;
    }
    return phase;
  }

  saveProof(name, proof) {
    let version = 0;
    while (this.journal.has(`${name}-verified${version ? '-' + version : ''}`)) {
      const prior = this.journal.record(`${name}-verified${version ? '-' + version : ''}`);
      if (prior.blockHash === proof.blockHash) {
        assert.deepEqual(prior, proof);
        return;
      }
      ++version;
    }
    this.journal.save(`${name}-verified${version ? '-' + version : ''}`, proof);
  }

  async finalizedBlock() {
    assert.equal(await this.client.getChainId(), 11155111);
    const block = await this.client.getBlock({blockTag: 'finalized'});
    assert.ok(block?.number != null && block.hash, 'Finalized Sepolia block is unavailable');
    return block;
  }

  async snapshot() {
    const {source, names} = await this.validateJournal();
    await this.checkCredentials(source);
    assert.ok(names.includes('close'), 'Close the old sale before freezing inventory');
    if (this.journal.has('inventory')) {
      const inventory = this.inventory(source);
      await this.checkSnapshot(inventory);
      return this.summary(source, {snapshotFinalized: true, initialCount: inventory.ids.length,
        poolSha256: inventory.idsHash, priceWei: inventory.priceWei});
    }
    assert.deepEqual(names, ['close'], 'Freeze inventory before deploying');
    const block = await this.finalizedBlock();
    const close = await this.canonicalProof('close', block);
    const [state, old] = await Promise.all([this.collectionState(block), this.oldState(block, source)]);
    assert.equal(old.open, false);
    assert.equal(old.priceWei, source.observedPriceWei, 'Old price changed during replacement');
    assert.equal(state.owner, source.oldController);
    assert.equal(state.pendingOwner, zeroAddress);
    assert.equal(state.mintingPaused, false);
    assert.equal(state.signer, release.quoteSigner);
    const unsold = ids.filter(id => !state.issuedIds.includes(id));
    assert.equal(unsold.length, old.remaining);
    assert.ok(unsold.length > 0);
    const receiptIds = state.issuedIds.map(id => 999_999 + id);
    const receiptOwners = receiptIds.length ? await this.client.multicall({allowFailure: false, blockNumber: block.number,
      contracts: receiptIds.map(id => ({address: collection, abi: receiptAbi, functionName: 'ownerOf', args: [BigInt(id)]}))}) : [];
    const oldReceiptIds = receiptIds.filter((_, i) => receiptOwners[i].toLowerCase() === source.oldController);
    const inventory = {chainId: 11155111, collection, oldController: source.oldController,
      block: Number(block.number), blockHash: block.hash, closeHash: close.hash,
      ids: unsold, issuedIds: state.issuedIds, idsHash: digest(unsold), priceWei: old.priceWei,
      oldBalanceWei: old.balanceWei, oldTokenBalance: old.tokenBalance, oldReceiptIds};
    frozenInventoryCheck(inventory, source, ids, digest);
    await sameBlock(this.client, block);
    this.journal.save('inventory', inventory);
    return this.summary(source, {snapshotFinalized: true, initialCount: unsold.length, poolSha256: inventory.idsHash,
      priceWei: old.priceWei, retainedOldReceipts: oldReceiptIds.length});
  }

  async checkSnapshot(inventory) {
    const finalized = await this.finalizedBlock();
    assert.ok(finalized.number >= BigInt(inventory.block), 'Frozen inventory no longer has finality');
    const block = await this.client.getBlock({blockNumber: BigInt(inventory.block)});
    assert.equal(block.hash, inventory.blockHash, 'Frozen inventory was reorganized; stop and reconcile');
    const close = await this.canonicalProof('close', block);
    assert.equal(close.hash, inventory.closeHash);
    const source = this.source();
    const [state, old] = await Promise.all([this.collectionState(block), this.oldState(block, source)]);
    assert.equal(state.owner, source.oldController);
    assert.equal(state.pendingOwner, zeroAddress);
    assert.equal(state.signer, release.quoteSigner);
    assert.equal(state.mintingPaused, false);
    assert.deepEqual(state.issuedIds, inventory.issuedIds, 'Frozen issuance differs from its canonical block');
    assert.equal(old.open, false);
    assert.equal(old.remaining, inventory.ids.length);
    assert.equal(old.priceWei, inventory.priceWei);
    assert.equal(old.balanceWei, inventory.oldBalanceWei);
    assert.equal(old.tokenBalance, inventory.oldTokenBalance);
    const receiptIds = state.issuedIds.map(id => 999_999 + id);
    const owners = receiptIds.length ? await this.client.multicall({allowFailure: false, blockNumber: block.number,
      contracts: receiptIds.map(id => ({address: collection, abi: receiptAbi, functionName: 'ownerOf', args: [BigInt(id)]}))}) : [];
    assert.deepEqual(receiptIds.filter((_, i) => owners[i].toLowerCase() === source.oldController), inventory.oldReceiptIds,
      'Frozen receipt custody differs from its canonical block');
    await sameBlock(this.client, block);
  }

  async verifyStage(name, block, {source, inventory, artifact}) {
    const index = replacementSteps.indexOf(name);
    const credentials = await this.checkCredentials(source, name === 'open');
    const [state, old] = await Promise.all([this.collectionState(block), this.oldState(block, source)]);
    assert.equal(state.signer, release.quoteSigner);
    assert.equal(state.mintingPaused, false);
    assert.equal(state.redemptionsPaused, source.redemptionsPaused);
    assert.equal(old.priceWei, inventory?.priceWei ?? source.observedPriceWei, 'Old sale price changed');
    if (index >= 0) assert.equal(old.open, false, 'Old controller reopened');
    const address = replacementAddress(source);
    assert.equal(state.owner, index >= 3 ? address : source.oldController, 'Unexpected collection owner');
    assert.equal(state.pendingOwner, name === 'nominate' ? address : zeroAddress, 'Unexpected pending collection owner');
    let custody;
    if (inventory) {
      await this.checkSnapshot(inventory);
      assert.equal(old.remaining, inventory.ids.length, 'Old controller inventory changed after close');
      const receiptOwners = async anchor => inventory.oldReceiptIds.length
        ? this.client.multicall({allowFailure: false, blockNumber: anchor.number,
          contracts: inventory.oldReceiptIds.map(id => ({address: collection, abi: receiptAbi,
            functionName: 'ownerOf', args: [BigInt(id)]}))}) : [];
      const currentOwners = await receiptOwners(block);
      let custodyState = old;
      let custodyOwners = currentOwners;
      if (name === 'open') {
        const opening = await this.canonicalProof('open', block);
        const cutover = await this.client.getBlock({blockNumber: BigInt(opening.block)});
        assert.equal(cutover.hash, opening.blockHash, 'Replacement opening was reorganized; retry');
        if (cutover.number !== block.number) {
          [custodyState, custodyOwners] = await Promise.all([this.oldState(cutover, source), receiptOwners(cutover)]);
        }
        assert.equal(custodyState.open, false, 'Old controller was open at cutover');
        assert.equal(custodyState.remaining, inventory.ids.length, 'Old inventory changed before cutover');
        await sameBlock(this.client, cutover);
        custody = {cutoverBlock: opening.block, cutoverBlockHash: opening.blockHash,
          currentOldReceipts: currentOwners.filter(owner => owner.toLowerCase() === source.oldController).length,
          currentOldProceedsWei: old.balanceWei};
      }
      assert.ok(BigInt(custodyState.balanceWei) >= BigInt(inventory.oldBalanceWei), 'Old proceeds were withdrawn before cutover');
      assert.ok(custodyState.tokenBalance >= inventory.oldTokenBalance, 'Old token custody decreased before cutover');
      assert.ok(custodyOwners.every(owner => owner.toLowerCase() === source.oldController), 'Old receipt custody changed before cutover');
      if (index < 5) assert.deepEqual(state.issuedIds, inventory.issuedIds, 'Unissued replacement inventory changed');
    } else assert.equal(old.remaining, ids.length - state.issuedIds.length, 'Old sale supply does not match reserved issuance');
    if (index < 1) {
      await sameBlock(this.client, block);
      return {oldSaleClosed: !old.open, remaining: old.remaining};
    }
    const fields = ['collection', 'owner', 'pendingOwner', 'PRICE', 'MAX_QUANTITY', 'remaining',
      'saleOpen', 'allocationOperator', 'allocatedCount'];
    const [values, code] = await Promise.all([
      this.client.multicall({allowFailure: false, blockNumber: block.number,
        contracts: fields.map(functionName => ({address, abi: artifact.abi, functionName}))}),
      this.client.getCode({address, blockNumber: block.number}),
    ]);
    assert.ok(code && matchingRuntime(artifact.deployedBytecode.object, code, artifact.deployedBytecode.immutableReferences ?? {}),
      'Replacement controller runtime changed');
    const [bound, owner, pendingOwner, price, maximum, remaining, open, allocator, allocatedCount] = values;
    assert.equal(bound.toLowerCase(), collection);
    assert.equal(owner.toLowerCase(), admin);
    assert.equal(pendingOwner, zeroAddress);
    assert.equal(price.toString(), inventory.priceWei);
    assert.equal(maximum, 15n);
    assert.equal(open, name === 'open');
    assert.equal(allocator.toLowerCase(), index >= 4 ? source.allocator : zeroAddress);
    let supply = {allocated: 0, allocatedUnissued: 0, nativeIssued: 0};
    if (index < 5) {
      assert.equal(remaining, BigInt(inventory.ids.length));
      assert.equal(allocatedCount, 0n);
    } else {
      const orders = await this.client.multicall({allowFailure: false, blockNumber: block.number,
        contracts: inventory.ids.map(id => ({address, abi: artifact.abi, functionName: 'allocationOrderOf', args: [BigInt(id)]}))});
      const {allocations, ...counts} = replacementSupply(inventory, state.issuedIds, orders, Number(remaining), Number(allocatedCount));
      supply = counts;
      const allocatedIds = new Set([...allocations.values()].flat());
      assert.ok(credentials.activatedIds.every(id => allocatedIds.has(id)), 'An active paid credential has no matching controller allocation');
      for (const [order, expected] of allocations) {
        const allocated = await this.client.readContract({address, abi: artifact.abi, functionName: 'allocatedCards',
          args: [order], blockNumber: block.number});
        assert.deepEqual(allocated.map(Number).sort((a, b) => a - b), expected, 'Order allocation and per-card index disagree');
        assert.ok(expected.length >= 1 && expected.length <= 15);
      }
    }
    await sameBlock(this.client, block);
    return {oldSaleClosed: true, sameCollection: true, runtimeHash: keccak256(code), open,
      priceWei: price.toString(), remaining: Number(remaining), retainedOldReceipts: inventory.oldReceiptIds.length,
      retainedOldProceedsWei: inventory.oldBalanceWei, ...custody, activePaidCredentials: credentials.activated, ...supply};
  }

  otherFees(name) {
    return replacementSteps.filter(other => other !== name).reduce((total, other) =>
      total + BigInt(readAttempts(other, this.journal).at(-1)?.step.maximumFeeWei ?? '0'), 0n);
  }

  async predecessor(name, loaded) {
    const index = replacementSteps.indexOf(name);
    const block = await confirmedBlock(this.client);
    for (const preceding of replacementSteps.slice(0, index)) await this.canonicalProof(preceding, block);
    await this.verifyStage(replacementSteps[index - 1] ?? 'prepared', block, loaded);
    if (index >= 1) assert.ok(loaded.inventory, 'Freeze finalized inventory before deployment');
  }

  async simulate(step, call, replacing = false) {
    const [suggestion, block, balance] = await Promise.all([this.client.getGasPrice(), this.client.getBlock(),
      this.client.getBalance({address: admin, blockTag: replacing ? 'latest' : 'pending'})]);
    assert.ok(BigInt(step.gasPrice) >= suggestion && BigInt(step.gasPrice) >= (block.baseFeePerGas ?? 0n), 'Gas price below current quote');
    assert.ok(balance >= BigInt(step.maximumFeeWei), 'Insufficient Sepolia administrator balance');
    assert.equal(await this.client.getChainId(), 11155111);
    await this.client.call({account: admin, ...(call.to ? {to: call.to} : {}), data: call.data,
      value: 0n, gas: BigInt(step.gasLimit), blockTag: 'latest'});
  }

  async signAttempt(name, source, step, call) {
    const raw = await this.sign(step, call.data, {directory: this.directory, admin});
    await validateReplacementRaw(raw, source, name, step, call);
    return {step, raw, hash: keccak256(raw)};
  }

  async runStep(name, replacement) {
    const loaded = await this.validateJournal();
    const {source, names, inventory, artifact} = loaded;
    const index = replacementSteps.indexOf(name);
    assert.ok(index >= 0);
    assert.ok(names.includes(name) || replacementSteps[names.length] === name, 'Run replacement steps in order');
    const call = replacementCall(name, source, inventory, artifact);
    let attempts = readAttempts(name, this.journal);
    if (!attempts.length) {
      assert.ok(!replacement, 'No existing transaction to replace');
      await this.predecessor(name, loaded);
      assert.equal(digest(this.readBuild().artifact), source.artifactHash, 'Rebuild differs from the frozen release');
      const nonce = source.startNonce + index;
      const nonceCheck = async () => assert.deepEqual(await Promise.all(['latest', 'pending'].map(blockTag =>
        this.client.getTransactionCount({address: admin, blockTag}))), [nonce, nonce], 'Administrator nonce changed; reconcile journal');
      await nonceCheck();
      const gasCap = replacementGasCap(name);
      const estimate = await this.client.estimateGas({account: admin, ...(call.to ? {to: call.to} : {}),
        data: call.data, value: 0n, gas: gasCap});
      const step = {...boundedFees(estimate, await this.client.getGasPrice(), gasCap), nonce, to: call.to, dataHash: keccak256(call.data)};
      assert.ok(this.otherFees(name) + BigInt(step.maximumFeeWei) <= totalCap, 'Combined replacement fee ceiling exceeded');
      await this.simulate(step, call);
      await nonceCheck();
      this.journal.save(name + '-signed', await this.signAttempt(name, source, step, call));
      attempts = readAttempts(name, this.journal);
    } else if (replacement) {
      await appendReplacement(name, attempts, replacement, this.otherFees(name), this.journal, async step => {
        const status = await inspectAttempts(this.client, attempts, admin);
        if (status.winner || status.indexing) return null;
        await this.predecessor(name, loaded);
        await this.simulate(step, call, true);
        const fresh = await inspectAttempts(this.client, attempts, admin);
        if (fresh.winner || fresh.indexing) return null;
        return this.signAttempt(name, source, step, call);
      });
      attempts = readAttempts(name, this.journal);
    }
    await waitForWinner(this.client, attempts, {address: admin,
      beforeBroadcast: () => this.predecessor(name, loaded)});
    const block = await confirmedBlock(this.client);
    const proof = await this.canonicalProof(name, block);
    this.saveProof(name, proof);
    const currentNames = replacementSignedSteps(this.journal.files());
    const state = await this.verifyStage(await this.completedPhase(currentNames, block), block, loaded);
    return this.summary(source, {step: name, transaction: proof, ...state});
  }

  async verify() {
    const loaded = await this.validateJournal();
    const {source, names, inventory} = loaded;
    const block = await confirmedBlock(this.client);
    const transactions = {};
    for (const name of names) transactions[name] = await this.canonicalProof(name, block);
    const state = await this.verifyStage(names.at(-1) ?? 'prepared', block, loaded);
    await sameBlock(this.client, block);
    const finalized = await this.finalizedBlock();
    return this.summary(source, {verifiedThrough: names.at(-1) ?? 'prepared', complete: names.at(-1) === 'open',
      block: Number(block.number), blockHash: block.hash,
      transactionsFinalized: Object.values(transactions).every(proof => BigInt(proof.block) <= finalized.number),
      ...(inventory ? {initialCount: inventory.ids.length, poolSha256: inventory.idsHash, snapshotBlock: inventory.block,
        snapshotBlockHash: inventory.blockHash} : {}), ...state, transactions});
  }

  summary(source, extra) {
    return {version: 2, chainId: 11155111, collection, oldController: source.oldController,
      controller: replacementAddress(source), admin, allocationOperator: source.allocator,
      artifactHash: source.artifactHash, compilerInputHash: source.compilerInputHash,
      perTransactionFeeCapWei: perTxCap.toString(), totalFeeCapWei: totalCap.toString(), ...extra};
  }
}

export async function runReplacement(action, options = {}) {
  assert.ok(['prepare', 'close', 'snapshot', 'deploy', 'handoff', 'configure', 'open', 'verify', 'replace'].includes(action),
    'Use prepare --allocator ADDRESS, close, snapshot, deploy, handoff, configure, open, verify, or replace STEP HASH PRICE');
  privateDirectory(replacementDirectory, root, action === 'prepare' ? 'create' : 'existing');
  return withMetadataLock(resolve(replacementDirectory, 'operation.lock'), async () => {
    const runner = new ReplacementRelease({client: provider(), journal: replacementJournal(replacementDirectory)});
    if (action === 'prepare') return runner.prepare(options.allocator);
    if (action === 'snapshot') return runner.snapshot();
    if (action === 'verify') return runner.verify();
    if (action === 'handoff') {
      await runner.runStep('nominate');
      return runner.runStep('accept');
    }
    if (action === 'replace') return runner.runStep(options.name, {hash: options.hash, price: options.price});
    return runner.runStep(action === 'configure' ? 'allocator' : action);
  });
}

if (import.meta.main) {
  try {
    const {values, positionals} = parseArgs({allowPositionals: true, options: {allocator: {type: 'string'}}});
    const [action, name, hash, price, ...extra] = positionals;
    assert.ok(!extra.length);
    if (action === 'replace') {
      assert.ok(!values.allocator && replacementSteps.includes(name) && /^0x[0-9a-f]{64}$/.test(hash ?? '') && /^[1-9][0-9]{0,30}$/.test(price ?? ''));
    } else assert.ok(positionals.length === 1 && (action === 'prepare' || !values.allocator));
    console.log(JSON.stringify(await runReplacement(action, {...values, name, hash, ...(price ? {price: BigInt(price)} : {})}), null, 2));
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
