import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { p256 } from '@noble/curves/p256';
import { getAddress, keccak256, padHex, parseTransaction, toHex, TransactionReceiptNotFoundError, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { passkeyApprovalDigest, passkeyContracts, passkeyProfile, passkeySafeDeployment, passkeySafeTransfer, passkeySequenceReviewDigest,
  type PasskeyChainId, type PasskeySafeClaim } from '../../../../shared/passkeySafe.js';
import { createPasskeySafeChain, encodePasskeySafeSignature, passkeySponsorFees, passkeySponsorPolicy, SAFE_DAY_BUDGET, SAFE_MAXIMUM_FEE } from '../src/passkeySafeChain.js';
import { PasskeySafeJournal, transferOp } from '../src/passkeySafeJournal.js';
import { EthereumApiError } from '../src/ethereumError.js';
import { finishTransfer, retryPasskeyApproval } from '../src/passkeyWallet.js';
import { tarotConfig } from '../src/tarotClaimSupport.js';
import type { PasskeySponsorTransaction, PasskeySponsorTransactionInput } from '../src/tarotPasskeySponsor.js';
import { d1Database } from './commerceD1Harness.js';
import { loadCloudflareWorkersModule } from './cloudflareWorkersTestLoader.js';

const point = p256.ProjectivePoint.BASE.toAffine();
const key = {x:padHex(toHex(point.x)),y:padHex(toHex(point.y))};
const signer = getAddress('0x8d36e6ff7e49e1b665c0b83b5394606beed804a9');
const plan = passkeySafeDeployment(key,signer,1);
const recipient = getAddress('0x5555555555555555555555555555555555555555');
const collection = getAddress('0xcccccccccccccccccccccccccccccccccccccccc');

function assertionFor(hash: Hex) {
  const auth = Buffer.alloc(37);
  auth.set(createHash('sha256').update('mons.shop').digest());
  auth[32] = 5;
  const client = Buffer.from(JSON.stringify({type:'webauthn.get',challenge:Buffer.from(hash.slice(2),'hex').toString('base64url'),origin:'https://mons.shop',crossOrigin:false}));
  const digest = createHash('sha256').update(auth).update(createHash('sha256').update(client).digest()).digest();
  return {response:{authenticatorData:auth.toString('base64url'),clientDataJSON:client.toString('base64url'),signature:Buffer.from(p256.sign(digest,1n).toDERRawBytes()).toString('base64url')}};
}

function database(chainId:PasskeyChainId, budget = SAFE_DAY_BUDGET) {
  const db = new DatabaseSync(':memory:');
  const storage = {exec(query:string,...args:SQLInputValue[]) {
    const rows = db.prepare(query).all(...args);
    return {one:()=>{assert.equal(rows.length,1);return rows[0];},toArray:()=>rows};
  }} as unknown as SqlStorage;
  return {db,storage,journal:new PasskeySafeJournal(storage,chainId,()=>budget)};
}

test('mainnet Safe approvals are domain separated without changing existing Sepolia addresses or journals', () => {
  const id = crypto.randomUUID();
  const sepolia = passkeySafeTransfer(plan.address,collection,6,recipient,'0',id);
  const mainnet = passkeySafeTransfer(plan.address,collection,6,recipient,'0',id,1);
  assert.equal(passkeySafeDeployment(key,signer).address,plan.address);
  assert.notEqual(mainnet.transfer.hash,sepolia.transfer.hash);
  assert.notEqual(passkeyApprovalDigest(plan.address,'0',[mainnet.transfer.hash],1),passkeyApprovalDigest(plan.address,'0',[mainnet.transfer.hash]));
  assert.notEqual(passkeySequenceReviewDigest(plan.address,'0',[mainnet.transfer],1),passkeySequenceReviewDigest(plan.address,'0',[mainnet.transfer]));
  assert.throws(()=>encodePasskeySafeSignature(signer,key,mainnet.transfer.hash,assertionFor(sepolia.transfer.hash)),/Invalid passkey approval/);
  for (const chainId of [1,11155111] as const) {
    const {db,storage} = database(chainId);
    try {
      assert.doesNotThrow(()=>new PasskeySafeJournal(storage,chainId));
      assert.throws(()=>new PasskeySafeJournal(storage,chainId === 1 ? 11155111 : 1),/another chain profile/);
      assert.equal(db.prepare('SELECT profile FROM safe_chain_profile').get()?.profile,passkeyProfile(chainId));
    } finally {db.close();}
  }
});

test('mainnet sponsorship uses explicit fee budgets and disabling it prevents quoting or broadcasting', async () => {
  const env = {ETHEREUM_MAINNET_PASSKEY_MAX_FEE_WEI:'4000000000000000',ETHEREUM_MAINNET_PASSKEY_DAILY_BUDGET_WEI:'8000000000000000'} as Env;
  assert.deepEqual(passkeySponsorPolicy(env,1),{maximumFee:4_000_000_000_000_000n,dayBudget:8_000_000_000_000_000n});
  assert.deepEqual(passkeySponsorPolicy(env,11155111),{maximumFee:SAFE_MAXIMUM_FEE,dayBudget:SAFE_DAY_BUDGET});
  assert.throws(()=>passkeySponsorPolicy({...env,ETHEREUM_MAINNET_PASSKEY_MAX_FEE_WEI:'9007199254740992'},1),/unavailable/);
  assert.throws(()=>passkeySponsorFees('transfer',600_000n,1_000_000_000n,1n),/unavailable/);
  assert.ok(passkeySponsorFees('transfer',600_000n,1_000_000_000n,1n,passkeySponsorPolicy(env,1).maximumFee).fee <= 4_000_000_000_000_000n);
  const chain = createPasskeySafeChain({...env,ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS:collection,ETHEREUM_MAINNET_PASSKEYS_ENABLED:'false'},undefined,1);
  await assert.rejects(chain.quote({kind:'deploy',call:{to:recipient,data:'0x'}}),/unavailable/);
  await chain.broadcast('0x02');
  assert.equal(chain.collection(),collection);
  const {db,journal} = database(1,2n);
  try {
    const {transfer} = passkeySafeTransfer(plan.address,collection,6,recipient,'0',crypto.randomUUID(),1);
    const row = journal.add({op:'mainnet-test',wallet:plan.address,signer,key,intent:{kind:'transfer',transfer},sender:recipient,nonce:7,fee:2n,raw:'0x01',hash:padHex('0x01'),now:Date.now()});
    journal.setState(row.id,'confirmed');
    assert.throws(()=>journal.requireBudget('next',plan.address,Date.now()),/budget/);
  } finally {db.close();}
});

async function fixture({loseResponse = false, refuseBeforeSigning = false} = {}) {
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(()=>import('../src/passkeySafeSponsorObject.js'));
  const {db,storage,journal} = database(1);
  const payer = privateKeyToAccount(padHex('0x12'));
  const records = new Map<string,PasskeySponsorTransaction>();
  let prepares=0, broadcasts=0, settlements=0, loseSettlement=true;
  let alarm:number|null=null;
  const state={nonce:'0',owns:true,recordedClaim:true,deployed:false,eligibleClaim:true,reservedClaim:true,
    gas:900_000n,maxFeePerGas:20n,maxPriorityFeePerGas:3n};
  const checks={claim:0,transfer:0,quote:0,eligibility:0,reservation:0};
  const coordinator = {
    async getPasskeySponsorTransaction({operationId}:{operationId:string}) {return records.get(operationId) ?? null;},
    async preparePasskeySponsorTransaction(input:PasskeySponsorTransactionInput) {
      prepares++;
      assert.ok(journal.pendingSubmissions().some(pending=>pending.operation_id===input.operationId));
      if (refuseBeforeSigning) throw new Error('Coordinator unavailable before signing');
      if (!records.has(input.operationId)) {
        assert.equal(env.ETHEREUM_MAINNET_PASSKEYS_ENABLED,'true');
        const raw = await payer.signTransaction({...input.call,chainId:1,type:'eip1559',gas:BigInt(input.gas),
          maxFeePerGas:BigInt(input.maxFeePerGas),maxPriorityFeePerGas:BigInt(input.maxPriorityFeePerGas),nonce:7,value:0n});
        records.set(input.operationId,{operationId:input.operationId,rawTransaction:raw,transactionHash:keccak256(raw),nonce:7,sender:payer.address,
          maximumFeeWei:String(BigInt(input.gas)*BigInt(input.maxFeePerGas)),searchFrom:42,finalized:false,winningHash:null});
      }
      if (loseResponse) {loseResponse=false;throw new Error('Coordinator response lost after signing');}
      return records.get(input.operationId)!;
    },
    async settlePasskeySponsorTransaction({operationId,transactionHash}:{operationId:string;transactionHash:Hex}) {
      settlements++;
      if (loseSettlement) {loseSettlement=false;throw new Error('Settlement response lost');}
      const record=records.get(operationId)!;
      assert.equal(record.transactionHash,transactionHash);
      record.finalized=true; record.winningHash=transactionHash;
      return record;
    },
  };
  const env = {ETHEREUM_MAINNET_PASSKEYS_ENABLED:'true',ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS:collection,
    PASSKEY_SAFE_SPONSOR:{idFromName:(name:string)=>name},
    TAROT_CLAIM_RELAYER:{getByName:(name:string)=>{assert.equal(name,'tarot-claims:1');return coordinator;}},
    OPS_DB:{prepare:()=>({bind:(network:string)=>{assert.equal(network,'eip155:1');return {all:async()=>({results:[]})};}})},
  } as unknown as Env;
  const ctx = {id:{equals:(name:unknown)=>name==='mainnet'},storage:{sql:storage,getAlarm:async()=>alarm,setAlarm:async(at:number)=>{alarm=at;}},
    blockConcurrencyWhile:(work:()=>Promise<void>)=>work()} as unknown as DurableObjectState;
  const chain = {deployment:async()=>plan,collection:()=>collection,currentNonce:async()=>BigInt(state.nonce),
    deployed:async()=>state.deployed,client:{getCode:async()=>state.deployed ? '0x01' as const : '0x' as const},
    eligibility:async()=>{
      checks.eligibility++;
      if (!state.eligibleClaim) throw new EthereumApiError('failed-precondition','This NFC claim is unavailable.');
    },
    requireReservation:async()=>{
      checks.reservation++;
      if (!state.reservedClaim) throw new EthereumApiError('failed-precondition','This NFC claim reservation has changed.');
    },
    requireClaim:async()=>{
      checks.claim++;
      if (!state.recordedClaim) throw new EthereumApiError('failed-precondition','This NFT is not a recorded NFC claim for this wallet.');
    },
    prepareTransfer:async(_:unknown,tokenId:number,to:string,nft:Address,intentId:string)=>{
      checks.transfer++;
      if (!state.owns) throw new EthereumApiError('failed-precondition','The passkey wallet does not own this NFT.');
      return passkeySafeTransfer(plan.address,nft,tokenId,to,state.nonce,intentId,1);
    },
    quote:async()=>{
      checks.quote++;
      return {sender:payer.address,latest:7,pending:7,fee:state.gas*state.maxFeePerGas,balance:10n**18n,searchFrom:42,
        gas:state.gas,maxFeePerGas:state.maxFeePerGas,maxPriorityFeePerGas:state.maxPriorityFeePerGas,
        sign:()=>{throw new Error('The sponsor must never sign mainnet bytes');}};
    },
    broadcast:async(raw:Hex)=>{
      assert.equal(db.prepare('SELECT raw FROM safe_attempts WHERE tx_hash=?').get(keccak256(raw))?.raw,raw);
      assert.equal([...records.values()][0].rawTransaction,raw); broadcasts++;
    },
  };
  const create = () => {const actor=new PasskeySafeSponsorObject(ctx,env);Object.assign(actor,{chain:()=>chain});return actor;};
  const intentId=crypto.randomUUID();
  const {transfer}=passkeySafeTransfer(plan.address,collection,6,recipient,'0',intentId,1);
  const input={wallet:key,tokenId:6,recipient,nonce:'0',assertion:assertionFor(transfer.hash),collection,intentId,deadlineMs:Date.now()+300_000};
  return {db,journal,env,records,transfer,input,create,chain,state,checks,coordinator,setCoordinatorAvailable:()=>{refuseBeforeSigning=false;},
    get prepares(){return prepares;},get broadcasts(){return broadcasts;},get settlements(){return settlements;},get alarm(){return alarm;}};
}

function queueDeployments(journal:PasskeySafeJournal, {count=5,includeTargetWallet=true}={}) {
  return Array.from({length:count},(_,index)=>{
    const tokenId=index+1;
    const point=p256.ProjectivePoint.BASE.multiply(BigInt(tokenId+1)).toAffine();
    const wallet=includeTargetWallet && tokenId===5 ? key : {x:padHex(toHex(point.x)),y:padHex(toHex(point.y))};
    const owner=includeTargetWallet && tokenId===5 ? signer : getAddress(padHex(toHex(tokenId),{size:20}));
    const deployment=passkeySafeDeployment(wallet,owner,1);
    const op=`deploy:${deployment.address.toLowerCase()}`;
    const input:PasskeySponsorTransactionInput={operationId:`passkey:${op}:0`,wallet,signer:owner,
      intent:{kind:'deploy',profile:passkeyProfile(1),contracts:passkeyContracts(1),initializer:deployment.initializer,
        saltNonce:deployment.saltNonce,claimScope:`${collection.toLowerCase()}:${tokenId}`,codeHash:'77'.repeat(32),requestId:crypto.randomUUID()},
      call:{to:deployment.to,data:deployment.data},gas:'900000',maxFeePerGas:'20',maxPriorityFeePerGas:'3',deadlineMs:Date.now()+300_000};
    return journal.putPendingSubmission(op,deployment.address,input,Date.now()-10+index);
  });
}

function approvalDatabase(f:Awaited<ReturnType<typeof fixture>>, actor:ReturnType<typeof f.create>) {
  const db=new DatabaseSync(':memory:');
  const migrations=new URL('../ops-migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(name=>/^00(2[4-9]|3[0-7])_.*\.sql$/.test(name)).sort()) {
    db.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const identity={credential_id:'credential',user_id:'holder',cose_public_key:'unused',...key,sign_count:0,
    address:plan.address.toLowerCase(),deployment_profile:passkeyProfile(1),network:'eip155:1'};
  db.prepare('INSERT INTO passkey_accounts VALUES(?,?)').run(identity.user_id,Date.now());
  db.prepare('INSERT INTO passkey_credentials VALUES(?,?,?,?,?,?,?)').run(identity.credential_id,identity.user_id,
    identity.cose_public_key,key.x,key.y,identity.sign_count,Date.now());
  db.prepare('INSERT INTO passkey_wallets VALUES(?,?,?,?,?)').run(identity.user_id,identity.network,identity.address,
    identity.deployment_profile,identity.credential_id);
  db.prepare(`INSERT INTO passkey_transfer_intents
    (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,authorization,deadline_ms,expires_at_ms,digest_version,reconcile_at_ms,approval_tracking)
    VALUES(?,?,?,?,?,?,?,?,?,?,NULL,2,?,2)`).run(f.input.intentId,identity.user_id,identity.network,collection.toLowerCase(),6,
      recipient.toLowerCase(),'0',f.transfer.hash,JSON.stringify({version:2,assertion:f.input.assertion}),f.input.deadlineMs,f.input.deadlineMs);
  f.env.OPS_DB=d1Database(db);
  Object.assign(f.env.PASSKEY_SAFE_SPONSOR,{getByName:(name:string)=>{assert.equal(name,'mainnet');return actor;}});
  return {db,
    saved:()=>db.prepare('SELECT terminal_result,authorization FROM passkey_transfer_intents WHERE intent_id=?').get(f.input.intentId)!,
    finish:()=>finishTransfer({env:f.env,config:tarotConfig(f.env,false),nowMs:Date.now(),signal:AbortSignal.timeout(1_000),fetch},identity,f.input.intentId),
    retry:()=>retryPasskeyApproval(f.env.OPS_DB,f.input.intentId,f.transfer.hash,f.input.deadlineMs,
      input=>actor.submitSequencedTransfer(input),1),
  };
}

function observeUnminedSponsor(f:Awaited<ReturnType<typeof fixture>>) {
  Object.assign(f.chain.client,{
    getBlock:async()=>({number:42n,hash:padHex('0x42'),transactions:[],baseFeePerGas:0n}),
    getTransactionCount:async()=>7,
    getTransactionReceipt:async({hash}:{hash:Hex})=>{throw new TransactionReceiptNotFoundError({hash});},
  });
}

test('an approval watcher crossing expiry recovers its signed outbox beyond both bounded alarm sweeps',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000_000_000});
  const f=await fixture({loseResponse:true}),actor=f.create(),approval=approvalDatabase(f,actor);
  try {
    queueDeployments(f.journal,{count:8,includeTargetWallet:false});
    await assert.rejects(actor.submitSequencedTransfer(f.input),/response lost/);
    const signed=[...f.records.values()][0];
    const pending=f.journal.pendingSubmission(transferOp(plan.address,f.transfer.hash))!;
    assert.equal(f.journal.pendingSubmissions().length,9);
    f.journal.watchApproval(f.input.intentId,f.transfer.hash,f.input.deadlineMs,Date.now());
    t.mock.timers.setTime(f.input.deadlineMs-1);
    const get=f.coordinator.getPasskeySponsorTransaction;
    let lookups=0;
    f.coordinator.getPasskeySponsorTransaction=async input=>{
      if(++lookups===1)t.mock.timers.setTime(f.input.deadlineMs+1);
      return get(input);
    };
    await actor.alarm();
    assert.equal(approval.saved().terminal_result,null);
    const row=f.journal.latest(pending.op);
    assert.ok(row,'The watcher must recover its own coordinator record before closing an expired approval.');
    assert.equal(row.raw,signed.rawTransaction);
    assert.equal(row.tx_hash,signed.transactionHash);
    assert.equal(row.coordinator_operation_id,pending.operation_id);
    assert.equal(row.intent_json,JSON.stringify((JSON.parse(pending.input_json) as PasskeySponsorTransactionInput).intent));
    assert.equal(f.prepares,1);
    assert.equal(f.broadcasts,0);
    observeUnminedSponsor(f);
    await actor.alarm();
    const status=await approval.finish();
    assert.equal(status.state,'pending');
    assert.equal(status.transactionHash,signed.transactionHash);
    assert.equal(approval.saved().terminal_result,null);
    assert.equal(f.broadcasts,1);
    assert.equal(f.prepares,1);
    assert.equal(f.journal.latest(pending.op)!.raw,signed.rawTransaction);
  } finally {approval.db.close();f.db.close();}
});

