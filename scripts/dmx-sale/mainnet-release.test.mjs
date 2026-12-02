import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {privateKeyToAccount} from 'viem/accounts';
import {decodeAbiParameters, decodeFunctionData, keccak256, parseAbi, parseAbiParameters, parseTransaction, toHex, zeroAddress} from 'viem';
const account = privateKeyToAccount(`0x${'ab'.repeat(32)}`);
const deploymentUrl = new URL('../../releases/dmx-mainnet-v1/deployments.json', import.meta.url);
const deployment = JSON.parse(readFileSync(deploymentUrl, 'utf8'));
const publicPins = {...deployment, collection: {...deployment.collection,
  admin: account.address.toLowerCase(), runtimeKeccak256: keccak256('0x6000')}};
const hooks = registerHooks({load(url, context, next) {
  if (url === deploymentUrl.href) return {format: 'json', source: JSON.stringify(publicPins), shortCircuit: true};
  return next(url, context);
}});
const {MainnetClosedRelease, acceptedV2SourceSha256, fitMainnetReleaseFees,
  mainnetReleaseAddress, mainnetReleaseCall, mainnetReleaseSteps} = await import('./mainnet-release.mjs');
const {admin, collection, digest, quoteSigner, reservedIds, unitPriceWei} = await import('./mainnet-state.mjs');
const {validateMainnetRaw, verifyMainnetAttempt} = await import('./mainnet-transactions.mjs');
hooks.deregister();

const allocator = `0x${'22'.repeat(20)}`;
const renderer = `0x${'33'.repeat(20)}`;
const hash = value => `0x${BigInt(value).toString(16).padStart(64, '0')}`;
const artifact = {
  abi: parseAbi(['constructor(address collection,address admin,uint256[] cardIds,uint256 unitPriceWei)',
    'function acceptCollectionOwnership()', 'function setAllocationOperator(address)', 'function setSaleOpen(bool)']),
  bytecode: {object: '0x6000'}, deployedBytecode: {object: '0x6000', immutableReferences: {}},
};
const standardInput = {language: 'Solidity', sources: {'fixture.sol': {content: 'fixture'}}};
const credentials = {controlsHash: 'a'.repeat(64), integrityHash: 'b'.repeat(64), latestReservedRevocationMs: 0};

function journal() {
  const records = new Map();
  return {records, has: name => records.has(name), record: name => structuredClone(records.get(name)),
    files: () => [...records.keys()].map(name => `${name}.json`),
    save: (name, value) => {
      if (records.has(name)) assert.deepEqual(records.get(name), value, 'Frozen records cannot change');
      else records.set(name, structuredClone(value));
    }};
}

