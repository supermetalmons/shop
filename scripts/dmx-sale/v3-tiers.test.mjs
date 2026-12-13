import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {decodeFunctionData, encodeAbiParameters, encodeEventTopics, keccak256, parseAbi, parseAbiParameters,
  parseTransaction, toHex, zeroAddress, zeroHash} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';

const owner = privateKeyToAccount('0x' + 'bc'.repeat(32));
const pins = new URL('../../releases/dmx-mainnet-v1/deployments.json', import.meta.url);
const fixturePins = JSON.parse(readFileSync(pins, 'utf8'));
fixturePins.collection.admin = owner.address.toLowerCase();
const hooks = registerHooks({load(url, context, next) {
  return url === pins.href ? {format: 'json', source: JSON.stringify(fixturePins), shortCircuit: true} : next(url, context);
}});
const {TierOperation, configureData, proposedTiers, readTierState, tierPreview, verifyTierEvents} = await import('./v3-tiers.mjs');
const {admin, collection} = await import('./mainnet-state.mjs');
const {poolHash, v2} = await import('./v3-inventory.mjs');
hooks.deregister();

const abi = parseAbi([
  'function configure(uint256 expectedRevision,uint256 unitPriceWei,uint256 walletAllowance,uint256 totalCap,bool paused,(uint256 tierId,bytes32 root,uint256 unitPriceWei,uint256 cap,bool enabled)[] edits)',
  'event DiscountApplied(address indexed buyer,uint256 tierId,uint256 revision,uint256 quantity,uint256 unitPriceWei,bytes32 cardIdsHash)',
  'event TierUpdated(uint256 indexed tierId,bytes32 root,uint256 unitPriceWei,uint256 cap,bool enabled)',
  'event PricingUpdated(uint256 indexed revision,uint256 unitPriceWei,uint256 walletAllowance,uint256 totalCap,bool paused)',
]);
const hash = value => toHex(value, {size: 32});
const controller = toHex(100, {size: 20});
const wallets = [toHex(101, {size: 20}), toHex(102, {size: 20})];
const config = {expectedRevision: '1', walletAllowance: 2, totalCap: 10, paused: false, edits: [
  {tierId: 0, wallets, unitPriceWei: '5', cap: 4, enabled: true},
  {tierId: 7, wallets: [wallets[0]], unitPriceWei: '3', cap: 6, enabled: true},
]};
const release = {deploymentBlock: 90, artifact: {abi, deployedBytecode: {object: '0x6001'}},
  source: {address: controller, runtimeKeccak256: keccak256('0x6001')}};
const current = {chainId: 1, controller, block: 100, blockHash: hash(100), saleOpen: true, remaining: 32, revision: '1', unitPriceWei: '10', walletAllowance: 1,
  totalCap: 0, totalUsed: 0, paused: true, tiers: Array.from({length: 8}, (_, tierId) =>
    ({tierId, root: zeroHash, unitPriceWei: '0', cap: 0, enabled: false, used: 0}))};

function memoryStore() {
  const records = new Map();
  return {records, has: key => records.has(key), record: key => structuredClone(records.get(key)), save: (key, value) => {
    assert.ok(!records.has(key));
    records.set(key, structuredClone(value));
  }};
}

function logs(changes) {
  const {proposed, expectedRevision} = changes;
  const tierEvents = changes.edits.map(({tierId, root, unitPriceWei, cap, enabled}) => ({
    address: controller, topics: encodeEventTopics({abi, eventName: 'TierUpdated', args: {tierId: BigInt(tierId)}}),
    data: encodeAbiParameters(parseAbiParameters('bytes32,uint256,uint256,bool'), [root, BigInt(unitPriceWei), BigInt(cap), enabled]),
  }));
  return [...tierEvents, {address: controller,
    topics: encodeEventTopics({abi, eventName: 'PricingUpdated', args: {revision: BigInt(expectedRevision) + 1n}}),
    data: encodeAbiParameters(parseAbiParameters('uint256,uint256,uint256,bool'), [BigInt(proposed.unitPriceWei),
      BigInt(proposed.walletAllowance), BigInt(proposed.totalCap), proposed.paused])}];
}