test('an expired unsigned outbox closes only after its own coordinator lookup returns no transaction',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000_000_000});
  const f=await fixture({refuseBeforeSigning:true}),actor=f.create(),approval=approvalDatabase(f,actor);
  try {
    queueDeployments(f.journal,{count:8,includeTargetWallet:false});
    await assert.rejects(actor.submitSequencedTransfer(f.input),/before signing/);
    const pending=f.journal.pendingSubmission(transferOp(plan.address,f.transfer.hash))!;
    f.journal.watchApproval(f.input.intentId,f.transfer.hash,f.input.deadlineMs,Date.now());
    t.mock.timers.setTime(f.input.deadlineMs-1);
    const get=f.coordinator.getPasskeySponsorTransaction,targetLookups:number[]=[];
    let lookups=0;
    f.coordinator.getPasskeySponsorTransaction=async input=>{
      if(input.operationId===pending.operation_id)targetLookups.push(Date.now());
      if(++lookups===1)t.mock.timers.setTime(f.input.deadlineMs+1);
      return get(input);
    };
    await actor.alarm();
    assert.ok(targetLookups.some(at=>at>=f.input.deadlineMs),'Closing requires a lookup for this operation after expiry.');
    assert.equal(f.journal.pendingSubmission(pending.op),undefined);
    const status=await approval.finish();
    assert.equal(status.state,'failed');
    assert.ok('privateApprovalClosed' in status && status.privateApprovalClosed);
    assert.equal(status.transactionHash,null);
    assert.equal(f.records.size,0);
    assert.equal(f.prepares,1);
    assert.equal(f.broadcasts,0);
  } finally {approval.db.close();f.db.close();}
});

