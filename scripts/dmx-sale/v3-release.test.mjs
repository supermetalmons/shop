import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {parseAbi,zeroHash,keccak256} from 'viem';
import {admin,digest,reservedIds} from './mainnet-state.mjs';
import {deploymentData,idsHash,partitionInventory} from './v3-inventory.mjs';
import {admission,validateRehearsal} from './v3-release.mjs';
import {availableBudget,budget,fundingLimit,fundingQuote,fundV3} from './v3-transactions.mjs';

test('V2 inventory excludes paid cards before and after claims and keeps burned cards outside the import',()=>{
  const issued=reservedIds.map((_,i)=>i===0 || i===1);
  const orders=reservedIds.map((_,i)=>i===1 || i===2?keccak256('0x11'):zeroHash);
  const before=partitionInventory(issued,orders,496n,2n);
  assert.equal(before.freeHash,idsHash(reservedIds.slice(3)));
  assert.deepEqual(before.native,reservedIds.slice(0,1));
  assert.deepEqual(before.unclaimed,reservedIds.slice(2,3));
  issued[2]=true;
  const after=partitionInventory(issued,orders,496n,2n);
  assert.equal(before.freeHash,after.freeHash);
  assert.equal(before.allocatedIdsHash,after.allocatedIdsHash);
  assert.equal(after.unclaimed.length,0);
  assert.throws(()=>partitionInventory(issued,orders,497n,2n));
  assert.throws(()=>partitionInventory(issued,orders,496n,1n));
});

test('the Stripe switch preserves its revision on retry and rejects a concurrent update',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync(new URL('../../cloud/workers/api/ops-migrations/0039_dmx_checkout_admission.sql',import.meta.url),'utf8'));
  const store={query:sql=>db.prepare(sql).all()};
  assert.equal(admission(store).paused,0);
  assert.equal(admission(store,1).revision,2);
  assert.equal(admission(store,1).revision,2);
  assert.equal(admission(store,0).revision,3);
  assert.throws(()=>admission({query:sql=>{
    if(sql.startsWith('UPDATE')) db.exec('UPDATE dmx_mainnet_checkout_admission SET revision=revision+1');
    return store.query(sql);
  }},1),/concurrently/);
  assert.equal(admission(store).paused,0);
});

test('V3 deployment is tied to fresh, read-only rehearsal with all migration branches',()=>{
  const artifact={bytecode:{object:'0x00'},abi:parseAbi(['constructor(address,address,bytes32,uint256,address)'])};
  const fork={mode:'local-anvil-dmx-v3',publicWrites:0,realSigningKeysUsed:false,creationHash:keccak256(deploymentData(artifact)),
    original:{unclaimed:2},legacyClaim:true,checkedAt:new Date().toISOString(),
    gas:Object.fromEntries(['deploy','nominate','switch','cancel','resumeV2','configure','discount','regular','allocate','v3Claim','redeem'].map(name=>[name,{estimate:1}]))};
  validateRehearsal(fork,artifact);
  assert.throws(()=>validateRehearsal({...fork,creationHash:zeroHash},artifact));
  assert.throws(()=>validateRehearsal({...fork,legacyClaim:false},artifact));
  assert.throws(()=>validateRehearsal({...fork,publicWrites:1},artifact));
  assert.throws(()=>validateRehearsal(fork,artifact,Date.now()+86400000));
});

test('gas accounting includes the allocator transfer and rejects a missing prior transaction',async()=>{
  assert.equal(budget,15000000000000000n);
  const journal={has:()=>false};
  assert.equal(await availableBudget(null,journal,'fund'),fundingLimit);
  await assert.rejects(availableBudget(null,journal,'deploy'),/Missing/);
  await assert.rejects(availableBudget(null,journal,'switch'),/Missing/);
});

test('V3 funding binds the balance and exact shortfall to the plan and rejects administrator drift',async()=>{
  const source={nonce:4,funding:fundingQuote(budget-100n)};
  assert.equal(source.funding.topUpWei,'100');
  assert.notEqual(digest(source),digest({...source,funding:fundingQuote(budget-101n)}));
  const records={};
  const journal={has:key=>Object.hasOwn(records,key),save:(key,value)=>records[key]=value,record:key=>records[key]};
  const run=(balance,latest=4,pending=4,plan=source)=>fundV3({
    getBalance:async({address})=>{assert.equal(address,admin);return balance;},
    getTransactionCount:async({address,blockTag})=>{assert.equal(address,admin);return {latest,pending}[blockTag];},
  },journal,null,plan);
  await assert.rejects(run(budget-101n),/balance/);
  await assert.rejects(run(budget),/balance/);
  await assert.rejects(run(budget-100n,5),/nonce/);
  await assert.rejects(run(budget-100n,4,5),/nonce/);
  await assert.rejects(run(budget-100n,4,4,{nonce:4}),/approved funding/);
  await assert.rejects(run(budget-100n,4,4,{...source,funding:{...source.funding,topUpWei:'101'}}),/approved top-up/);
  assert.deepEqual(records,{});
  const funded={...source,funding:fundingQuote(budget)};
  assert.deepEqual(await run(budget,4,4,funded),{balance:budget.toString()});
  assert.ok(journal.has('fund-unneeded'));
  assert.deepEqual(await fundV3(null,journal,null,funded),{balance:budget.toString()});
});