function fixture() {
  const store = journal();
  const state = {chainId: 1, nonce: 68, pendingNonce: 68, ownerBalance: 500_000n, allocatorBalance: 0n,
    allocatorCode: undefined, occupiedCode: undefined, credentials: structuredClone(credentials),
    estimates: [1000n, 100n, 100n, 100n], simulationStatus: 'success',
    simulations: [], afterSimulation: null, baselineCalls: 0, signCalls: 0, broadcasts: 0,
    head: 100n, finalized: 90n, transactions: new Map(), interruptAfterSigning: false,
    collectionOwner: null, renderer, mintingPaused: false, redemptionsPaused: true,
    issuance: Array(reservedIds.length * 2).fill(false), saleOpen: false, reorg: false};
  const address = mainnetReleaseAddress({admin, startNonce: 68});
  const stageAt = number => mainnetReleaseSteps.reduce((stage, name, index) => {
    const tx = state.transactions.get(name);
    return tx && tx.block <= number ? index : stage;
  }, -1);
  const client = {
    getChainId: async () => state.chainId,
    getBlockNumber: async () => state.head,
    getBlock: async ({blockTag, blockNumber}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? state.finalized : state.head);
      return {number, hash: state.reorg && blockNumber !== undefined ? hash(999) : hash(number),
        baseFeePerGas: blockTag === 'pending' ? 110n : 100n, timestamp: 2_000_000_000n};
    },
    getBalance: async ({address}) => address === admin ? state.ownerBalance : state.allocatorBalance,
    getCode: async ({address: target, blockNumber}) => target === collection ? '0x6000'
      : target === allocator ? state.allocatorCode : stageAt(blockNumber ?? state.head) >= 0 ? '0x6000' : state.occupiedCode,
    getTransactionCount: async ({blockTag}) => blockTag === 'pending' ? state.pendingNonce : state.nonce,
    estimateMaxPriorityFeePerGas: async () => 2n,
    getGasPrice: async () => 200n,
    estimateGas: async ({nonce}) => state.estimates[nonce - 68] ?? 100n,
    call: async () => ({data: '0x'}),
    multicall: async ({contracts, blockNumber}) => {
      const stage = stageAt(blockNumber);
      if (contracts[0].address === collection) return [state.collectionOwner ?? (stage >= 2 ? address : admin),
        stage === 1 ? address : zeroAddress, quoteSigner, state.renderer, state.mintingPaused,
        state.redemptionsPaused, ...state.issuance];
      assert.equal(contracts[0].address, address);
      return [collection, admin, zeroAddress, BigInt(unitPriceWei), 15n, 499n, state.saleOpen,
        stage >= 3 ? allocator : zeroAddress, 0n];
    },
    request: async ({method, params}) => {
      const observed = [...state.transactions.values()].find(tx => tx.attempt.hash === params[0]);
      if (!observed) return null;
      const {attempt, block} = observed;
      const tx = parseTransaction(attempt.raw);
      if (method === 'eth_getTransactionReceipt') return {transactionHash: attempt.hash,
        blockNumber: toHex(block), blockHash: hash(block), status: '0x1', from: admin,
        to: tx.to ?? null, gasUsed: toHex(BigInt(attempt.step.gasEstimate)), effectiveGasPrice: '0x66'};
      assert.equal(method, 'eth_getTransactionByHash');
      return {hash: attempt.hash, blockNumber: toHex(block), blockHash: hash(block), from: admin,
        type: '0x2', chainId: '0x1', nonce: toHex(tx.nonce), to: tx.to ?? null, value: toHex(tx.value ?? 0n),
        input: tx.data ?? '0x', gas: toHex(tx.gas), maxFeePerGas: toHex(tx.maxFeePerGas),
        maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas)};
    },
    simulateBlocks: async args => {
      state.simulations.push(structuredClone(args));
      state.afterSimulation?.();
      return [{calls: state.estimates.map(gasUsed => ({status: state.simulationStatus, gasUsed}))}];
    },
  };
  const baseline = async () => {
    state.baselineCalls++;
    return {nonce: state.nonce, credentials: structuredClone(credentials),
      latest: {renderer, redemptionsPaused: true}, finalized: {block: 90, blockHash: hash(90)}};
  };
  const runner = new MainnetClosedRelease({client, journal: store, baseline,
    readBuild: () => ({artifact: structuredClone(artifact), standardInput: structuredClone(standardInput)}),
    readCredentials: () => structuredClone(state.credentials),
    sign: async (step, data, options) => {
      state.signCalls++;
      assert.equal(options.admin, admin);
      return account.signTransaction({chainId: 1, type: 'eip1559', nonce: step.nonce,
        ...(step.to ? {to: step.to} : {}), data, value: BigInt(step.value), gas: BigInt(step.gasLimit),
        maxFeePerGas: BigInt(step.maxFeePerGas), maxPriorityFeePerGas: BigInt(step.maxPriorityFeePerGas)});
    },
    transact: async args => {
      const name = `${args.name}-signed`;
      if (!store.has(name)) {
        await args.beforeSign();
        const raw = await args.sign(args.step, args.data);
        await validateMainnetRaw(raw, args.admin, args.step, args.data, args.maximumFeeWei, args.gasCap);
        store.save(name, {admin, step: args.step, raw, hash: keccak256(raw)});
      }
      if (state.interruptAfterSigning) throw new Error('Local interruption after durable signing');
      const attempt = store.record(name);
      if (!state.transactions.has(args.name)) {
        await args.beforeBroadcast();
        state.broadcasts++;
        const block = state.head + 1n;
        state.transactions.set(args.name, {attempt, block});
        state.head = block + 3n;
        state.nonce = state.pendingNonce = attempt.step.nonce + 1;
        state.ownerBalance -= BigInt(attempt.step.gasEstimate) * 102n;
      }
      return verifyMainnetAttempt(client, [attempt]);
    },
  });
  return {runner, store, state, client};
}