test('an unavailable coordinator lookup cannot permanently close a signed outbox at expiry',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000_000_000});
  const f=await fixture({loseResponse:true}),actor=f.create(),approval=approvalDatabase(f,actor);
  try {
    queueDeployments(f.journal,{count:8,includeTargetWallet:false});
    await assert.rejects(actor.submitSequencedTransfer(f.input),/response lost/);
    const pending=f.journal.pendingSubmission(transferOp(plan.address,f.transfer.hash))!;
    const signed=f.records.get(pending.operation_id)!;
    f.journal.watchApproval(f.input.intentId,f.transfer.hash,f.input.deadlineMs,Date.now());
    t.mock.timers.setTime(f.input.deadlineMs-1);
    const get=f.coordinator.getPasskeySponsorTransaction;
    let lookups=0;
    f.coordinator.getPasskeySponsorTransaction=async input=>{
      if(++lookups===1)t.mock.timers.setTime(f.input.deadlineMs+1);
      if(input.operationId===pending.operation_id)throw new EthereumApiError('unavailable','Coordinator lookup is unavailable.');
      return get(input);
    };
    await actor.alarm();
    assert.equal(approval.saved().terminal_result,null);
    assert.equal(f.journal.pendingSubmission(pending.op)!.input_json,pending.input_json);
    const status=await approval.finish().catch(error=>{
      assert.ok(error instanceof EthereumApiError);
      assert.equal(error.code,'unavailable');
      return null;
    });
    if(status)assert.equal(status.state,'pending');
    assert.equal(approval.saved().terminal_result,null);
    assert.equal(f.broadcasts,0);
    f.coordinator.getPasskeySponsorTransaction=get;
    const recovered=await approval.finish();
    assert.equal(recovered.state,'pending');
    assert.equal(recovered.transactionHash,signed.transactionHash);
    assert.equal(approval.saved().terminal_result,null);
    assert.equal(f.prepares,1);
  } finally {approval.db.close();f.db.close();}
});