test('tier edit ABI, overlap preview and event checks bind revision, tier, list, cap, price and activation', () => {
  const changes = proposedTiers(controller, current, config);
  const audience = tierPreview(controller, current, changes, memoryStore());
  assert.equal(audience.overlappingWallets, 1);
  assert.deepEqual(audience.newlyEligible, wallets);
  const spent = tierPreview(controller, current, changes, memoryStore(), new Map([[wallets[0], 2]]));
  assert.deepEqual(spent.newlyEligible, [wallets[1]]);
  const {args} = decodeFunctionData({abi, data: configureData(abi, changes)});
  assert.deepEqual(args.slice(0, 5), [1n, 10n, 2n, 10n, false]);
  assert.equal(args[5][1].tierId, 7n);
  assert.equal(args[5][1].root, changes.proposed.tiers[7].root);
  const receipt = {logs: logs(changes)};
  verifyTierEvents(receipt, abi, controller, changes);
  receipt.logs[0].address = v2;
  assert.throws(() => verifyTierEvents(receipt, abi, controller, changes));
});

test('stale previews, unknown fields, conflicting terms and caps below usage are rejected', () => {
  const edit = config.edits[0];
  for (const patch of [{expectedRevision: '2'}, {totalCap: 500}, {walletAllowance: -1}, {enabled: true},
    {edits: [edit, edit]}, {edits: [{...edit, tierId: 8}]}, {edits: [{...edit, root: zeroHash}]},
    {edits: [{...edit, wallets: []}]}, {edits: [{...edit, wallets: [zeroAddress]}]},
    {edits: [{...edit, unitPriceWei: '10'}]}, {edits: [{...edit, unitPriceWei: '0'}]}]) {
    assert.throws(() => proposedTiers(controller, current, {...config, ...patch}));
  }
  const {proposed} = proposedTiers(controller, current, config);
  const active = {...proposed, revision: '2', totalUsed: 3, tiers: proposed.tiers.map(t => ({...t, used: t.tierId === 0 ? 3 : 0}))};
  const next = patch => proposedTiers(controller, active, {expectedRevision: '2', ...patch});
  assert.throws(() => next({unitPriceWei: '5'}));
  assert.throws(() => next({totalCap: 2}));
  assert.throws(() => next({edits: [{tierId: 0, enabled: false, cap: 0}]}));
  assert.equal(next({walletAllowance: 1}).proposed.walletAllowance, 1);
  assert.equal(next({edits: [{tierId: 0, unitPriceWei: '6'}]}).edits[0].root, active.tiers[0].root);
  const pause = next({paused: true});
  assert.deepEqual(tierPreview(controller, active, pause, memoryStore()).missingCurrentLists, [0, 7]);
});

