import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {encodeFunctionData, formatEther, getAddress, keccak256, parseAbi, parseEventLogs} from 'viem';
import deployment from '../../releases/dmx-sale-mainnet-v3/deployment.json' with {type: 'json'};
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {replacementJournal} from './adminNonce.mjs';
import {admin, collection, digest, mainnetProvider, root, safeMainnetFailure, sameBlock} from './mainnet-state.mjs';
import {checkMainnetOffer, mainnetFeeQuote, mainnetTransactionFees, readAttempts, runMainnetTransaction,
  validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {signMainnetAdmin} from './signing.mjs';

const recipient = getAddress('0x669941c26F055B3ee2cfC690f6FFBe50c6952F21');
const {controller} = deployment;
const maximumFeeWei = '200000000000000';
const abi = parseAbi(['function owner() view returns (address)', 'function collection() view returns (address)',
  'function saleOpen() view returns (bool)', 'function withdrawProceeds(address recipient)',
  'event ProceedsWithdrawn(address indexed recipient, uint256 amount)']);
const data = encodeFunctionData({abi, functionName: 'withdrawProceeds', args: [recipient]});
const target = {chainId: 1, controller, admin, recipient, data, maximumFeeWei};
const call = {to: controller, value: '0', dataHash: keccak256(data)};

async function snapshot(client) {
  assert.equal(await client.getChainId(), 1);
  const block = await client.getBlock();
  const blockNumber = block.number;
  const read = (address, functionName) => client.readContract({address, abi, functionName, blockNumber});
  const [code, owner, cards, active, destinationCode, balance, saleOpen] = await Promise.all([
    client.getCode({address: controller, blockNumber}), read(controller, 'owner'), read(controller, 'collection'),
    read(collection, 'owner'), client.getCode({address: recipient, blockNumber}),
    client.getBalance({address: controller, blockNumber}), read(controller, 'saleOpen'),
  ]);
  assert.equal(keccak256(code), deployment.runtimeKeccak256, 'Unexpected V3 controller runtime');
  assert.equal(owner.toLowerCase(), admin);
  assert.equal(cards.toLowerCase(), collection);
  assert.equal(active.toLowerCase(), controller, 'V3 is no longer the active controller');
  assert.ok(!destinationCode || destinationCode === '0x', 'Withdrawal recipient has code');
  assert.ok(balance > 0n, 'No mint proceeds available');
  await sameBlock(client, block);
  return {block: Number(blockNumber), blockHash: block.hash, observedBalanceWei: balance.toString(), saleOpen};
}

export async function prepareWithdrawal(client) {
  const state = await snapshot(client);
  const [nonce, pending, estimate, quote] = await Promise.all([
    ...['latest', 'pending'].map(blockTag => client.getTransactionCount({address: admin, blockTag})),
    client.estimateGas({account: admin, to: controller, data, value: 0n}), mainnetFeeQuote(client),
  ]);
  assert.equal(nonce, pending, 'Resolve pending administrator transactions first');
  const tip = BigInt(quote.maxPriorityFeePerGas);
  const priority = tip < 1_000_000n ? 1_000_000n : tip;
  const fees = mainnetTransactionFees(estimate, {...quote, maxPriorityFeePerGas: priority.toString(),
    maxFeePerGas: (BigInt(quote.maxFeePerGas) - tip + priority).toString()}, maximumFeeWei);
  const step = {...call, nonce, ...fees};
  await checkMainnetOffer(client, admin, step, data);
  return {...target, ...state, step};
}

export function checkWithdrawalPlan(plan, planId) {
  assert.equal(digest(plan), planId, 'Withdrawal plan changed');
  for (const [key, value] of Object.entries(target)) assert.equal(plan[key], value);
  for (const [key, value] of Object.entries(call)) assert.equal(plan.step[key], value);
  assert.ok(BigInt(plan.observedBalanceWei) > 0n);
  const cost = BigInt(plan.step.gasLimit) * BigInt(plan.step.maxFeePerGas);
  assert.equal(cost.toString(), plan.step.maximumFeeWei);
  assert.ok(cost > 0n && cost <= BigInt(maximumFeeWei));
}

export function withdrawalAmount(logs, minimumWei) {
  const events = parseEventLogs({abi, eventName: 'ProceedsWithdrawn', strict: true,
    logs: logs.filter(log => log.address.toLowerCase() === controller)});
  assert.equal(events.length, 1, 'Expected one V3 withdrawal');
  const {args} = events[0];
  assert.equal(args.recipient, recipient);
  assert.ok(args.amount >= BigInt(minimumWei), 'Withdrawal was below the prepared balance');
  return args.amount;
}

async function verify(client, journal, plan) {
  const attempts = readAttempts('withdrawal', journal);
  assert.equal(attempts.length, 1, 'Expected one signed withdrawal');
  assert.equal(attempts[0].admin, admin);
  assert.deepEqual(attempts[0].step, plan.step);
  await validateMainnetRaw(attempts[0].raw, admin, plan.step, data, maximumFeeWei);
  const proof = await verifyMainnetAttempt(client, attempts);
  assert.ok(proof, 'Waiting for four canonical confirmations');
  const blockNumber = BigInt(proof.block);
  const [receipt, balance, saleOpen, head, finalized] = await Promise.all([
    client.getTransactionReceipt({hash: proof.hash}), client.getBalance({address: controller, blockNumber}),
    client.readContract({address: controller, abi, functionName: 'saleOpen', blockNumber}), client.getBlockNumber(),
    client.getBlock({blockTag: 'finalized'}),
  ]);
  assert.equal(receipt.blockHash, proof.blockHash);
  assert.equal(receipt.transactionHash, proof.hash);
  const amount = withdrawalAmount(receipt.logs, plan.observedBalanceWei);
  assert.equal(saleOpen, plan.saleOpen, 'Sale state changed during withdrawal');
  await sameBlock(client, {number: blockNumber, hash: proof.blockHash});
  const result = {...proof, finalized: finalized.number >= blockNumber, chainId: 1, controller, recipient,
    amountWei: amount.toString(), amountEth: formatEther(amount),
    remainingProceedsWei: balance.toString(), saleOpen, confirmations: Number(head - blockNumber + 1n)};
  if (!journal.has('complete')) journal.save('complete', result);
  return result;
}

async function command(args) {
  const {values, positionals} = parseArgs({args, allowPositionals: true, options: {'plan-id': {type: 'string'}}});
  const [action] = positionals;
  assert.ok(positionals.length === 1 && ['prepare', 'apply', 'verify'].includes(action));
  const preparing = action === 'prepare';
  if (preparing) assert.equal(values['plan-id'], undefined);
  else assert.match(values['plan-id'] ?? '', /^[a-f0-9]{64}$/, 'Supply the prepared --plan-id');
  const client = mainnetProvider();
  const prepared = preparing ? await prepareWithdrawal(client) : null;
  const planId = preparing ? digest(prepared) : values['plan-id'];
  const directory = resolve(root, '.operations/dmx-proceeds-v3', planId);
  privateDirectory(directory, root, preparing ? 'create' : 'existing');
  const journal = replacementJournal(directory);
  return withMetadataLock(resolve(directory, '.lock'), async () => {
    const plan = prepared ?? journal.record('plan');
    checkWithdrawalPlan(plan, planId);
    if (preparing) {
      journal.save('plan', plan);
      return {planId, ...plan, amountEth: formatEther(BigInt(plan.observedBalanceWei))};
    }
    if (action === 'apply' && !journal.has('complete')) {
      const check = async () => {
        await sameBlock(client, {number: BigInt(plan.block), hash: plan.blockHash});
        const state = await snapshot(client);
        assert.equal(state.saleOpen, plan.saleOpen);
        assert.ok(BigInt(state.observedBalanceWei) >= BigInt(plan.observedBalanceWei), 'Proceeds decreased before submission');
        await checkMainnetOffer(client, admin, plan.step, data);
      };
      await runMainnetTransaction({client, journal, name: 'withdrawal', admin, step: plan.step, data, maximumFeeWei,
        sign: (step, payload) => signMainnetAdmin(step, payload, {directory, admin}),
        beforeSign: check, beforeBroadcast: check});
    }
    return verify(client, journal, plan);
  });
}

if (import.meta.main) command(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => {console.error(safeMainnetFailure(error).replace(/0x[0-9a-f]{80,}/ig, '[redacted]')); process.exitCode = 1;});