for(const changed of ['Safe nonce','rejection watch'] as const) {
  test(`a changed ${changed} cannot close a transfer already signed by the coordinator`,async t=>{
    t.mock.timers.enable({apis:['Date'],now:2_000_000_000_000});
    const f=await fixture({loseResponse:true}),actor=f.create(),approval=approvalDatabase(f,actor);
    try {
      queueDeployments(f.journal,{count:8,includeTargetWallet:false});
      await assert.rejects(actor.submitSequencedTransfer(f.input),/response lost/);
      const signed=[...f.records.values()][0];
      if(changed==='Safe nonce')f.state.nonce='1';
      else f.journal.rejectWatch(f.input.intentId,f.transfer.hash,f.input.deadlineMs,'This transfer approval expired.');
      await approval.retry();
      assert.equal(approval.saved().terminal_result,null);
      const status=await approval.finish();
      assert.equal(status.state,'pending');
      assert.equal(status.transactionHash,signed.transactionHash);
      assert.equal(f.journal.latest(transferOp(plan.address,f.transfer.hash))!.raw,signed.rawTransaction);
      assert.equal(f.prepares,1);
      assert.equal(f.broadcasts,0);
    } finally {approval.db.close();f.db.close();}
  });
}

test('a negative coordinator read spanning expiry cannot close an outbox without a fresh negative read',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000_000_000});
  const f=await fixture({refuseBeforeSigning:true}),actor=f.create(),approval=approvalDatabase(f,actor);
  try {
    await assert.rejects(actor.submitSequencedTransfer(f.input),/before signing/);
    const pending=f.journal.pendingSubmission(transferOp(plan.address,f.transfer.hash))!;
    t.mock.timers.setTime(f.input.deadlineMs-1);
    let lookups=0;
    f.coordinator.getPasskeySponsorTransaction=async()=>{
      if(++lookups===1){t.mock.timers.setTime(f.input.deadlineMs+1);return null;}
      throw new EthereumApiError('unavailable','A fresh coordinator lookup is unavailable.');
    };
    const status=await approval.finish().catch(error=>{
      assert.ok(error instanceof EthereumApiError);
      assert.equal(error.code,'unavailable');
      return null;
    });
    if(status)assert.equal(status.state,'pending');
    assert.equal(approval.saved().terminal_result,null);
    assert.equal(f.journal.pendingSubmission(pending.op)!.input_json,pending.input_json);
    f.coordinator.getPasskeySponsorTransaction=async()=>null;
    const closed=await approval.finish();
    assert.equal(closed.state,'failed');
    assert.ok('privateApprovalClosed' in closed && closed.privateApprovalClosed);
    assert.equal(f.journal.pendingSubmission(pending.op),undefined);
    assert.equal(f.prepares,1);
    assert.equal(f.broadcasts,0);
  } finally {approval.db.close();f.db.close();}
});