test('operator reads require a matching runtime, V3 ownership, no pending owner and initialized inventory', async () => {
  const block = {number: 100n, hash: hash(100)};
  const state = [controller, zeroAddress, admin, zeroAddress, collection, v2, poolHash, 32n, true, 30n, 10n,
    [1n, 1n, 2n, 3n, 2n, false, current.tiers]];
  const client = {getBlock: async () => block, getChainId: async () => 1,
    getCode: async () => '0x6001', multicall: async () => state};
  const read = () => readTierState(client, release, block, wallets[0]);
  assert.equal((await read()).walletLeft, 0);
  for (const [index, value] of [[0, v2], [1, controller], [7, 0n]]) {
    const saved = state[index];
    state[index] = value;
    await assert.rejects(read());
    state[index] = saved;
  }
  client.getCode = async () => '0x6002';
  await assert.rejects(read(), /runtime/);
});

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../cloud/workers/api/ops-migrations/0038_dmx_discount_proofs.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const database = {query: sql => db.prepare(sql).all()};
  const journal = memoryStore();
  const archive = memoryStore();
  const changes = proposedTiers(controller, current, config);
  const state = {live: current, final: 99, signatures: 0, nonce: 11, reverts: new Set(),
    sent: new Set(), history: new Map(), changes};
  const client = {
    getBlock: async ({blockNumber, blockTag}) => {
      const number = blockNumber ?? BigInt(blockTag === 'finalized' ? state.final : 105);
      return {number, hash: hash(number === state.reorgAt ? number + 1000n : number), baseFeePerGas: 10n};
    },
    getChainId: async () => 1, estimateGas: async () => 100000n, estimateMaxPriorityFeePerGas: async () => 1n,
    getGasPrice: async () => 12n, getBalance: async () => 100000000n,
    getTransactionCount: async ({blockTag}) => state[blockTag + 'Nonce'] ?? state.nonce, call: async () => {},
    getTransactionReceipt: async ({hash: transactionHash}) => ({transactionHash, blockHash: hash(101), logs: logs(state.changes)}),
    request: async ({method, params}) => {
      if (!state.sent.has(params[0])) return state.visible === method ? {hash: params[0]} : null;
      const attempt = [...journal.records.values()].find(value => value.hash === params[0]);
      assert.ok(attempt);
      const base = {from: admin, to: controller, blockNumber: toHex(101), blockHash: hash(state.reorg ? 102 : 101)};
      if (method === 'eth_getTransactionReceipt') return {...base, transactionHash: attempt.hash,
        status: state.reverts.has(attempt.hash) ? '0x0' : '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x0f'};
      assert.equal(method, 'eth_getTransactionByHash');
      const tx = parseTransaction(attempt.raw);
      return {...base, hash: attempt.hash, chainId: '0x1', type: '0x2', nonce: toHex(tx.nonce), value: '0x0',
        input: tx.data, gas: toHex(tx.gas), maxFeePerGas: toHex(tx.maxFeePerGas),
        maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas)};
    },
  };
  const count = () => database.query('SELECT count(*) AS n FROM dmx_discount_proofs')[0].n;
  const read = async (_client, _release, block) => block.number === 101n
    ? {...state.live, ...state.changes.proposed, revision: String(BigInt(state.changes.expectedRevision) + 1n)}
    : state.history.get(block.number) ?? state.live;
  const sign = async (step, data) => {
    assert.equal(count(), 512);
    state.signatures++;
    return owner.signTransaction({chainId: 1, type: 'eip1559', nonce: step.nonce, to: step.to, data,
      gas: BigInt(step.gasLimit), maxFeePerGas: BigInt(step.maxFeePerGas), maxPriorityFeePerGas: BigInt(step.maxPriorityFeePerGas)});
  };
  const run = async ({journal, name, admin, sign, step, data, beforeSign, beforeBroadcast, supersedes}) => {
    if (!journal.has(name + '-signed')) {
      await beforeSign();
      const raw = await sign(step, data);
      journal.save(name + '-signed', {raw, hash: keccak256(raw), admin, step});
      state.afterSign?.();
    }
    const saved = journal.record(name + '-signed');
    assert.equal(saved.supersedes, supersedes);
    if (state.sent.has(saved.hash)) return;
    await beforeBroadcast();
    state.sent.add(saved.hash);
  };
  return {operation: new TierOperation({client, release, journal, archive, database, read, sign, run}), journal, database, count, state};
}

test('apply stages the complete proof sets before signing and resumes without signing again until finality', async t => {
  const {operation, journal, database, count, state} = fixture(t);
  const preview = await operation.preview(config, '3000000');
  const {planId} = preview;
  assert.ok(!JSON.stringify(preview).includes(wallets[0]));
  assert.equal(count(), 0);
  assert.equal((await operation.verify(planId)).signed, false);
  assert.equal((await operation.apply(planId)).complete, false);
  assert.ok(!journal.has('configure-complete'));
  state.final = 105;
  assert.equal((await operation.verify(planId)).complete, true);
  assert.ok(!journal.has('configure-complete'));
  assert.equal((await operation.apply(planId)).complete, true);
  assert.ok(journal.has('configure-complete'));
  assert.equal(state.signatures, 1);
  database.query('DELETE FROM dmx_discount_proofs WHERE tier_id=7');
  await assert.rejects(operation.verify(planId), /missing or changed/);
});

test('a stale revision or altered private plan stops before staging or signing', async t => {
  const {operation, journal, count, state} = fixture(t);
  const {planId} = await operation.preview(config, '3000000');
  state.live = {...current, revision: '2'};
  await assert.rejects(operation.apply(planId), /revision changed/);
  journal.records.get('plan-' + planId.split('-')[1]).step.nonce = 12;
  await assert.rejects(operation.apply(planId));
  assert.equal(count(), 0);
  assert.equal(state.signatures, 0);
});

