import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { keccak256, zeroAddress } from 'viem';
import { privateDirectory } from '../tarot/claimLinks.ts';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { matchingRuntime } from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import { admin, chainState, collection, confirmedBlock, digest, ids, idsHash, provider, release, root, safeFailure,
  sameBlock } from './sepolia.mjs';
import { perTxCap, totalCap } from './deployment.mjs';
import { canonicalAttempt, readAttempts } from './releaseRecovery.mjs';
import { replacementJournal } from './adminNonce.mjs';
import { readCredentialState, record as originalRecord, verifyFence } from './credentials.mjs';
import { custodyAbi, frozenInventoryCheck, oldControllerAbi, replacementAddress, replacementProofCheck,
  replacementSignedSteps, replacementSourceCheck, replacementSteps, replacementSupply, validateReplacementAttempts } from './replacementSupport.mjs';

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

export class ReplacementRelease {
  constructor({client, journal, readCredentials = readReplacementCredentials}) {
    Object.assign(this, {client, journal, readCredentials});
  }

  async validateJournal() {
    const names = replacementSignedSteps(this.journal.files());
    assert.deepEqual(names, replacementSteps, 'Expected the complete signed Sepolia V2 release');
    const source = this.journal.record('source');
    replacementSourceCheck(source, sourcePin);
    const artifact = this.journal.record('controller-artifact');
    assert.equal(digest(artifact), source.artifactHash, 'Frozen controller artifact changed');
    assert.equal(digest(this.journal.record('compiler-input')), source.compilerInputHash, 'Frozen compiler input changed');
    const inventory = this.journal.record('inventory');
    frozenInventoryCheck(inventory, source, ids, digest);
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

  async canonicalProof(name, block, required = true) {
    const attempts = readAttempts(name, this.journal);
    const winner = await canonicalAttempt(this.client, attempts, block.number);
    if (!winner && !required) return null;
    assert.ok(winner && winner.receipt.status === '0x1', `${name} has no successful canonical receipt at this block`);
    const {attempt, receipt} = winner;
    assert.equal(receipt.from.toLowerCase(), admin);
    assert.equal(receipt.to?.toLowerCase() ?? null, attempt.step.to);
    assert.equal(BigInt(receipt.effectiveGasPrice), BigInt(attempt.step.gasPrice));
    if (name === 'deploy') assert.equal(receipt.contractAddress?.toLowerCase(), replacementAddress(this.journal.record('source')));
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

  async finalizedBlock() {
    assert.equal(await this.client.getChainId(), 11155111);
    const block = await this.client.getBlock({blockTag: 'finalized'});
    assert.ok(block?.number != null && block.hash, 'Finalized Sepolia block is unavailable');
    return block;
  }

  async checkSnapshot(source, inventory) {
    const finalized = await this.finalizedBlock();
    assert.ok(finalized.number >= BigInt(inventory.block), 'Frozen inventory no longer has finality');
    const block = await this.client.getBlock({blockNumber: BigInt(inventory.block)});
    assert.equal(block.hash, inventory.blockHash, 'Frozen inventory was reorganized; stop and reconcile');
    const close = await this.canonicalProof('close', block);
    assert.equal(close.hash, inventory.closeHash);
    const [state, old] = await Promise.all([this.collectionState(block), this.oldState(block, source)]);
    assert.equal(state.owner, source.oldController);
    assert.equal(state.pendingOwner, zeroAddress);
    assert.equal(state.signer, release.quoteSigner);
    assert.equal(state.mintingPaused, false);
    assert.equal(state.redemptionsPaused, source.redemptionsPaused);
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

  async verifyCustody(source, inventory, opening, block, old) {
    const cutover = await this.client.getBlock({blockNumber: BigInt(opening.block)});
    assert.equal(cutover.hash, opening.blockHash, 'Replacement opening was reorganized; retry');
    const receiptOwners = anchor => inventory.oldReceiptIds.length
      ? this.client.multicall({allowFailure: false, blockNumber: anchor.number,
        contracts: inventory.oldReceiptIds.map(id => ({address: collection, abi: receiptAbi,
          functionName: 'ownerOf', args: [BigInt(id)]}))}) : [];
    const [custody, owners, current] = await Promise.all([
      this.oldState(cutover, source), receiptOwners(cutover), receiptOwners(block),
    ]);
    assert.equal(custody.open, false, 'Old controller was open at cutover');
    assert.equal(custody.remaining, inventory.ids.length, 'Old inventory changed before cutover');
    assert.ok(BigInt(custody.balanceWei) >= BigInt(inventory.oldBalanceWei), 'Old proceeds were withdrawn before cutover');
    assert.ok(custody.tokenBalance >= inventory.oldTokenBalance, 'Old token custody decreased before cutover');
    assert.ok(owners.every(owner => owner.toLowerCase() === source.oldController), 'Old receipt custody changed before cutover');
    await sameBlock(this.client, cutover);
    return {cutoverBlock: opening.block, cutoverBlockHash: opening.blockHash,
      currentOldReceipts: current.filter(owner => owner.toLowerCase() === source.oldController).length,
      currentOldProceedsWei: old.balanceWei};
  }

  async verifyCurrent(block, {source, inventory, artifact}, opening) {
    const credentials = await this.readCredentials();
    assert.equal(credentials.integrity, source.credentialIntegrity, 'Original credential identity changed');
    assert.equal(credentials.controls, source.credentialControls, 'Unaffected credential controls changed');
    const [state, old] = await Promise.all([this.collectionState(block), this.oldState(block, source)]);
    assert.equal(state.signer, release.quoteSigner);
    assert.equal(state.mintingPaused, false);
    assert.equal(old.priceWei, inventory.priceWei, 'Old sale price changed');
    assert.equal(old.open, false, 'Old controller reopened');
    assert.equal(old.remaining, inventory.ids.length, 'Old controller inventory changed after close');
    const address = replacementAddress(source);
    assert.equal(state.owner, address, 'Unexpected collection owner');
    assert.equal(state.pendingOwner, zeroAddress, 'Unexpected pending collection owner');
    const custody = await this.verifyCustody(source, inventory, opening, block, old);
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
    assert.equal(open, true, 'The V2 sale is not open');
    assert.equal(allocator.toLowerCase(), source.allocator);
    const orders = await this.client.multicall({allowFailure: false, blockNumber: block.number,
      contracts: inventory.ids.map(id => ({address, abi: artifact.abi, functionName: 'allocationOrderOf', args: [BigInt(id)]}))});
    const {allocations, ...supply} = replacementSupply(inventory, state.issuedIds, orders, Number(remaining), Number(allocatedCount));
    const allocatedIds = new Set([...allocations.values()].flat());
    assert.ok(credentials.activatedIds.every(id => allocatedIds.has(id)), 'An active paid credential has no matching controller allocation');
    for (const [order, expected] of allocations) {
      const allocated = await this.client.readContract({address, abi: artifact.abi, functionName: 'allocatedCards',
        args: [order], blockNumber: block.number});
      assert.deepEqual(allocated.map(Number).sort((a, b) => a - b), expected, 'Order allocation and per-card index disagree');
      assert.ok(expected.length >= 1 && expected.length <= 15);
    }
    return {oldSaleClosed: true, sameCollection: true, runtimeHash: keccak256(code), open,
      priceWei: price.toString(), remaining: Number(remaining), retainedOldReceipts: inventory.oldReceiptIds.length,
      retainedOldProceedsWei: inventory.oldBalanceWei, ...custody, activePaidCredentials: credentials.activated, ...supply};
  }

  async verify() {
    const loaded = await this.validateJournal();
    const {source, names, inventory} = loaded;
    const block = await confirmedBlock(this.client);
    const transactions = {};
    for (const name of names) transactions[name] = await this.canonicalProof(name, block);
    await this.checkSnapshot(source, inventory);
    const state = await this.verifyCurrent(block, loaded, transactions.open);
    await sameBlock(this.client, block);
    const finalized = await this.finalizedBlock();
    return {version: 2, chainId: 11155111, collection, oldController: source.oldController,
      controller: replacementAddress(source), admin, allocationOperator: source.allocator,
      artifactHash: source.artifactHash, compilerInputHash: source.compilerInputHash,
      perTransactionFeeCapWei: perTxCap.toString(), totalFeeCapWei: totalCap.toString(),
      verifiedThrough: 'open', complete: true, block: Number(block.number), blockHash: block.hash,
      transactionsFinalized: Object.values(transactions).every(proof => BigInt(proof.block) <= finalized.number),
      initialCount: inventory.ids.length, poolSha256: inventory.idsHash, snapshotBlock: inventory.block,
      snapshotBlockHash: inventory.blockHash, ...state, transactions};
  }
}

if (import.meta.main) {
  try {
    assert.deepEqual(process.argv.slice(2), ['verify'], 'Use npm run dmx-sale:sepolia-verify');
    privateDirectory(replacementDirectory, root, 'existing');
    const runner = new ReplacementRelease({client: provider(), journal: replacementJournal(replacementDirectory)});
    console.log(JSON.stringify(await runner.verify(), null, 2));
  } catch (error) {
    console.error(safeFailure(error));
    process.exitCode = 1;
  }
}