test('mainnet deployment recovery rotates blocked outboxes across restarts with a frozen clock', async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000_000_000});
  const f=await fixture();
  try {
    const pending=queueDeployments(f.journal),visited:number[]=[];
    Object.assign(f.chain,{eligibility:async(claim:PasskeySafeClaim)=>{
      visited.push(claim.tokenId);
      if(claim.tokenId<5) throw new EthereumApiError('unavailable','This NFC claim is temporarily unavailable.');
    }});
    await f.create().alarm();
    assert.deepEqual(visited,[1,2,3,4]);
    assert.equal(f.prepares,0);
    assert.equal(f.journal.pendingSubmissions().length,5);
    await f.create().alarm();
    assert.equal(visited[4],5);
    assert.equal(f.prepares,1);
    assert.equal(f.records.size,1);
    assert.equal(f.journal.pendingSubmissions().length,4);
    for(const original of pending.slice(0,4)) {
      const saved=f.journal.pendingSubmission(original.op)!;
      assert.equal(saved.operation_id,original.operation_id);
      assert.equal(saved.input_json,original.input_json);
      assert.equal(saved.created_ms,original.created_ms);
      assert.equal(saved.deadline_ms,original.deadline_ms);
    }
    const fifth=pending[4],input=JSON.parse(fifth.input_json) as PasskeySponsorTransactionInput;
    const row=f.journal.latest(fifth.op)!;
    assert.equal(row.raw,f.records.get(fifth.operation_id)!.rawTransaction);
    assert.equal(row.intent_json,JSON.stringify(input.intent));
    assert.equal(row.coordinator_operation_id,fifth.operation_id);
    assert.equal(parseTransaction(row.raw).data,input.call.data);
    assert.equal(f.db.prepare('SELECT count(*) AS count FROM safe_approval_watches').get()?.count,0);
    assert.equal(f.broadcasts,0);
  } finally {f.db.close();}
});

test('rotated deployment recovery retrieves a lost signature after expiry and disable without signing again', async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000_000_000});
  const f=await fixture({loseResponse:true});
  try {
    const pending=queueDeployments(f.journal),fifth=pending[4];
    const input=JSON.parse(fifth.input_json) as PasskeySponsorTransactionInput;
    const visited:number[]=[];
    Object.assign(f.chain,{eligibility:async(claim:PasskeySafeClaim)=>{
      visited.push(claim.tokenId);
      throw new EthereumApiError('unavailable','This NFC claim is temporarily unavailable.');
    }});
    await assert.rejects(f.coordinator.preparePasskeySponsorTransaction(input),/response lost/);
    const signed=f.records.get(fifth.operation_id)!;
    await f.create().alarm();
    assert.deepEqual(visited,[1,2,3,4]);
    assert.equal(f.journal.latest(fifth.op),undefined);
    f.env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='false';
    t.mock.timers.setTime(input.deadlineMs+1);
    const before={...f.checks};
    await f.create().alarm();
    const recovered=f.journal.latest(fifth.op);
    assert.ok(recovered,'The second alarm must recover the signed fifth deployment.');
    assert.equal(recovered.raw,signed.rawTransaction);
    assert.equal(recovered.tx_hash,signed.transactionHash);
    assert.equal(recovered.sender_nonce,signed.nonce);
    assert.equal(recovered.coordinator_operation_id,fifth.operation_id);
    assert.equal(recovered.intent_json,JSON.stringify(input.intent));
    assert.equal(f.journal.pendingSubmission(fifth.op),undefined);
    assert.deepEqual(visited,[1,2,3,4]);
    assert.deepEqual(f.checks,before);
    assert.equal(f.prepares,1);
    assert.equal(f.broadcasts,0);
  } finally {f.db.close();}
});

