import assert from 'node:assert/strict';
import {keccak256} from 'viem';
import {withDmxMainnetMaintenance} from '../shared/dmxMainnetFeeCommitments.ts';
import {signV3AdministratorFunding} from './mainnet-allocator.mjs';
import {admin} from './mainnet-state.mjs';
import {signMainnetAdmin} from './signing.mjs';
import {checkMainnetOffer, mainnetCreationGasCap, mainnetFeeQuote, mainnetFeesWithinBudget,
  mainnetGasCap, readAttempts, runMainnetTransaction, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {allocator} from './v3-inventory.mjs';

export const budget = 15_000_000_000_000_000n;
export const fundingLimit = 100_000_000_000_000n;
const names = ['fund','deploy','nominate','switch'];
const limit = {fund:fundingLimit, deploy:7_500_000_000_000_000n, nominate:300_000_000_000_000n, switch:budget};

export async function availableBudget(client, journal, name) {
  assert.ok(names.includes(name));
  let left = budget;
  for (const prior of names.slice(0,names.indexOf(name))) {
    const attempts = readAttempts(prior,journal);
    if (!attempts.length && prior === 'fund' && journal.has('fund-unneeded')) continue;
    assert.equal(attempts.length,1,'Missing or ambiguous earlier transaction');
    const finalized = await verifyMainnetAttempt(client,attempts,true);
    if (finalized) left -= BigInt(finalized.feeWei);
    else left -= BigInt(attempts[0].step.maximumFeeWei);
  }
  assert.ok(left > 0n);
  return left < limit[name] ? left : limit[name];
}

export async function executeV3({client,journal,directory,name,to,data,value=0n,check}) {
  const funding = name === 'fund';
  const from = funding ? allocator : admin;
  const gasCap = funding ? 21000n : name === 'deploy' ? mainnetCreationGasCap : mainnetGasCap;
  const maximumFeeWei = await availableBudget(client,journal,name);
  const attempts = readAttempts(name,journal);
  assert.ok(attempts.length<=1);
  let step = attempts[0]?.step;
  if (!step) {
    const [nonce,balance,fees,estimate] = await Promise.all([client.getTransactionCount({address:from}),
      client.getBalance({address:from}),mainnetFeeQuote(client),
      client.estimateGas({account:from,...(to && {to}),data,value})]);
    step = {nonce,to,value:value.toString(),dataHash:keccak256(data),
      ...mainnetFeesWithinBudget(estimate,fees,maximumFeeWei,balance-value,gasCap)};
  }
  assert.equal(step.to,to);
  assert.equal(step.value,value.toString());
  assert.equal(step.dataHash,keccak256(data));
  assert.ok(BigInt(step.maximumFeeWei)<=maximumFeeWei);
  const preflight = async () => {
    await check(step);
    await checkMainnetOffer(client,from,step,data);
  };
  return runMainnetTransaction({client,journal,name,admin:from,step,data,maximumFeeWei,gasCap,
    sign:(plan,payload)=>funding?signV3AdministratorFunding(plan,allocator):signMainnetAdmin(plan,payload,{admin,directory}),
    beforeSign:preflight,beforeBroadcast:async()=>{
      await preflight();
      if (funding) {
        const signed = journal.record('fund-signed');
        const reservation = await withDmxMainnetMaintenance(binding=>binding.reserveV3Funding({rawTransaction:signed.raw}));
        assert.equal(reservation.hash,signed.hash);
        assert.equal(Number(reservation.nonce),step.nonce);
        journal.save('fund-reserved',{nonce:step.nonce,hash:signed.hash});
      }
    }});
}

export function fundingQuote(balance) {
  assert.ok(balance>=0n);
  return {adminBalanceWei:balance.toString(),topUpWei:(balance>=budget?0n:budget-balance).toString()};
}

export async function fundV3(client,journal,directory,source) {
  const {funding,nonce} = source;
  assert.ok(funding,'Missing approved funding amount');
  const value = BigInt(funding.topUpWei);
  if (journal.has('fund-unneeded')) {
    const saved = journal.record('fund-unneeded');
    assert.ok(value===0n && !journal.has('fund-signed'));
    assert.deepEqual(funding,fundingQuote(BigInt(saved.balance)));
    return saved;
  }
  const checkAdmin = async () => {
    const [balance,latest,pending] = await Promise.all([client.getBalance({address:admin}),
      client.getTransactionCount({address:admin,blockTag:'latest'}),client.getTransactionCount({address:admin,blockTag:'pending'})]);
    assert.deepEqual([latest,pending],[nonce,nonce],'Administrator nonce changed');
    assert.deepEqual(funding,fundingQuote(balance),'Administrator balance or approved top-up changed');
  };
  if (!journal.has('fund-signed')) await checkAdmin();
  if (value===0n) {
    assert.ok(!journal.has('fund-signed'));
    journal.save('fund-unneeded',{balance:funding.adminBalanceWei});
    return journal.record('fund-unneeded');
  }
  assert.ok(value>0n && value<=budget);
  return executeV3({client,journal,directory,name:'fund',to:admin,data:'0x',value,check:async step=>{
    const [account,code,commitments,finalNonce] = await Promise.all([
      client.getBalance({address:allocator}),client.getCode({address:admin}),
      withDmxMainnetMaintenance(binding=>binding.feeCommitments()),
      client.getTransactionCount({address:allocator,blockTag:'finalized'}),
    ]);
    assert.ok(!code || code==='0x');
    assert.equal(finalNonce,step.nonce);
    assert.equal(commitments.allocatorAddress,allocator);
    assert.equal(commitments.allocatorOutstandingFeeWei,'0');
    assert.ok(account>=value+fundingLimit+20_000_000_000_000_000n);
    await checkAdmin();
  }});
}