async function prepared() {
  const f = fixture();
  await f.runner.prepare(allocator, '400000', true);
  return f;
}

test('closed-release fee fitting preserves padded limits and clamps four offers to the existing budget', () => {
  const quote = {baseFeePerGas: '100', maxPriorityFeePerGas: '2', maxFeePerGas: '202'};
  const estimates = [1000n, 100n, 100n, 100n];
  const result = fitMainnetReleaseFees(estimates, quote, '200000');
  assert.deepEqual(result.fees.map(value => value.gasLimit), ['1200', '120', '120', '120']);
  assert.equal(result.quote.maxFeePerGas, '128');
  assert.equal(result.aggregateMaximumFeeWei, '199680');
  assert.equal(result.cappedToBudget, true);
  assert.equal(fitMainnetReleaseFees(estimates, quote, '400000').cappedToBudget, false);
  for (const [values, ceiling] of [[estimates, '159119'], [[0n, 100n, 100n, 100n], '400000'],
    [[32_000_001n, 100n, 100n, 100n], '999999999999'], [[100n], '400000']]) {
    assert.throws(() => fitMainnetReleaseFees(values, quote, ceiling));
  }
});

test('unsigned preparation freezes exactly four closed calls with the accepted constructor and zero allocator funding', async () => {
  const f = await prepared();
  const {source, artifact: frozenArtifact} = f.runner.source();
  assert.deepEqual(mainnetReleaseSteps, ['deploy', 'nominate', 'accept', 'allocator']);
  assert.equal(source.acceptedSourceSha256, acceptedV2SourceSha256);
  assert.equal(source.allocatorFundingDeferred, true);
  assert.equal(source.allocatorBalanceWei, '0');
  assert.equal(source.address, mainnetReleaseAddress(source));
  assert.equal(source.reserveHash, digest(reservedIds));
  assert.equal(source.unitPriceWei, '120000000000000000');
  assert.equal(f.state.signCalls, 0);
  assert.deepEqual(f.store.files(), ['controller-artifact.json', 'compiler-input.json', 'source.json']);
  const calls = f.state.simulations[0].blocks[0].calls;
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(call => call.nonce), [68, 69, 70, 71]);
  assert.ok(calls.every(call => call.value === 0n));
  const deployment = mainnetReleaseCall('deploy', source, frozenArtifact);
  const args = decodeAbiParameters(parseAbiParameters('address,address,uint256[],uint256'),
    `0x${deployment.data.slice(frozenArtifact.bytecode.object.length)}`);
  assert.deepEqual([args[0].toLowerCase(), args[1].toLowerCase(), args[2], args[3]],
    [collection, admin, reservedIds.map(BigInt), BigInt(unitPriceWei)]);
  assert.equal(deployment.to, null);
  const nomination = decodeFunctionData({abi: parseAbi(['function transferOwnership(address)']),
    data: mainnetReleaseCall('nominate', source, frozenArtifact).data});
  assert.equal(nomination.functionName, 'transferOwnership');
  assert.equal(nomination.args[0].toLowerCase(), source.address);
  assert.deepEqual(decodeFunctionData({abi: frozenArtifact.abi, data: mainnetReleaseCall('accept', source, frozenArtifact).data}),
    {functionName: 'acceptCollectionOwnership', args: undefined});
  assert.deepEqual(decodeFunctionData({abi: frozenArtifact.abi, data: mainnetReleaseCall('allocator', source, frozenArtifact).data}),
    {functionName: 'setAllocationOperator', args: [allocator]});
  assert.throws(() => mainnetReleaseCall('open', source, frozenArtifact), /opening/);
  await assert.rejects(f.runner.runStep('open'), /four closed-release/);
});

test('repeated preparation reuses the frozen plan and rejects changed allocator, budget or funding decision', async () => {
  const f = await prepared();
  const before = structuredClone([...f.store.records]);
  f.runner.baseline = () => assert.fail('A frozen release must not rediscover its nonce');
  f.runner.readBuild = () => assert.fail('A frozen release must not replace its artifact');
  const result = await f.runner.prepare(allocator, '400000', true);
  assert.equal(result.startNonce, 68);
  assert.deepEqual([...f.store.records], before);
  await assert.rejects(f.runner.prepare(`0x${'44'.repeat(20)}`, '400000', true));
  await assert.rejects(f.runner.prepare(allocator, '400001', true));
  await assert.rejects(f.runner.prepare(allocator, '400000', false));
});