test('upgrading the pending submission journal preserves frozen deployment requests',()=>{
  const {db,storage}=database(1);
  try {
    db.exec(`DROP TABLE safe_pending_submissions;
      CREATE TABLE safe_pending_submissions (
        operation_id TEXT PRIMARY KEY, op TEXT NOT NULL UNIQUE, wallet TEXT NOT NULL, input_json TEXT NOT NULL,
        created_ms INTEGER NOT NULL, deadline_ms INTEGER NOT NULL)`);
    const deployment=passkeySafeDeployment(key,signer,1);
    const op=`deploy:${deployment.address.toLowerCase()}`;
    const input:PasskeySponsorTransactionInput={operationId:`passkey:${op}:0`,wallet:key,signer,
      intent:{kind:'deploy',profile:passkeyProfile(1),contracts:passkeyContracts(1),initializer:deployment.initializer,
        saltNonce:deployment.saltNonce,claimScope:`${collection.toLowerCase()}:6`,codeHash:'77'.repeat(32),requestId:crypto.randomUUID()},
      call:{to:deployment.to,data:deployment.data},gas:'900000',maxFeePerGas:'20',maxPriorityFeePerGas:'3',deadlineMs:Date.now()+300_000};
    const original={operation_id:input.operationId,op,wallet:deployment.address,input_json:JSON.stringify(input),created_ms:Date.now(),deadline_ms:input.deadlineMs};
    db.prepare('INSERT INTO safe_pending_submissions VALUES(?,?,?,?,?,?)').run(
      original.operation_id,original.op,original.wallet,original.input_json,original.created_ms,original.deadline_ms);
    const upgraded=new PasskeySafeJournal(storage,1);
    assert.deepEqual({...upgraded.pendingSubmissions()[0]},{...original,retry_order:0});
    assert.deepEqual({...new PasskeySafeJournal(storage,1).pendingSubmission(op)},{...original,retry_order:0});
  } finally {db.close();}
});

test('mainnet uses the shared nonce authority and commits both journals before broadcasting', async () => {
  const f=await fixture();
  try {
    const actor=f.create();
    const result=await actor.submitSequencedTransfer(f.input);
    assert.equal(result.status,'pending');
    assert.equal(f.prepares,1);assert.equal(f.broadcasts,1);
    const row=f.journal.latest(transferOp(plan.address,f.transfer.hash));
    assert.equal(row.sender_nonce,7);
    assert.equal(parseTransaction(row.raw as `0x02${string}`).chainId,1);
    assert.ok(row.coordinator_operation_id);
    assert.equal(f.journal.pendingSubmissions().length,0);
    assert.deepEqual(await actor.submitSequencedTransfer(f.input),result);
    assert.equal(f.prepares,1);assert.equal(f.broadcasts,1);
  } finally {f.db.close();}
});

test('lost mainnet signing responses recover exact bytes after restart, expiry and disable, then retry finality acknowledgement', async t => {
  const f=await fixture({loseResponse:true});
  try {
    await assert.rejects(f.create().submitSequencedTransfer(f.input),/response lost/);
    assert.equal(f.journal.pendingSubmissions().length,1);assert.equal(f.journal.live().length,0);assert.equal(f.broadcasts,0);
    const recorded=[...f.records.values()][0];
    const checks={...f.checks};
    f.state.nonce='1';f.state.owns=false;f.state.recordedClaim=false;
    f.state.gas*=2n;f.state.maxFeePerGas*=2n;f.state.maxPriorityFeePerGas*=2n;
    f.env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='false';
    t.mock.timers.enable({apis:['Date'],now:f.input.deadlineMs+1});
    const actor=f.create();
    await actor.alarm();
    const result=await actor.transferStatus({wallet:key,hash:f.transfer.hash,deadlineMs:f.input.deadlineMs});
    assert.equal(result?.transactionHash,recorded.transactionHash);assert.equal(result?.status,'pending');
    const row=f.journal.latest(transferOp(plan.address,f.transfer.hash));
    assert.equal(row.raw,recorded.rawTransaction);assert.equal(row.sender_nonce,7);
    assert.deepEqual(f.checks,checks);
    assert.equal(f.prepares,1);assert.equal(f.broadcasts,0);assert.equal(f.journal.pendingSubmissions().length,0);
    f.journal.setState(row.id,'confirmed',padHex('0x77'),77);
    await assert.rejects(actor.alarm(),/Settlement response lost/);
    assert.equal(f.journal.coordinatorSettlements().length,1);
    await actor.alarm();
    assert.equal(f.journal.coordinatorSettlements().length,0);assert.equal(f.settlements,2);
    assert.equal((await actor.transferStatus({wallet:key,hash:f.transfer.hash}))?.status,'confirmed');
    assert.ok(f.alarm !== null);
  } finally {f.db.close();}
});

