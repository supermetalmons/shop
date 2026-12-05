import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, toHex, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { perTxCap, totalCap } from './deployment.mjs';
import { canonicalAttempt, checkCanonicalProof, inspectAttempts, journaledSteps, replacementFees, validateProofHistory, verifyReleaseSnapshot, waitForWinner } from './releaseRecovery.mjs';

const wallet = privateKeyToAccount('0x' + 'ab'.repeat(32));
const address = wallet.address.toLowerCase();
const nonce = 3;
const blockNumber = 100n;
const hashAt = number => toHex(number, {size: 32});

async function signedAttempt(price, transactionNonce = nonce) {
  const gas = 30_000n;
  const raw = await wallet.signTransaction({type: 'legacy', chainId: 11155111, nonce: transactionNonce, to: address,
    data: '0xabcd', value: 0n, gas, gasPrice: price});
  const step = {nonce: transactionNonce, gasLimit: gas.toString(), gasPrice: price.toString(), maximumFeeWei: (gas * price).toString()};
  return {raw, hash: keccak256(raw), step};
}

const original = await signedAttempt(1_001n);
const replacement = await signedAttempt(1_102n);
const attempts = [original, replacement];

const signedNames = ['deploy', 'nominate', 'accept', 'open'];
const proofPlan = {nonce: 0, admin: address, address: '0x' + 'bc'.repeat(20), count: 499};

function openingProof(attempt, height) {
  const gasUsed = 23_000;
  return {
    hash: attempt.hash, nonce: attempt.step.nonce, gasUsed, feeWei: (BigInt(gasUsed) * BigInt(attempt.step.gasPrice)).toString(),
    block: height, blockHash: hashAt(BigInt(height)), remaining: proofPlan.count, open: true, runtimeHash: hashAt(12n),
    owner: proofPlan.address, pendingOwner: zeroAddress,
  };
}

function proofJournal(proofs, name = 'open') {
  const base = name + '-verified';
  const records = new Map(proofs.map((proof, index) => [index ? base + '-' + index : base, proof]));
  return {has: key => records.has(key), record: key => records.get(key)};
}

test('a signed step interrupted before its first proof has no verified history', () => {
  assert.equal(validateProofHistory('open', proofJournal([]), [original], proofPlan, signedNames), undefined);
});

test('reorg history may retain orphaned winners and a reincluded original, but every proof needs its signed attempt', () => {
  const proofs = [openingProof(original, 102), openingProof(replacement, 100), openingProof(original, 101)];
  const journal = proofJournal(proofs);
  assert.deepEqual(validateProofHistory('open', journal, attempts, proofPlan, signedNames), proofs[2]);
  assert.throws(() => validateProofHistory('open', journal, [original], proofPlan, signedNames));
});

test('an earlier step may record the end-of-block state of a later step after a reorg', () => {
  const proof = {...openingProof(original, 100), remaining: proofPlan.count - 2};
  const plan = {...proofPlan, nonce: original.step.nonce};
  assert.deepEqual(validateProofHistory('deploy', proofJournal([proof], 'deploy'), [original], plan, signedNames), proof);
});

test('a deployment proof can show another phase only if the corresponding step was signed', () => {
  const plan = {...proofPlan, nonce};
  const opening = openingProof(original, 100);
  const closed = {...opening, open: false};
  const phases = [
    {...closed, owner: plan.admin},
    {...closed, owner: plan.admin, pendingOwner: plan.address},
    closed,
    opening,
  ];
  for (const [index, proof] of phases.entries()) {
    const journal = proofJournal([proof], 'deploy');
    const throughPhase = signedNames.slice(0, index + 1);
    assert.deepEqual(validateProofHistory('deploy', journal, [original], plan, throughPhase), proof);
    if (index > 0) assert.throws(() => validateProofHistory('deploy', journal, [original], plan, throughPhase.slice(0, -1)));
  }
});