test('preparation rejects an unfunded non-deferred operator, occupied addresses, failed simulation and uncovered budget', async () => {
  for (const configure of [f => {f.state.allocatorCode = '0x6000';}, f => {f.state.occupiedCode = '0x6000';},
    f => {f.state.simulationStatus = 'failure';}, f => {f.state.ownerBalance = 399999n;},
    f => {f.state.chainId = 11155111;}]) {
    const f = fixture(); configure(f);
    await assert.rejects(f.runner.prepare(allocator, '400000', true));
    assert.equal(f.store.has('source'), false);
    assert.equal(f.state.signCalls, 0);
  }
  const unfunded = fixture();
  await assert.rejects(unfunded.runner.prepare(allocator, '400000', false), /Fund the allocator/);
  const funded = fixture(); funded.state.allocatorBalance = 1n;
  assert.equal((await funded.runner.prepare(allocator, '400000', false)).allocatorFundingDeferred, false);
  for (const address of [zeroAddress, admin, collection, quoteSigner]) {
    const f = fixture();
    await assert.rejects(f.runner.prepare(address, '400000', true));
    assert.equal(f.store.has('source'), false);
  }
});

test('preparation refuses nonce or original-credential changes during simulation before writing the source', async () => {
  for (const change of [f => {f.state.nonce++;}, f => {f.state.pendingNonce++;},
    f => {f.state.credentials.controlsHash = 'c'.repeat(64);}]) {
    const f = fixture();
    f.state.afterSimulation = () => change(f);
    await assert.rejects(f.runner.prepare(allocator, '400000', true), /changed during preparation/);
    assert.deepEqual(f.store.files(), []);
  }
});

test('a missing source with saved transaction evidence cannot create a replacement plan', async () => {
  const f = fixture();
  f.store.save('deploy-signed', {hash: hash(1)});
  await assert.rejects(f.runner.prepare(allocator, '400000', true), /original frozen source/);
  assert.equal(f.state.baselineCalls, 0);
});

test('source validation rejects drift in public pins, artifact inputs, constructor, calls and aggregate budget', async () => {
  const f = await prepared();
  const initial = structuredClone([...f.store.records]);
  for (const mutate of [
    s => {s.chainId = 11155111;}, s => {s.admin = allocator;}, s => {s.collection = allocator;},
    s => {s.unitPriceWei = '1';}, s => {s.reserveHash = 'c'.repeat(64);},
    s => {s.acceptedSourceSha256 = 'c'.repeat(64);}, s => {s.address = allocator;},
    s => {s.allocator = s.address;}, s => {s.steps.deploy.nonce++;}, s => {s.steps.accept.to = collection;},
    s => {s.steps.allocator.value = '1';}, s => {s.steps.deploy.dataHash = hash(1);},
    s => {s.steps.nominate.maxFeePerGas = '1';}, s => {s.steps.accept.maximumFeeWei = '1';},
    s => {s.aggregateMaximumFeeWei = '1';}, s => {s.maximumFeeWei = '1';},
    s => {s.steps.open = {...s.steps.allocator};},
  ]) {
    f.store.records.clear(); for (const [name, value] of structuredClone(initial)) f.store.records.set(name, value);
    mutate(f.store.records.get('source'));
    assert.throws(() => f.runner.source());
  }
  for (const name of ['controller-artifact', 'compiler-input']) {
    f.store.records.clear(); for (const [key, value] of structuredClone(initial)) f.store.records.set(key, value);
    f.store.records.get(name).changed = true;
    assert.throws(() => f.runner.source());
  }
});

test('closed controller state checks reject price, ownership, allocation, opening and runtime changes', async () => {
  const f = await prepared();
  const {source, artifact} = f.runner.source();
  const values = [collection, admin, zeroAddress, BigInt(unitPriceWei), 15n, 499n, false, allocator, 0n];
  f.client.getCode = async () => artifact.deployedBytecode.object;
  f.client.multicall = async () => values;
  const block = {number: 100n, hash: hash(100)};
  assert.equal((await f.runner.controllerState(source, artifact, block)).saleOpen, false);
  for (const [index, value] of [[0, allocator], [1, allocator], [2, allocator], [3, 1n], [4, 14n], [5, 498n], [6, true], [8, 1n]]) {
    const changed = [...values]; changed[index] = value;
    f.client.multicall = async () => changed;
    await assert.rejects(f.runner.controllerState(source, artifact, block));
  }
  f.client.multicall = async () => values;
  f.client.getCode = async () => '0x6001';
  await assert.rejects(f.runner.controllerState(source, artifact, block), /runtime/);
});