test('an orphaned preview requires explicit revalidation of the original signed edit before broadcast', async t => {
  const {operation, journal, database, state} = fixture(t);
  const {planId} = await operation.preview(config, '3000000');
  const resume = () => operation.apply(planId, {revalidate: true});
  await assert.rejects(resume(), /existing signature/);
  state.afterSign = () => {state.reorgAt = 100n;};
  await assert.rejects(operation.apply(planId), /reorganized/);
  const signed = journal.record('configure-signed');
  assert.equal((await operation.verify(planId)).transactionHash, signed.hash);
  await assert.rejects(operation.apply(planId), /reorganized/);
  await assert.rejects(resume(), /replacement block to finalize/);
  state.final = 105;
  state.reorgAt = undefined;
  await assert.rejects(resume(), /must be orphaned/);
  state.reorgAt = 100n;
  state.history.set(100n, {...current, revision: '2'});
  await assert.rejects(resume(), /revision changed/);
  state.history.set(100n, current);
  state.live = {...current, unitPriceWei: '11'};
  await assert.rejects(resume(), /pricing differs/);
  state.live = current;
  for (const key of ['finalizedNonce', 'latestNonce', 'pendingNonce']) {
    state[key] = 12;
    await assert.rejects(resume(), /Administrator nonce/);
    delete state[key];
  }
  database.query('DELETE FROM dmx_discount_proofs WHERE tier_id=7');
  await assert.rejects(resume(), /missing or changed/);
  assert.equal(state.sent.size, 0);
  operation.proofs(state.changes, true);
  assert.equal((await resume()).complete, true);
  assert.equal(state.signatures, 1);
  assert.deepEqual([...state.sent], [signed.hash]);
  assert.deepEqual(journal.record('configure-signed'), signed);
});

test('retrying a reverted edit requires a canonical finalized revert with a consumed nonce', async t => {
  const {operation, journal, state} = fixture(t);
  const preview = () => operation.preview(config, '3000000');
  const {planId} = await preview();
  await operation.apply(planId);
  const signed = journal.record('configure-signed');
  state.reverts.add(signed.hash);
  await assert.rejects(preview(), /Resume the signed/);
  state.final = 105;
  state.reorg = true;
  await assert.rejects(preview(), /Resume the signed/);
  state.reorg = false;
  await assert.rejects(preview(), /nonce to finalize/);
  state.nonce = 12;
  state.pendingNonce = 13;
  await assert.rejects(preview(), /pending administrator/);
  state.pendingNonce = 12;
  const next = await preview();
  assert.notEqual(next.planId, planId);
  assert.equal(next.retry.planId, planId);
  assert.equal(next.retry.proof.hash, signed.hash);
  assert.equal(next.step.nonce, 12);
  state.reorg = true;
  await assert.rejects(operation.apply(next.planId), /Resume the signed/);
  assert.equal(state.signatures, 1);
  state.reorg = false;
  assert.equal((await operation.apply(next.planId)).complete, true);
  assert.equal(state.signatures, 2);
  assert.deepEqual(journal.record('configure-signed'), signed);
  assert.equal((await operation.verify(planId)).proof.reverted, true);
  assert.equal((await operation.verify(next.planId)).complete, true);
  await assert.rejects(preview(), /Resume the signed/);
});

async function staleCap(t, reduction) {
  const f = fixture(t);
  const {operation, state, journal} = f;
  const active = proposedTiers(controller, current, config);
  operation.proofs(active, true);
  const usage = (block, used) => {
    state.live = {...current, ...active.proposed, revision: '2', block, blockHash: hash(block), totalUsed: used,
      tiers: active.proposed.tiers.map(tier => ({...tier, used: tier.tierId === 0 ? used : 0}))};
    state.history.set(BigInt(block), state.live);
  };
  usage(97, 0);
  const {planId} = await operation.preview({expectedRevision: '2', ...reduction}, '3000000');
  state.afterSign = () => {usage(98, 1); usage(99, 2);};
  await assert.rejects(operation.apply(planId), /Invalid global|Invalid tier cap/);
  state.afterSign = undefined;
  const signed = journal.record('configure-signed');
  assert.equal(state.sent.size, 0);
  assert.equal((await operation.verify(planId)).transactionHash, signed.hash);
  const pause = {expectedRevision: '2', paused: true};
  const retry = (prior = planId, patch = {}) => operation.preview({...pause, ...patch}, '4000000', prior);
  return {...f, planId, signed, usage, pause, retry};
}