test('a returning inclusion can repeat its original proof but cannot contradict it after an intervening reorg', () => {
  const first = openingProof(original, 100);
  const alternative = openingProof(replacement, 101);
  const returned = {...first};
  assert.deepEqual(validateProofHistory('open', proofJournal([first, alternative, returned]), attempts, proofPlan, signedNames), returned);
  const changed = {...returned, remaining: returned.remaining - 1};
  assert.throws(() => validateProofHistory('open', proofJournal([first, alternative, changed]), attempts, proofPlan, signedNames));
});

test('a canonical proof must agree with every saved record of its inclusion, including a nonlatest one', () => {
  const first = openingProof(original, 100);
  const alternative = openingProof(replacement, 101);
  const journal = proofJournal([first, alternative]);
  const changed = {...first, remaining: first.remaining - 1};
  assert.doesNotThrow(() => checkCanonicalProof('open', journal, {...first}));
  assert.throws(() => checkCanonicalProof('open', journal, changed));
  assert.doesNotThrow(() => checkCanonicalProof('open', journal, {...changed, blockHash: hashAt(900n)}));
  assert.throws(() => checkCanonicalProof('open', proofJournal([changed, alternative, first]), first));
});

test('a proof naming another release step’s signed hash cannot validate this step', async () => {
  const otherStep = await signedAttempt(1_001n, nonce - 1);
  const misplaced = {...openingProof(original, 100), hash: otherStep.hash};
  const records = new Map([['open-verified', misplaced], ['accept-signed', otherStep]]);
  const journal = {has: key => records.has(key), record: key => records.get(key)};
  assert.throws(() => validateProofHistory('open', journal, attempts, proofPlan, signedNames));
});

test('invalid proof nonce, gas use, paid fee, block hash or remaining supply is rejected even in an older revision', () => {
  const first = openingProof(original, 100);
  const latest = openingProof(replacement, 101);
  const tooMuchGas = Number(original.step.gasLimit) + 1;
  for (const change of [
    {nonce: nonce + 1},
    {gasUsed: tooMuchGas, feeWei: (BigInt(tooMuchGas) * BigInt(original.step.gasPrice)).toString()},
    {feeWei: (BigInt(first.feeWei) + 1n).toString()},
    {blockHash: '0x1234'},
    {remaining: proofPlan.count + 1},
  ]) {
    const journal = proofJournal([{...first, ...change}, latest]);
    assert.throws(() => validateProofHistory('open', journal, attempts, proofPlan, signedNames), JSON.stringify(change));
  }
});

function fixture(afterSleep = () => {}) {
  const state = {head: blockNumber, latestNonce: nonce, pendingNonce: nonce, visible: new Set(), receipts: new Map(), mined: new Map(),
    broadcasts: [], time: 0, waits: 0};
  const block = number => ({number, hash: hashAt(number)});
  const nonceFor = tag => tag === 'pending' ? state.pendingNonce : state.latestNonce;
  function include(attempt, status = '0x1') {
    state.visible.clear();
    state.latestNonce = state.pendingNonce = nonce + 1;
    const receipt = {transactionHash: attempt.hash, blockNumber: toHex(blockNumber), blockHash: hashAt(blockNumber), status};
    state.receipts.set(attempt.hash, receipt);
    return receipt;
  }
  function transaction(hash) {
    const receipt = state.mined.get(hash) ?? state.receipts.get(hash);
    if (!receipt && !state.visible.has(hash)) return null;
    return {hash, nonce: toHex(nonce), from: address, to: address, blockHash: receipt?.blockHash ?? null,
      blockNumber: receipt?.blockNumber ?? null};
  }
  function broadcast(raw) {
    const attempt = attempts.find(row => row.raw === raw);
    assert.ok(attempt, 'Only original frozen bytes or the signed replacement may be sent');
    state.broadcasts.push(attempt.hash);
    state.visible.clear();
    state.visible.add(attempt.hash);
    state.pendingNonce = nonce + 1;
    return attempt.hash;
  }
  const client = {
    getChainId: async () => 11155111,
    getBlockNumber: async () => state.head,
    getBlock: async ({blockNumber: number}) => block(number ?? state.head),
    getTransactionCount: async ({address: actor, blockTag}) => {
      assert.equal(actor.toLowerCase(), address);
      return nonceFor(blockTag);
    },
    sendRawTransaction: async ({serializedTransaction}) => broadcast(serializedTransaction),
    request: async ({method, params = []}) => {
      switch (method) {
        case 'eth_getTransactionReceipt': return state.receipts.get(params[0]) ?? null;
        case 'eth_getTransactionByHash': return transaction(params[0]);
        default: throw new Error('Unexpected mock RPC method ' + method);
      }
    },
  };
  const options = {address, pollMs: 10, timeoutMs: 100, now: () => state.time, allowBroadcast: true,
    sleep: async ms => {
      assert.ok(ms > 0, 'Polling must advance time');
      state.time += ms;
      state.waits++;
      assert.ok(state.waits <= 20, 'Observer failed to honor bounded wait');
      await afterSleep(state, include);
    }};
  return {client, state, include, options};
}