test('a closed release rejects any saved opening transaction before other work', async () => {
  const f = await prepared();
  f.store.save('open-signed', {hash: hash(1)});
  const {source, artifact} = f.runner.source();
  await assert.rejects(f.runner.validatedAttempts(source, artifact), /opening/);
});

test('the four mainnet steps remain closed and verification waits for finality without writing or signing', async () => {
  const f = await prepared();
  for (const name of mainnetReleaseSteps) await f.runner.runStep(name);
  assert.deepEqual([f.state.signCalls, f.state.broadcasts], [4, 4]);
  assert.equal(f.state.nonce, 72);
  const before = structuredClone([...f.store.records]);
  const pending = await f.runner.verify();
  assert.equal(pending.complete, false);
  assert.equal(pending.allFinalized, false);
  assert.equal(pending.saleOpen, false);
  assert.equal(pending.allocatorBalanceWei, '0');
  assert.equal(pending.allocatorFundingDeferred, true);
  assert.equal(pending.actualFeeWei, '132600');
  assert.deepEqual([...f.store.records], before);
  f.state.finalized = f.state.head;
  const complete = await f.runner.verify();
  assert.equal(complete.complete, true);
  assert.equal(complete.allFinalized, true);
  assert.equal(complete.saleOpen, false);
  assert.equal(complete.remaining, 499);
  assert.equal(complete.allocatedCount, 0);
  assert.deepEqual([...f.store.records], before);
  for (const name of mainnetReleaseSteps) await f.runner.runStep(name);
  assert.deepEqual([f.state.signCalls, f.state.broadcasts], [4, 4]);
  assert.deepEqual([...f.store.records], before);
});

test('completed verification retains the finalized anchor and also reports checked latest state', async () => {
  const f = await prepared();
  for (const name of mainnetReleaseSteps) await f.runner.runStep(name);
  f.state.finalized = f.state.transactions.get('allocator').block;
  const before = structuredClone([...f.store.records]);
  const result = await f.runner.verify();
  assert.equal(result.complete, true);
  assert.equal(result.allFinalized, true);
  assert.equal(result.block, Number(f.state.finalized));
  assert.equal(result.blockHash, hash(f.state.finalized));
  assert.equal(result.latestState.block, Number(f.state.head));
  assert.equal(result.latestState.blockHash, hash(f.state.head));
  assert.ok(result.latestState.block > result.block);
  assert.equal(result.latestState.saleOpen, false);
  assert.equal(result.latestState.remaining, 499);
  assert.deepEqual([...f.store.records], before);
});

test('a finalized closed release cannot hide a more recent opening, inventory or control change', async () => {
  for (const [target, index, value] of [['controller', 6, true], ['controller', 5, 498n],
    ['controller', 7, collection], ['controller', 8, 1n], ['collection', 0, allocator], ['collection', 4, true]]) {
    const f = await prepared();
    for (const name of mainnetReleaseSteps) await f.runner.runStep(name);
    f.state.finalized = f.state.transactions.get('allocator').block;
    const {latestState: _latestState, ...historical} = await f.runner.verify();
    f.store.save('closed-complete', historical);
    const before = structuredClone([...f.store.records]);
    const {source, artifact} = f.runner.source();
    const read = f.client.multicall;
    f.client.multicall = async args => {
      const values = await read(args);
      const selected = target === 'collection' ? collection : source.address;
      if (args.blockNumber > f.state.finalized && args.contracts[0].address === selected) {
        values[index] = value;
      }
      return values;
    };
    assert.equal((await f.runner.state(source, artifact, 'allocator',
      {number: f.state.finalized, hash: hash(f.state.finalized), timestamp: 2_000_000_000n})).saleOpen, false);
    await assert.rejects(f.runner.verify());
    assert.deepEqual([...f.store.records], before);
    assert.deepEqual([f.state.signCalls, f.state.broadcasts], [4, 4]);
  }
});