test('an expired mainnet outbox is discarded only after the shared authority reports no signed transaction', async t => {
  const f=await fixture({refuseBeforeSigning:true});
  try {
    await assert.rejects(f.create().submitSequencedTransfer(f.input),/before signing/);
    assert.equal(f.journal.pendingSubmissions().length,1);
    f.env.ETHEREUM_MAINNET_PASSKEYS_ENABLED='false';
    t.mock.timers.enable({apis:['Date'],now:f.input.deadlineMs+1});
    const status=await f.create().transferStatus({wallet:key,hash:f.transfer.hash,deadlineMs:f.input.deadlineMs});
    assert.equal(status?.status,'failed');assert.equal(status?.transactionHash,null);
    assert.equal(f.journal.pendingSubmissions().length,0);assert.equal(f.journal.live().length,0);assert.equal(f.broadcasts,0);
  } finally {f.db.close();}
});

test('an unsigned mainnet outbox recovers only after repeating the transfer preflight', async () => {
  const f=await fixture({refuseBeforeSigning:true});
  try {
    await assert.rejects(f.create().submitSequencedTransfer(f.input),/before signing/);
    const frozen=JSON.parse(f.journal.pendingSubmissions()[0].input_json) as PasskeySponsorTransactionInput;
    const before={...f.checks};
    f.setCoordinatorAvailable();
    await f.create().alarm();
    assert.equal(f.prepares,2);assert.equal(f.records.size,1);
    assert.ok(f.checks.claim>before.claim);assert.ok(f.checks.transfer>before.transfer);assert.ok(f.checks.quote>before.quote);
    const row=f.journal.latest(transferOp(plan.address,f.transfer.hash));
    const signed=parseTransaction(row.raw as `0x02${string}`);
    assert.equal(signed.data,frozen.call.data);assert.equal(signed.gas,BigInt(frozen.gas));
    assert.equal(signed.maxFeePerGas,BigInt(frozen.maxFeePerGas));
    assert.equal(signed.maxPriorityFeePerGas,BigInt(frozen.maxPriorityFeePerGas));
    assert.equal(f.journal.pendingSubmissions().length,0);
  } finally {f.db.close();}
});

for (const changed of ['nonce','ownership','recorded claim'] as const) {
  test(`an unsigned mainnet outbox cannot allocate a nonce after its ${changed} changes`, async () => {
    const f=await fixture({refuseBeforeSigning:true});
    try {
      await assert.rejects(f.create().submitSequencedTransfer(f.input),/before signing/);
      const frozen=f.journal.pendingSubmissions()[0].input_json;
      const before={...f.checks};
      f.setCoordinatorAvailable();
      if (changed==='nonce') f.state.nonce='1';
      else if (changed==='ownership') f.state.owns=false;
      else f.state.recordedClaim=false;
      const [recovery]=await Promise.allSettled([f.create().alarm()]);
      if (recovery.status==='rejected') assert.ok(recovery.reason instanceof EthereumApiError);
      assert.equal(f.prepares,1);assert.equal(f.records.size,0);assert.equal(f.broadcasts,0);
      assert.equal(f.journal.live().length,0);assert.equal(f.journal.pendingSubmissions()[0].input_json,frozen);
      assert.ok(f.checks.claim>before.claim);
      if (changed!=='recorded claim') assert.ok(f.checks.transfer>before.transfer);
    } finally {f.db.close();}
  });
}

for (const field of ['gas','maxFeePerGas','maxPriorityFeePerGas'] as const) {
  test(`an unsigned mainnet outbox waits for ${field} to fit its frozen quote`, async () => {
    const f=await fixture({refuseBeforeSigning:true});
    try {
      await assert.rejects(f.create().submitSequencedTransfer(f.input),/before signing/);
      const pending=f.journal.pendingSubmissions()[0];
      const frozen=JSON.parse(pending.input_json) as PasskeySponsorTransactionInput;
      f.setCoordinatorAvailable();
      const original=f.state[field];
      f.state[field]=original+1n;
      const [recovery]=await Promise.allSettled([f.create().alarm()]);
      if (recovery.status==='rejected') assert.ok(recovery.reason instanceof EthereumApiError);
      assert.equal(f.prepares,1);assert.equal(f.records.size,0);assert.equal(f.broadcasts,0);
      assert.equal(f.journal.live().length,0);assert.equal(f.journal.pendingSubmissions()[0].input_json,pending.input_json);
      f.state[field]=original;
      await f.create().alarm();
      assert.equal(f.prepares,2);assert.equal(f.records.size,1);
      const signed=parseTransaction(f.records.get(frozen.operationId)!.rawTransaction as `0x02${string}`);
      assert.equal(signed.gas,BigInt(frozen.gas));assert.equal(signed.maxFeePerGas,BigInt(frozen.maxFeePerGas));
      assert.equal(signed.maxPriorityFeePerGas,BigInt(frozen.maxPriorityFeePerGas));
      assert.equal(f.journal.pendingSubmissions().length,0);
    } finally {f.db.close();}
  });
}

test('unsigned mainnet recovery requires review of approvals discovered after the outbox was saved', async () => {
  const f=await fixture({refuseBeforeSigning:true});
  try {
    await assert.rejects(f.create().submitSequencedTransfer(f.input),/before signing/);
    const frozen=f.journal.pendingSubmissions()[0].input_json;
    const {transfer}=passkeySafeTransfer(plan.address,collection,7,recipient,'0',crypto.randomUUID(),1);
    f.journal.recordHistorical(key,transfer);
    f.journal.checkedApproval(f.journal.historical(key,transfer.hash)!,Date.now());
    f.setCoordinatorAvailable();
    const [recovery]=await Promise.allSettled([f.create().alarm()]);
    if (recovery.status==='rejected') assert.ok(recovery.reason instanceof EthereumApiError);
    assert.equal(f.prepares,1);assert.equal(f.records.size,0);assert.equal(f.broadcasts,0);
    assert.equal(f.journal.live().length,0);assert.equal(f.journal.pendingSubmissions()[0].input_json,frozen);
  } finally {f.db.close();}
});