for (const [label, candidate] of [['original',original], ['replacement',replacement]]) {
  test('accepts the canonical ' + label + ' when both alternatives are journaled', async () => {
    const f = fixture();
    const receipt = f.include(candidate);
    f.state.head = blockNumber + 3n;
    const result = await waitForWinner(f.client, attempts, f.options);
    assert.equal(result.attempt.hash, candidate.hash);
    assert.equal(result.receipt.transactionHash, receipt.transactionHash);
    assert.deepEqual(f.state.broadcasts, []);
    assert.equal(f.state.waits, 0);
  });
}

test('an included original suppresses replacement broadcasts until three successors exist', async () => {
  const f = fixture(state => { state.head++; });
  f.include(original);
  f.state.head = blockNumber + 1n;
  const seen = await inspectAttempts(f.client, attempts, address);
  assert.equal(seen.winner.attempt.hash, original.hash);
  assert.equal(seen.winner.confirmed, false);
  const result = await waitForWinner(f.client, attempts, f.options);
  assert.equal(result.attempt.hash, original.hash);
  assert.equal(f.state.waits, 2);
  assert.deepEqual(f.state.broadcasts, []);
});

test('an unconfirmed revert may reorganize before the replacement wins', async () => {
  const f = fixture((state, include) => {
    state.receipts.clear();
    include(replacement);
    state.head = blockNumber + 3n;
  });
  f.include(original, '0x0');
  const result = await waitForWinner(f.client, attempts, f.options);
  assert.equal(result.attempt.hash, replacement.hash);
  assert.equal(f.state.waits, 1);
  assert.deepEqual(f.state.broadcasts, []);
});

test('a transaction included before its receipt is indexed suppresses replacement broadcast', async () => {
  const f = fixture((state, include) => {
    include(original);
    state.head = blockNumber + 3n;
  });
  f.state.mined.set(original.hash, {blockNumber: toHex(blockNumber), blockHash: hashAt(blockNumber)});
  f.state.latestNonce = f.state.pendingNonce = nonce + 1;
  const result = await waitForWinner(f.client, attempts, f.options);
  assert.equal(result.attempt.hash, original.hash);
  assert.equal(f.state.waits, 1);
  assert.deepEqual(f.state.broadcasts, []);
});

test('an orphan receipt cannot override the alternative that was mined canonically', async () => {
  const f = fixture();
  f.include(replacement);
  const orphan = {...f.include(original), blockHash: hashAt(blockNumber + 10n)};
  f.state.receipts.set(original.hash, orphan);
  f.state.head = blockNumber + 3n;
  const result = await waitForWinner(f.client, attempts, f.options);
  assert.equal(result.attempt.hash, replacement.hash);
  assert.deepEqual(f.state.broadcasts, []);
});