test('completed verification refuses a latest head older than its finalized state anchor', async () => {
  const f = await prepared();
  for (const name of mainnetReleaseSteps) await f.runner.runStep(name);
  f.state.finalized = f.state.transactions.get('allocator').block;
  const read = f.client.getBlock;
  f.client.getBlock = async args => {
    if (args.blockTag === 'latest') return read({blockNumber: f.state.finalized - 1n});
    return read(args);
  };
  await assert.rejects(f.runner.verify(), /precedes the finalized/);
});

test('completed verification rechecks the latest snapshot after all reads finish', async () => {
  const f = await prepared();
  for (const name of mainnetReleaseSteps) await f.runner.runStep(name);
  f.state.finalized = f.state.transactions.get('allocator').block;
  let changed = false;
  const readBalance = f.client.getBalance;
  const readBlock = f.client.getBlock;
  f.client.getBalance = async args => {
    if (args.address === allocator) changed = true;
    return readBalance(args);
  };
  f.client.getBlock = async args => {
    const block = await readBlock(args);
    return changed && args.blockNumber === f.state.head ? {...block, hash: hash(999)} : block;
  };
  await assert.rejects(f.runner.verify(), /reorganized/);
});

test('interrupted deployment resumes its durable signed bytes without another signature or controller', async () => {
  const f = await prepared();
  f.state.interruptAfterSigning = true;
  await assert.rejects(f.runner.runStep('deploy'), /interruption/);
  const attempt = f.store.record('deploy-signed');
  assert.ok(attempt);
  assert.deepEqual([f.state.signCalls, f.state.broadcasts], [1, 0]);
  assert.equal(f.store.has('nominate-signed'), false);
  f.state.interruptAfterSigning = false;
  await f.runner.runStep('deploy');
  assert.deepEqual(f.store.record('deploy-signed'), attempt);
  assert.deepEqual([f.state.signCalls, f.state.broadcasts], [1, 1]);
  await f.runner.runStep('deploy');
  assert.deepEqual([f.state.signCalls, f.state.broadcasts], [1, 1]);
});

test('a changed reserve, credential controls, ownership, pause state or fee budget stops before signing', async () => {
  for (const change of [f => {f.state.issuance[0] = true;}, f => {f.state.credentials.controlsHash = 'c'.repeat(64);},
    f => {f.state.collectionOwner = allocator;}, f => {f.state.mintingPaused = true;},
    f => {f.state.renderer = allocator;}, f => {f.state.redemptionsPaused = false;},
    f => {f.state.ownerBalance = 1n;}, f => {f.state.reorg = true;}]) {
    const f = await prepared(); change(f);
    await assert.rejects(f.runner.runStep('deploy'));
    assert.deepEqual([f.state.signCalls, f.state.broadcasts], [0, 0]);
    assert.equal(f.store.has('deploy-signed'), false);
  }
});

test('missing or orphaned predecessor transactions cannot advance the ownership handoff', async () => {
  const missing = await prepared();
  await assert.rejects(missing.runner.runStep('nominate'));
  assert.deepEqual([missing.state.signCalls, missing.state.broadcasts], [0, 0]);
  const orphaned = await prepared();
  await orphaned.runner.runStep('deploy');
  orphaned.state.reorg = true;
  await assert.rejects(orphaned.runner.runStep('nominate'), /preceding/);
  assert.deepEqual([orphaned.state.signCalls, orphaned.state.broadcasts], [1, 1]);
  assert.equal(orphaned.store.has('nominate-signed'), false);
});

test('altered saved transaction bytes and missing journal predecessors block recovery', async () => {
  const altered = await prepared();
  await altered.runner.runStep('deploy');
  altered.store.records.get('deploy-signed').hash = hash(1);
  await assert.rejects(altered.runner.runStep('nominate'));
  assert.deepEqual([altered.state.signCalls, altered.state.broadcasts], [1, 1]);

  const gap = await prepared();
  gap.store.save('accept-signed', {admin, raw: '0x01', hash: hash(1)});
  await assert.rejects(gap.runner.verify(), /missing a predecessor/);
  assert.deepEqual([gap.state.signCalls, gap.state.broadcasts], [0, 0]);
});
