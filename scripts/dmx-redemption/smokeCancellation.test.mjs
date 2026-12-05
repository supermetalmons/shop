import assert from 'node:assert/strict';
import test from 'node:test';
import {keccak256, toHex} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {cancelSmokeNonce} from './smokeCancellation.mjs';

async function fixture() {
  const signer = privateKeyToAccount('0x' + '11'.repeat(32));
  const input = {chainId:11155111, holder:signer.address.toLowerCase(), maximumFeeWei:'900000'};
  const prepared = {quote:{deadline:1000}};
  const step = {nonce:4, to:'0x'+'22'.repeat(20), gasLimit:'80000', gasPrice:'10'};
  const sign = offer => signer.signTransaction({chainId:11155111, type:'legacy', nonce:offer.nonce,
    to:offer.to, gas:BigInt(offer.gasLimit), gasPrice:BigInt(offer.gasPrice), value:0n});
  const raw = await sign(step);
  const original = {raw, hash:keccak256(raw), step};
  const entries = new Map();
  const journal = {has:name => entries.has(name), record:name => entries.get(name), save(name, value) {
    if (entries.has(name)) assert.deepEqual(entries.get(name), value);
    entries.set(name, structuredClone(value));
  }};
  let receipt;
  const state = {finalized:99n, timestamp:1001n, pending:4, next:4, winner:null, interrupted:false, signed:0};
  const blockHash = toHex(100n,{size:32});
  const client = {
    getChainId:async () => 11155111, getBlockNumber:async () => 104n, getCode:async () => '0x',
    getGasPrice:async () => 10n, getBalance:async () => 1000000n,
    getBlock:async ({blockNumber, blockTag}) => {
      const number = blockTag === 'finalized' ? state.finalized : blockNumber;
      return {number, hash:toHex(number,{size:32}), timestamp:state.timestamp};
    },
    getTransactionCount:async ({blockTag}) => blockTag === 'pending' ? state.pending : state.next,
    request:async ({method, params:[hash]}) => method === 'eth_getTransactionReceipt' && receipt?.transactionHash === hash ? receipt : null,
  };
  const run = offer => cancelSmokeNonce({client, input, prepared, original, journal, offer,
    sign:async candidate => { state.signed++; return sign(candidate); },
    wait:async (_client, attempts, options) => {
      if (state.interrupted) throw new Error('Interrupted');
      const attempt = state.winner === 'cancel' ? attempts.at(-1) : original;
      if (!receipt) {
        assert.equal(options.allowReverted,true);
        if (attempt !== original) {
          assert.deepEqual(entries.get(attempts.length === 2 ? 'cancel-signed' : 'cancel-signed-1'), attempt);
          await options.beforeBroadcast();
        }
        receipt = {transactionHash:attempt.hash, from:input.holder, to:attempt.step.to, blockNumber:'0x64', blockHash,
          status:state.winner === 'reverted' ? '0x0' : '0x1', gasUsed:'0x5208', effectiveGasPrice:toHex(BigInt(attempt.step.gasPrice))};
      }
    }});
  return {run, state, original, entries, offer:{hash:original.hash, price:11n}};
}

test('cancellation requires expiry, an explicit linked offer and sufficient remaining budget before signing', async () => {
  const {run,state,entries,offer} = await fixture();
  await assert.rejects(run(), /authorize cancellation/);
  state.timestamp = 1000n;
  await assert.rejects(run(offer), /expired at finality/);
  state.timestamp++;
  await assert.rejects(run({...offer, hash:toHex(3n,{size:32})}), /most recent signed/);
  await assert.rejects(run({...offer, price:10n}), /at least 10%/);
  await assert.rejects(run({...offer, price:50n}), /remaining smoke gas budget/);
  state.pending++;
  await assert.rejects(run(offer), /unknown transaction/);
  assert.equal(entries.size,0);
  assert.equal(state.signed,0);
});

for (const winner of ['reverted','redeemed','cancel']) test(`a saved cancellation resumes and proves the ${winner} outcome at finality`, async () => {
  const {run,state,original,entries,offer} = await fixture();
  state.interrupted = true;
  await assert.rejects(run(offer), /Interrupted/);
  const first = entries.get('cancel-signed');
  assert.equal(first.step.nonce,original.step.nonce);
  await assert.rejects(run(offer), /Interrupted/);
  assert.equal(state.signed,1);
  await assert.rejects(run({hash:first.hash, price:13n}), /Interrupted/);
  const last = entries.get('cancel-signed-1');
  assert.equal(last.replaces,first.hash);
  state.interrupted = false;
  state.winner = winner;
  assert.equal((await run()).finalized,false);
  state.finalized = 104n;
  const proof = await run();
  assert.equal(proof.transactionHash,winner === 'cancel' ? last.hash : original.hash);
  assert.equal(proof.outcome,winner === 'cancel' ? 'cancelled' : winner);
  assert.equal(proof.gasFeeWei,winner === 'cancel' ? '273000' : '210000');
  assert.deepEqual(proof,entries.get('cancel-complete'));
  assert.deepEqual(await run(),proof);
  assert.equal(state.signed,2);
});