test('a confirmed reverted winner fails verification and cannot be resubmitted', async () => {
  const f = fixture();
  f.include(replacement, '0x0');
  f.state.head = blockNumber + 3n;
  await assert.rejects(waitForWinner(f.client, attempts, f.options), /revert|fail/i);
  assert.equal((await waitForWinner(f.client, attempts, {...f.options, allowReverted:true})).attempt.hash, replacement.hash);
  assert.deepEqual(f.state.broadcasts, []);
  assert.equal(f.state.waits, 0);
});

test('resuming a journaled deployment cannot rebroadcast if the frozen inventory no longer verifies', async () => {
  const f = fixture();
  await assert.rejects(waitForWinner(f.client, attempts, {...f.options, beforeBroadcast: async () => {
    throw new Error('Credential drain block was reorganized');
  }}), /drain block was reorganized/);
  assert.deepEqual(f.state.broadcasts, []);
});

test('an unknown pending transaction taking the release nonce during predecessor checks prevents rebroadcast', async () => {
  const f = fixture();
  await assert.rejects(waitForWinner(f.client, attempts, {...f.options, beforeBroadcast: async () => {
    f.state.pendingNonce = nonce + 1;
  }}), /nonce is occupied by an unknown transaction/);
  assert.deepEqual(f.state.broadcasts, []);
});

for (const alreadyMined of [false, true]) {
  test('a release transaction ' + (alreadyMined ? 'mined' : 'visible') + ' during predecessor checks is observed without rebroadcasting', async () => {
    const winner = alreadyMined ? original : replacement;
    const f = fixture((state, include) => {include(winner); state.head = blockNumber + 3n;});
    const result = await waitForWinner(f.client, attempts, {...f.options, beforeBroadcast: async () => {
      if (alreadyMined) f.include(winner);
      else {f.state.visible.add(winner.hash); f.state.pendingNonce = nonce + 1;}
    }});
    assert.equal(result.attempt.hash, winner.hash);
    assert.deepEqual(f.state.broadcasts, []);
  });
}

for (const pending of [false, true]) {
  test(pending ? 'submits only the absent signed replacement over a known pending original' :
    'rebroadcasts only the latest signed bytes when the nonce is free', async () => {
    const f = fixture((state, include) => {
      if (state.waits < 2) return;
      include(replacement);
      state.head = blockNumber + 3n;
    });
    if (pending) {
      f.state.visible.add(original.hash);
      f.state.pendingNonce++;
    }
    const seen = await inspectAttempts(f.client, attempts, address);
    assert.equal(seen.winner, null);
    assert.deepEqual([...seen.visible], pending ? [original.hash] : []);
    assert.equal(seen.latestNonce, nonce);
    assert.equal(seen.pendingNonce, pending ? nonce + 1 : nonce);
    const result = await waitForWinner(f.client, attempts, {...f.options, beforeBroadcast: async () => {}});
    assert.equal(result.attempt.hash, replacement.hash);
    assert.deepEqual(f.state.broadcasts, [replacement.hash]);
  });
}

for (const latest of [nonce, nonce + 1]) {
  test('an unknown occupied nonce fails closed at latest nonce ' + latest, async () => {
    const f = fixture();
    f.state.latestNonce = latest;
    f.state.pendingNonce = nonce + 1;
    await assert.rejects(waitForWinner(f.client, attempts, f.options), /nonce|occup|reconcil/i);
    assert.deepEqual(f.state.broadcasts, []);
    assert.equal(f.state.waits, 0);
  });
}

test('a read-only observer times out without broadcasting a missing attempt', async () => {
  const f = fixture();
  await assert.rejects(waitForWinner(f.client, attempts, {...f.options, allowBroadcast: false, timeoutMs: 30}), /wait expired/i);
  assert.deepEqual(f.state.broadcasts, []);
  assert.ok(f.state.time >= 30 && f.state.time <= 40);
});

test('a visible replacement is never rebroadcast while waiting for inclusion', async () => {
  const f = fixture();
  f.state.visible.add(replacement.hash);
  f.state.pendingNonce++;
  await assert.rejects(waitForWinner(f.client, attempts, {...f.options, timeoutMs: 30}), /wait expired/i);
  assert.deepEqual(f.state.broadcasts, []);
});