test('only an explicitly reviewed replacement can supersede an impossible cap before broadcast', async t => {
  const {operation, state, journal, planId, signed, pause, retry, usage} = await staleCap(t, {totalCap: 1});
  await assert.rejects(operation.preview(pause, '4000000'), /Resume the signed/);
  await assert.rejects(retry('2-' + '0'.repeat(64)), /latest signed plan/);
  state.final = 96;
  await assert.rejects(retry(), /usage evidence to finalize/);
  state.final = 98;
  await assert.rejects(retry(), /Finalized usage must exceed/);
  state.final = 99;
  for (const key of ['latestNonce', 'pendingNonce', 'finalizedNonce']) {
    state[key] = state.nonce + 1;
    await assert.rejects(retry(), /administrator nonce/);
    delete state[key];
  }
  for (const method of ['eth_getTransactionByHash', 'eth_getTransactionReceipt']) {
    state.visible = method;
    await assert.rejects(retry(), /transaction is visible/);
  }
  state.visible = undefined;
  journal.records.get('configure-signed').hash = hash(200);
  await assert.rejects(retry());
  journal.records.set('configure-signed', signed);
  usage(100, 3);
  const next = await retry();
  assert.deepEqual(next.retry, {round: 1, planId, supersession: {hash: signed.hash, nonce: 11,
    block: 99, blockHash: hash(99), tierId: null, cap: 1, used: 2}});
  assert.equal(next.maximumFeeWei, '4000000');
  assert.equal(next.step.nonce, signed.step.nonce);
  assert.equal(state.signatures, 1);
  state.final = 100;
  state.reorgAt = 99n;
  await assert.rejects(operation.apply(next.planId), /reorganized/);
  state.reorgAt = undefined;
  const anchor = state.history.get(99n);
  state.history.set(99n, {...anchor, revision: '3'});
  await assert.rejects(operation.apply(next.planId), /Pricing revision changed/);
  state.history.set(99n, {...anchor, totalUsed: 3});
  await assert.rejects(operation.apply(next.planId), /evidence for the superseded transaction changed/);
  state.history.set(99n, anchor);
  state.visible = 'eth_getTransactionByHash';
  await assert.rejects(operation.apply(next.planId), /transaction is visible/);
  assert.equal(state.signatures, 1);
  state.visible = undefined;
  state.afterSign = () => {state.pendingNonce = state.nonce + 1;};
  await assert.rejects(operation.apply(next.planId), /Administrator nonce/);
  assert.equal(state.sent.size, 0);
  const replacement = journal.record('configure-retry-1-signed');
  assert.equal(replacement.supersedes, signed.hash);
  assert.equal((await operation.verify(planId)).supersededBy, next.planId);
  await assert.rejects(operation.apply(planId), /later attempt/);
  state.pendingNonce = state.nonce;
  state.final = 105;
  journal.records.get('configure-retry-1-signed').supersedes = hash(999);
  await assert.rejects(operation.apply(next.planId), /signed replacement differs/);
  journal.records.set('configure-retry-1-signed', replacement);
  state.changes = operation.load(next.planId).changes;
  assert.equal((await operation.apply(next.planId)).complete, true);
  assert.deepEqual([...state.sent], [replacement.hash]);
  assert.equal(state.signatures, 2);
  assert.deepEqual(journal.record('configure-signed'), signed);
});