test('direct submission retries respect the frozen mainnet outbox gas and fee quote', async t => {
  for (const field of ['gas','maxFeePerGas'] as const) {
    await t.test(field,async () => {
      const f=await fixture({refuseBeforeSigning:true});
      try {
        await assert.rejects(f.create().submitSequencedTransfer(f.input),/before signing/);
        const pending=f.journal.pendingSubmissions()[0];
        const frozen=JSON.parse(pending.input_json) as PasskeySponsorTransactionInput;
        f.setCoordinatorAvailable();
        const original=f.state[field];
        f.state[field]=original+1n;
        const [retry]=await Promise.allSettled([f.create().submitSequencedTransfer(f.input)]);
        if (retry.status==='rejected') assert.ok(retry.reason instanceof EthereumApiError);
        assert.equal(f.prepares,1);assert.equal(f.records.size,0);assert.equal(f.broadcasts,0);
        assert.equal(f.journal.live().length,0);assert.equal(f.journal.pendingSubmissions()[0].input_json,pending.input_json);
        f.state[field]=original;
        const result=await f.create().submitSequencedTransfer(f.input);
        assert.equal(result.status,'pending');assert.equal(f.prepares,2);assert.equal(f.records.size,1);assert.equal(f.broadcasts,1);
        const signed=parseTransaction(f.records.get(frozen.operationId)!.rawTransaction as `0x02${string}`);
        assert.equal(signed.data,frozen.call.data);assert.equal(signed.gas,BigInt(frozen.gas));
        assert.equal(signed.maxFeePerGas,BigInt(frozen.maxFeePerGas));
        assert.equal(signed.maxPriorityFeePerGas,BigInt(frozen.maxPriorityFeePerGas));
        assert.equal(f.journal.pendingSubmissions().length,0);
      } finally {f.db.close();}
    });
  }
});

test('unsigned mainnet recovery retains the holder review for already known approvals', async () => {
  const f=await fixture({refuseBeforeSigning:true});
  try {
    const {transfer}=passkeySafeTransfer(plan.address,collection,7,recipient,'0',crypto.randomUUID(),1);
    f.journal.recordHistorical(key,transfer);
    f.journal.checkedApproval(f.journal.historical(key,transfer.hash)!,Date.now());
    const input={...f.input,sequenceReviewDigest:passkeySequenceReviewDigest(plan.address,'0',[transfer],1)!};
    await assert.rejects(f.create().submitSequencedTransfer(input),/before signing/);
    f.setCoordinatorAvailable();
    await f.create().alarm();
    assert.equal(f.prepares,2);assert.equal(f.records.size,1);assert.equal(f.journal.pendingSubmissions().length,0);
    assert.equal(f.journal.latest(transferOp(plan.address,f.transfer.hash)).state,'signed');
  } finally {f.db.close();}
});

for (const changed of ['eligibleClaim','reservedClaim'] as const) {
  test(`an unsigned mainnet deployment waits for its ${changed} check before retrying`, async () => {
    const f=await fixture({refuseBeforeSigning:true});
    try {
      const claim={contractAddress:collection,tokenId:6,codeHash:'77'.repeat(32),requestId:crypto.randomUUID()};
      await assert.rejects(f.create().ensureWallet({wallet:key,claim}),/before signing/);
      const pending=f.journal.pendingSubmissions()[0];
      const frozen=JSON.parse(pending.input_json) as PasskeySponsorTransactionInput;
      assert.equal(frozen.intent.kind,'deploy');
      const before={...f.checks};
      f.setCoordinatorAvailable();
      f.state[changed]=false;
      const [recovery]=await Promise.allSettled([f.create().alarm()]);
      if (recovery.status==='rejected') assert.ok(recovery.reason instanceof EthereumApiError);
      assert.equal(f.prepares,1);assert.equal(f.records.size,0);assert.equal(f.broadcasts,0);
      assert.equal(f.journal.live().length,0);assert.equal(f.journal.pendingSubmissions()[0].input_json,pending.input_json);
      assert.ok(f.checks.eligibility>before.eligibility);
      if (changed==='reservedClaim') assert.ok(f.checks.reservation>before.reservation);
      f.state[changed]=true;
      await f.create().alarm();
      assert.equal(f.prepares,2);assert.equal(f.records.size,1);assert.equal(f.journal.pendingSubmissions().length,0);
      const signed=parseTransaction(f.records.get(frozen.operationId)!.rawTransaction as `0x02${string}`);
      assert.equal(signed.to?.toLowerCase(),frozen.call.to.toLowerCase());assert.equal(signed.data,frozen.call.data);
      assert.equal(signed.gas,BigInt(frozen.gas));assert.equal(signed.maxFeePerGas,BigInt(frozen.maxFeePerGas));
      assert.equal(signed.maxPriorityFeePerGas,BigInt(frozen.maxPriorityFeePerGas));
      assert.equal(f.journal.latest(pending.op).intent_json,JSON.stringify(frozen.intent));
      const status=await f.create().ensureWallet({wallet:key,claim});
      assert.equal(status.status,'pending');assert.equal(status.transactionHash,f.records.get(frozen.operationId)!.transactionHash);
      assert.equal(f.prepares,2);
    } finally {f.db.close();}
  });
}