test('replacement fees round the minimum increase upward, reserve only the winning attempt and respect both budgets', () => {
  const {step} = original;
  assert.throws(() => replacementFees(step, 1_101n, 0n));
  const updated = replacementFees(step, 1_102n, 0n);
  assert.equal(updated.gasLimit, step.gasLimit);
  assert.equal(updated.nonce, step.nonce);
  assert.equal(updated.gasPrice, '1102');
  const cost = BigInt(step.gasLimit) * 1_102n;
  assert.equal(BigInt(updated.maximumFeeWei), cost);
  assert.doesNotThrow(() => replacementFees(step, 1_102n, totalCap - cost));
  assert.throws(() => replacementFees(step, 1_102n, totalCap - cost + 1n));
  assert.throws(() => replacementFees(step, perTxCap / BigInt(step.gasLimit) + 1n, 0n));
});


test('release journals require a contiguous sequence of steps, signed alternatives and verified revisions', () => {
  const complete = ['deploy-signed', 'deploy-verified', 'nominate-signed', 'nominate-verified',
    'accept-signed', 'accept-verified', 'open-signed', 'open-verified'].map(name => name + '.json');
  assert.deepEqual(journaledSteps([]), []);
  assert.deepEqual(journaledSteps(complete.slice(0, 3)), ['deploy', 'nominate']);
  assert.deepEqual(journaledSteps([...complete, 'deploy-signed-1.json', 'deploy-signed-2.json', 'open-verified-1.json']),
    ['deploy', 'nominate', 'accept', 'open']);
  for (const files of [
    complete.filter(name => !name.startsWith('nominate-')),
    complete.filter(name => name !== 'accept-verified.json'),
    complete.filter(name => name !== 'open-signed.json'),
    ['deploy-signed.json', 'nominate-signed.json'],
    ['deploy-signed-1.json'],
    ['deploy-signed.json', 'deploy-verified-2.json'],
    [...complete, 'open-signed-2.json'],
    [...complete, 'open-verified-3.json'],
  ]) assert.throws(() => journaledSteps(files), /Missing|no signed attempt/);
});

test('read-only proofs use one confirmed anchor and reject mixed forks or lost confirmations', async () => {
  const old = hashAt(99n);
  const anchorHash = hashAt(100n);
  const newHash = hashAt(200n);
  let head;
  let canonical;
  const client = {
    getChainId: async () => 11155111,
    getBlockNumber: async () => head,
    getBlock: async ({blockNumber: number}) => ({number, hash: canonical.get(number)}),
  };
  const run = async (change = () => {}) => {
    head = 103n;
    canonical = new Map([[99n, old], [100n, anchorHash]]);
    const readProof = async (name, anchor) => {
      assert.deepEqual(anchor, {number: 100n, hash: anchorHash});
      if (name === 'deploy') return {block: 99, blockHash: old};
      return {block: 100, blockHash: anchorHash};
    };
    return verifyReleaseSnapshot(client, ['deploy', 'nominate'], readProof, async (last, anchor) => {
      assert.equal(last, 'nominate');
      assert.equal(anchor.number, 100n);
      change();
      return {open: false};
    });
  };
  assert.deepEqual((await run()).transactions, {deploy: {block: 99, blockHash: old}, nominate: {block: 100, blockHash: anchorHash}});
  await assert.rejects(run(() => canonical.set(99n, newHash)), /reorganized/);
  await assert.rejects(run(() => canonical.set(100n, newHash)), /reorganized/);
  await assert.rejects(run(() => { head = 102n; }), /lost its required confirmations/);

  const f = fixture();
  f.include(replacement);
  assert.equal(await canonicalAttempt(f.client, attempts, blockNumber - 1n), null);
  assert.equal((await canonicalAttempt(f.client, attempts, blockNumber)).attempt.hash, replacement.hash);
  assert.deepEqual(f.state.broadcasts, []);
});