test('successive invalidated tier reductions require separate reviews at the same nonce', async t => {
  const {operation, state, journal, planId, signed, retry, usage} = await staleCap(t, {edits: [{tierId: 0, cap: 1}]});
  const second = await retry(planId, {edits: [{tierId: 0, cap: 2}]});
  assert.equal(second.retry.supersession.tierId, 0);
  state.afterSign = () => usage(100, 3);
  await assert.rejects(operation.apply(second.planId), /Invalid tier cap/);
  state.afterSign = undefined;
  await assert.rejects(retry(), /latest signed plan/);
  await assert.rejects(retry(second.planId), /Finalized usage must exceed/);
  state.final = 100;
  state.sent.add(signed.hash);
  await assert.rejects(retry(second.planId), /transaction is visible/);
  state.sent.delete(signed.hash);
  const third = await retry(second.planId);
  assert.equal(third.retry.round, 2);
  assert.equal(third.retry.supersession.cap, 2);
  assert.equal(third.retry.supersession.used, 3);
  assert.equal(third.step.nonce, signed.step.nonce);
  state.changes = operation.load(third.planId).changes;
  state.final = 105;
  assert.equal((await operation.apply(third.planId)).complete, true);
  const later = journal.record('configure-retry-2-signed');
  assert.equal(later.supersedes, journal.record('configure-retry-1-signed').hash);
  assert.deepEqual([...state.sent], [later.hash]);
  for (const old of [planId, second.planId]) await assert.rejects(operation.apply(old), /later attempt/);
});

test('a finalized revert of an earlier edit consumes the nonce of its signed replacement', async t => {
  const {operation, state, journal, planId, signed, retry, pause} = await staleCap(t, {totalCap: 1});
  const replacement = await retry();
  state.afterSign = () => {state.pendingNonce = 12;};
  await assert.rejects(operation.apply(replacement.planId), /Administrator nonce/);
  state.afterSign = undefined;
  const later = journal.record('configure-retry-1-signed');
  state.sent.add(signed.hash);
  state.reverts.add(signed.hash);
  const preview = () => operation.preview(pause, '4000000');
  await assert.rejects(preview(), /Resume the signed/);
  state.final = 105;
  await assert.rejects(preview(), /nonce to finalize/);
  state.nonce = 12;
  state.sent.add(later.hash);
  await assert.rejects(preview(), /Conflicting canonical receipts/);
  state.sent.delete(later.hash);
  state.reverts.clear();
  await assert.rejects(preview(), /earlier tier edit succeeded/);
  state.reverts.add(signed.hash);
  const result = await operation.verify(replacement.planId);
  assert.equal(result.consumedBy, planId);
  assert.equal(result.proof.hash, signed.hash);
  assert.equal(result.proof.reverted, true);
  const next = await preview();
  assert.equal(next.retry.consumedBy, planId);
  assert.equal(next.retry.planId, replacement.planId);
  assert.equal(next.step.nonce, 12);
  state.reorg = true;
  await assert.rejects(operation.apply(next.planId), /Resume the signed/);
  assert.equal(state.signatures, 2);
  state.reorg = false;
  state.changes = operation.load(next.planId).changes;
  assert.equal((await operation.apply(next.planId)).complete, true);
  assert.equal(state.signatures, 3);
  assert.deepEqual(journal.record('configure-signed'), signed);
  assert.deepEqual(journal.record('configure-retry-1-signed'), later);
});

test('private preview reconciles historical usage and excludes wallets with no lifetime allowance left', async t => {
  const {operation, state, journal} = fixture(t);
  state.live = {...current, totalUsed: 2, totalCap: 5, tiers: current.tiers.map(tier =>
    tier.tierId === 0 ? {...tier, cap: 3, used: 2} : tier)};
  operation.client.getLogs = async ({address, fromBlock, toBlock, event}) => {
    assert.equal(address, controller);
    assert.equal(fromBlock, 90n);
    assert.equal(toBlock, 100n);
    assert.equal(event.name, 'DiscountApplied');
    return [{args: {buyer: wallets[0], quantity: 2n}}];
  };
  const result = await operation.preview(config, '3000000');
  assert.equal(result.newlyEligibleCount, 1);
  assert.deepEqual(journal.record('plan-' + result.planId.split('-')[1]).newlyEligible, [wallets[1]]);
  operation.client.getLogs = async () => [];
  await assert.rejects(operation.preview(config, '3000000'), /usage disagree/);
});
