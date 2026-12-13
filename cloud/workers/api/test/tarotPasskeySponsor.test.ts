import { readApiWorkerConfig } from '../../../../scripts/shared/workerConfig.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { encodeFunctionData, encodeFunctionResult, getAddress, keccak256, parseTransaction, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { PASSKEY_SAFE_CONTRACTS, passkeyApprovalDigest, passkeyProfile, passkeySafeAbi, passkeySafeDeployment, passkeySafeTransfer } from '../../../../shared/passkeySafe.ts';
import { TarotClaimRelayer, type TarotClaimChain, type TarotClaimInput } from '../src/tarotClaimRelayer.ts';
import { TarotClaimRelayerStore, type TarotClaimSql } from '../src/tarotClaimRelayerStore.ts';
import { createPasskeySponsorAuthorityChain, TarotPasskeySponsorAuthority, type PasskeySponsorAuthorityChain, type PasskeySponsorTransactionInput } from '../src/tarotPasskeySponsor.ts';

const payer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const signer = getAddress(`0x${'22'.repeat(20)}`);
const collection = getAddress(`0x${'33'.repeat(20)}`);
const recipient = getAddress(`0x${'44'.repeat(20)}`);
const key = {x:`0x${'55'.repeat(32)}`,y:`0x${'66'.repeat(32)}`};
const requestId = '11111111-1111-4111-8111-111111111111';
const hash = (n:number) => `0x${n.toString(16).padStart(64,'0')}` as Hex;

test('checked-in configuration enables both passkey networks without a separate mainnet sponsor',async()=>{
  const config=await readApiWorkerConfig();
  assert.equal(config.vars.ETHEREUM_MAINNET_PASSKEYS_ENABLED,'true');
  assert.equal(config.vars.ETHEREUM_SEPOLIA_PASSKEYS_ENABLED,'true');
  assert.equal(JSON.stringify(config).includes('PASSKEY_SAFE_MAINNET_SPONSOR_SECRET'),false);
});

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');t.after(()=>db.close());
  const sql: TarotClaimSql = {exec<T extends Record<string,string|number|null>>(query:string,...args:Array<string|number|null>) {
    const statement=db.prepare(query);
    const rows=statement.columns().length ? statement.all(...args) : (statement.run(...args),[]);
    return {toArray:()=>rows as T[]};
  }};
  const atomic = <T>(run:()=>T):T => {
    db.exec('BEGIN IMMEDIATE');
    try { const result=run();db.exec('COMMIT');return result; }
    catch(error) { db.exec('ROLLBACK');throw error; }
  };
  const claims=new TarotClaimRelayerStore(sql,atomic);
  let now=2_000_000_000_000, enabled=true, finalized=false, observed=false, signatures=0;
  const state={latest:7n,pending:7n,balance:10n**18n,finalizedBlock:100};
  let signingHook=()=>{};
  const chain:PasskeySponsorAuthorityChain = {
    address:()=>payer.address,authorize:async()=>{},state:async()=>({...state}),
    async sign(input,nonce) {
      signatures++;signingHook();
      return payer.signTransaction({chainId:1,type:'eip1559',nonce,to:input.call.to,data:input.call.data,value:0n,
        gas:BigInt(input.gas),maxFeePerGas:BigInt(input.maxFeePerGas),maxPriorityFeePerGas:BigInt(input.maxPriorityFeePerGas)});
    },
    finalized:async()=>finalized,observed:async()=>observed,
  };
  const reopen=()=>new TarotPasskeySponsorAuthority(sql,atomic,claims,chain,()=>enabled,()=>2_000_000_000_000_000n,()=>now);
  const plan=passkeySafeDeployment(key,signer,1);
  const {transfer,args}=passkeySafeTransfer(plan.address,collection,1,recipient,'0',requestId,1);
  const input:PasskeySponsorTransactionInput={operationId:'transfer:fixture:0',wallet:key,signer,
    intent:{kind:'transfer',transfer},call:{to:plan.address,data:encodeFunctionData({abi:passkeySafeAbi,functionName:'execTransaction',args:[...args,'0x1234']})},
    gas:'500000',maxFeePerGas:'1000000000',maxPriorityFeePerGas:'100000000',deadlineMs:now+300_000};
  const claim:TarotClaimInput={chainId:1,contractAddress:collection.toLowerCase(),tokenId:2,recipient:recipient.toLowerCase(),
    requestId:'22222222-2222-4222-8222-222222222222',codeHash:'77'.repeat(32)};
  const signedClaims:string[]=[];
  const claimChain:TarotClaimChain={
    relayerAddress:()=>payer.address.toLowerCase(),nonce:async()=>({latest:String(state.latest),pending:String(state.pending)}),
    validate:async()=>{},prepare:async(_value,nonce)=>{
      signedClaims.push(nonce);
      return {rawTransaction:'0x021234',transactionHash:hash(99),nonce,authorizationDeadline:now/1000+600,
        maximumFeeWei:'1000',relayerAddress:payer.address.toLowerCase()};
    },inspect:async()=>({status:'pending',blockNumber:null,blockHash:null,finalized:false}),
    broadcast:async value=>{state.pending=BigInt(value.signed.nonce)+1n;},
  };
  const relayer=new TarotClaimRelayer(claims,claimChain,async()=>{},()=>now,()=>{});
  return {db,claims,chain,state,input,claim,relayer,signedClaims,authority:reopen(),reopen,
    signatures:()=>signatures,disable:()=>{enabled=false;},expire:()=>{now+=300_001;},
    finalize:()=>{finalized=true;},observe:(value=true)=>{observed=value;},beforeSign:(hook:()=>void)=>{signingHook=hook;}};
}

test('chain profiles preserve Sepolia addresses and distinguish every mainnet approval domain',()=>{
  const plan=passkeySafeDeployment(key,signer);
  assert.deepEqual(passkeySafeDeployment(key,signer,11155111),plan);
  assert.equal(passkeySafeDeployment(key,signer,1).address,plan.address);
  assert.notEqual(passkeyProfile(1),passkeyProfile(11155111));
  const sepolia=passkeySafeTransfer(plan.address,collection,1,recipient,'0',requestId);
  const mainnet=passkeySafeTransfer(plan.address,collection,1,recipient,'0',requestId,1);
  assert.notEqual(mainnet.transfer.hash,sepolia.transfer.hash);
  assert.notEqual(passkeyApprovalDigest(plan.address,'0',[mainnet.transfer.hash],1),passkeyApprovalDigest(plan.address,'0',[mainnet.transfer.hash]));
});

test('the claim sponsor journals one mainnet transaction and replays exact bytes after restart, expiry and disable',async t=>{
  const f=fixture(t);
  const first=await f.authority.prepare(f.input);
  assert.equal(first.nonce,7);assert.equal(parseTransaction(first.rawTransaction).chainId,1);
  assert.equal(keccak256(first.rawTransaction),first.transactionHash);
  assert.equal(f.claims.account()?.nextNonce,'8');assert.equal(f.claims.outstandingFeeWei(),first.maximumFeeWei);
  f.disable();f.expire();
  assert.deepEqual(await f.reopen().prepare(f.input),first);
  assert.deepEqual(f.reopen().get(f.input.operationId),first);
  assert.equal(f.signatures(),1);
  await assert.rejects(f.reopen().prepare({...f.input,deadlineMs:f.input.deadlineMs+1}),/Invalid passkey/);
});

test('mainnet remains disabled before any nonce or signature can be allocated',async t=>{
  const f=fixture(t);f.disable();
  await assert.rejects(f.authority.prepare(f.input),/disabled/);
  assert.equal(f.signatures(),0);assert.equal(f.claims.account(),null);assert.equal(f.authority.get(f.input.operationId),null);
});

test('only the signer clock can certify that an unsigned coordination request expired',async t=>{
  const f=fixture(t);
  assert.throws(()=>f.authority.get(f.input.operationId,f.input.deadlineMs),/has not expired/);
  assert.throws(()=>f.authority.get(f.input.operationId,NaN),/Invalid passkey/);
  assert.equal(f.authority.get(f.input.operationId),null);
  f.expire();
  assert.equal(f.authority.get(f.input.operationId,f.input.deadlineMs),null);
  const g=fixture(t);
  const signed=await g.authority.prepare(g.input);
  assert.deepEqual(g.authority.get(g.input.operationId,g.input.deadlineMs),signed);
});

test('claim and passkey operations share one nonce sequence and retain fees until finalized settlement',async t=>{
  const f=fixture(t);
  const external=await f.authority.prepare(f.input);
  const pending=await f.relayer.claim(f.claim);
  assert.equal(pending.state,'submitting');assert.deepEqual(f.signedClaims,[]);
  await assert.rejects(f.authority.prepare({...f.input,operationId:'another'}),/shared claim sponsor/);
  await assert.rejects(f.authority.settle(f.input.operationId,hash(88)),/not finalized/);
  assert.equal(f.claims.outstandingFeeWei(),external.maximumFeeWei);
  f.finalize();f.state.latest=8n;f.state.pending=8n;
  const settled=await f.authority.settle(f.input.operationId,hash(88));
  assert.equal(settled.winningHash,hash(88));assert.equal(f.claims.outstandingFeeWei(),'0');
  await f.relayer.tick();assert.deepEqual(f.signedClaims,['8']);
  assert.equal(f.claims.account()?.nextNonce,'9');
  await assert.rejects(f.authority.settle(f.input.operationId,hash(89)),/Invalid passkey/);
});

test('a previously broadcast NFT claim reserves its nonce and fee before a passkey operation',async t=>{
  const f=fixture(t);
  await f.relayer.claim(f.claim);assert.deepEqual(f.signedClaims,['7']);
  f.state.balance=500_000_000_000_000n;
  await assert.rejects(f.authority.prepare(f.input),/shared claim sponsor/);assert.equal(f.signatures(),0);
  f.state.balance=10n**18n;
  const external=await f.authority.prepare(f.input);
  assert.equal(external.nonce,8);assert.equal(f.claims.outstandingFeeWei(),String(BigInt(external.maximumFeeWei)+1000n));
});

test('a claim entering recovery during passkey signing blocks the shared nonce commit', async t => {
  const f = fixture(t);
  await f.relayer.claim(f.claim);
  const pending = f.claims.status(f.claim)!;
  f.beforeSign(() => f.claims.settle(pending.id, 'recovery-required', 'Needs recovery', pending.updatedAtMs));
  await assert.rejects(f.authority.prepare(f.input), /shared claim sponsor/);
  assert.equal(f.signatures(), 1);
  assert.equal(f.authority.get(f.input.operationId), null);
  assert.equal(f.claims.account()?.nextNonce, '8');
});

test('known passkey broadcasts let NFT claims advance without waiting for finality, while dropped broadcasts fence new signing',async t=>{
  const f=fixture(t);
  const external=await f.authority.prepare(f.input);
  f.observe();f.state.pending=8n;
  await f.authority.refresh();
  assert.equal(f.claims.hasBlockingPasskeySponsor(),false);
  assert.equal(f.claims.hasPendingPasskeySponsor(),true);
  await f.relayer.claim(f.claim);assert.deepEqual(f.signedClaims,['8']);
  assert.equal(f.claims.outstandingFeeWei(),String(BigInt(external.maximumFeeWei)+1000n));
  f.observe(false);await f.authority.refresh();
  await f.relayer.claim({...f.claim,tokenId:3,requestId:'33333333-3333-4333-8333-333333333333'});
  assert.deepEqual(f.signedClaims,['8']);assert.equal(f.claims.hasBlockingPasskeySponsor(),true);
});

test('nonce activity during the final predecessor observation prevents committing the next sponsor transaction',async t=>{
  const f=fixture(t);
  await f.authority.prepare(f.input);f.state.pending=8n;
  let observations=0;
  f.chain.observed=async()=>{if(++observations===2)f.state.pending=9n;return true;};
  await assert.rejects(f.authority.prepare({...f.input,operationId:'second:wallet'}),/shared claim sponsor/);
  assert.equal(f.authority.get('second:wallet'),null);assert.equal(f.claims.account()?.nextNonce,'8');
});

test('the durable journal fences a stale claim writer from reusing an observed passkey nonce',async t=>{
  const f=fixture(t);
  await f.authority.prepare(f.input);f.observe();await f.authority.refresh();
  const claim=f.claims.admit(f.claim,2_000_000_000_000);
  assert.throws(()=>f.db.prepare(`UPDATE claim_attempts SET raw_transaction='0x021234',transaction_hash=?,nonce='7',
    authorization_deadline=2000000600,maximum_fee_wei='1000',relayer_address=? WHERE id=?`).run(hash(99),payer.address.toLowerCase(),claim.id),/already assigned/);
  assert.equal(f.claims.get(claim.id).signed,null);
});

test('expiry, nonce drift and an atomic persistence failure never publish an unjournaled signature',async t=>{
  const f=fixture(t);
  f.beforeSign(()=>f.expire());
  await assert.rejects(f.authority.prepare(f.input),/expired/);
  assert.equal(f.authority.get(f.input.operationId),null);assert.equal(f.claims.account()?.nextNonce,null);
  const g=fixture(t);g.beforeSign(()=>{g.state.pending=8n;});
  await assert.rejects(g.authority.prepare(g.input),/shared claim sponsor/);
  assert.equal(g.authority.get(g.input.operationId),null);assert.equal(g.claims.account()?.nextNonce,null);
  const h=fixture(t);
  h.db.exec("CREATE TRIGGER fail_commit BEFORE UPDATE OF next_nonce ON relayer_account BEGIN SELECT RAISE(ABORT,'injected'); END");
  await assert.rejects(h.authority.prepare(h.input),/injected/);
  assert.equal(h.authority.get(h.input.operationId),null);assert.equal(h.claims.account()?.nextNonce,null);
});

test('a transfer that becomes ineligible while signing cannot commit the sponsor nonce',async t=>{
  const f=fixture(t);
  let checks=0;
  f.chain.authorize=async()=>{if(++checks===2)throw new Error('Safe nonce advanced');};
  await assert.rejects(f.authority.prepare(f.input),/Safe nonce advanced/);
  assert.equal(f.signatures(),1);assert.equal(f.authority.get(f.input.operationId),null);
  assert.equal(f.claims.account()?.nextNonce,null);
});

test('the shared signer rechecks current Safe nonce, NFT ownership and frozen fees without disclosing approval calldata',async t=>{
  const f=fixture(t);
  const wallet=passkeySafeDeployment(key,signer,1).address;
  let nonce=0n, owner=wallet, baseFee=100_000_000n, orphan=false;
  const nonceCall=encodeFunctionData({abi:passkeySafeAbi,functionName:'nonce'});
  const ownerCall=encodeFunctionData({abi:passkeySafeAbi,functionName:'ownerOf',args:[1n]});
  const fetcher:typeof fetch=async(_url,init)=>{
    const payload=JSON.parse(String(init?.body));
    const respond=(request:{id:number;method:string;params:unknown[]})=>{
      let result:unknown;
      if(request.method==='eth_chainId')result='0x1';
      else if(request.method==='eth_getBlockByNumber')result={number:'0x64',hash:request.params[0]!=='latest'&&orphan?hash(101):hash(100),baseFeePerGas:toHex(baseFee)};
      else if(request.method==='eth_call'){
        const call=request.params[0] as {to:string;data:string};
        assert.deepEqual(request.params[1],{blockHash:hash(100),requireCanonical:true});
        if(call.to===wallet&&call.data===nonceCall)result=encodeFunctionResult({abi:passkeySafeAbi,functionName:'nonce',result:nonce});
        else if(call.to===collection&&call.data===ownerCall)result=encodeFunctionResult({abi:passkeySafeAbi,functionName:'ownerOf',result:owner});
        else assert.fail('Unexpected RPC calldata');
      }else assert.fail(request.method);
      return {jsonrpc:'2.0',id:request.id,result};
    };
    return Response.json(Array.isArray(payload)?payload.map(respond):respond(payload));
  };
  const env={ALCHEMY_MI_NOTE_API_KEY:'fixture',ETHEREUM_111K_RPC_URL:'',ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS:collection,
    ETHEREUM_TAROT_MAINNET_DEPLOYMENT_BLOCK:'1',ETHEREUM_TAROT_MAINNET_ENABLED:'true',OPS_DB:{prepare(query:string){
      assert.ok(query.includes('passkey_wallets')||query.includes('passkey_transfer_intents'));
      return {bind:()=>({first:async()=>query.includes('passkey_wallets')?{user_id:'holder'}:{approved:1}})};
    }}} as unknown as Env;
  const chain=createPasskeySponsorAuthorityChain(env,fetcher);
  await chain.authorize(f.input);
  nonce=1n;await assert.rejects(chain.authorize(f.input),/not currently executable/);
  nonce=0n;owner=recipient;await assert.rejects(chain.authorize(f.input),/not currently executable/);
  owner=wallet;baseFee=1_000_000_000n;await assert.rejects(chain.authorize(f.input),/fees are not currently sufficient/);
  baseFee=100_000_000n;orphan=true;await assert.rejects(chain.authorize(f.input));
  assert.equal(f.signatures(),0);assert.equal(f.claims.account(),null);
});

test('wallet deployment cannot use the shared sponsor without its exact admitted mainnet NFC reservation',async t=>{
  const f=fixture(t),plan=passkeySafeDeployment(key,signer,1);
  const input:PasskeySponsorTransactionInput={...f.input,operationId:'deploy:fixture',call:{to:plan.to,data:plan.data},
    intent:{kind:'deploy',profile:passkeyProfile(1),contracts:PASSKEY_SAFE_CONTRACTS,
      initializer:plan.initializer,saltNonce:plan.saltNonce,claimScope:collection.toLowerCase()+':1',codeHash:'77'.repeat(32),requestId}};
  await assert.rejects(f.authority.prepare(input),/reservation has changed/);
  f.claims.admit({...f.claim,tokenId:1,requestId,recipient:plan.address.toLowerCase(),passkey:true},2_000_000_000_000,'reserve');
  const saved=await f.authority.prepare(input);assert.equal(saved.nonce,7);
});

test('settlement verifies the canonical finalized winner with the recorded payer and nonce even without a current signer key',async t=>{
  const f=fixture(t),transaction=await f.authority.prepare(f.input);
  const signed=parseTransaction(transaction.rawTransaction);
  let finalHeight=98, nonce=7, orphan=false, pending=false, missing=false, baseFee=100_000_000n;
  const fetcher:typeof fetch=async (_url,init)=>{
    const payload=JSON.parse(String(init?.body));
    const respond=(request:{id:number;method:string;params:unknown[]})=>{
      let result:unknown;
      if(request.method==='eth_chainId')result='0x1';
      else if(request.method==='eth_getTransactionReceipt')result={transactionHash:hash(88),from:payer.address,blockNumber:'0x63',blockHash:hash(99),status:'0x1'};
      else if(request.method==='eth_getTransactionByHash')result=missing?null:{hash:request.params[0],from:payer.address,nonce:'0x'+nonce.toString(16),chainId:'0x1',
        blockNumber:pending?null:'0x63',blockHash:pending?null:hash(99),to:signed.to,input:signed.data,value:'0x0',
        gas:'0x'+signed.gas!.toString(16),maxFeePerGas:'0x'+signed.maxFeePerGas!.toString(16),maxPriorityFeePerGas:'0x'+signed.maxPriorityFeePerGas!.toString(16)};
      else if(request.method==='eth_getTransactionCount')result='0x8';
      else if(request.method==='eth_getBlockByNumber'){
        const number=request.params[0]==='finalized'?finalHeight:request.params[0]==='latest'?100:Number(BigInt(String(request.params[0])));
        result={number:'0x'+number.toString(16),hash:orphan&&number===99?hash(999):hash(number),baseFeePerGas:'0x'+baseFee.toString(16)};
      }else assert.fail(request.method);
      return {jsonrpc:'2.0',id:request.id,result};
    };
    return Response.json(Array.isArray(payload)?payload.map(respond):respond(payload));
  };
  const env={ALCHEMY_MI_NOTE_API_KEY:'fixture',ETHEREUM_111K_RPC_URL:'',ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS:collection,
    ETHEREUM_TAROT_MAINNET_DEPLOYMENT_BLOCK:'1',ETHEREUM_TAROT_MAINNET_ENABLED:'true'} as unknown as Env;
  const chain=createPasskeySponsorAuthorityChain(env,fetcher);
  assert.equal(await chain.observed(transaction),true);
  pending=true;assert.equal(await chain.observed(transaction),true);
  baseFee=2_000_000_000n;assert.equal(await chain.observed(transaction),false);
  pending=false;assert.equal(await chain.observed(transaction),true);
  missing=true;assert.equal(await chain.observed(transaction),false);missing=false;
  assert.equal(await chain.finalized(transaction,hash(88)),false);
  finalHeight=100;assert.equal(await chain.finalized(transaction,hash(88)),true);
  nonce=8;await assert.rejects(chain.finalized(transaction,hash(88)),/Invalid passkey/);
  nonce=7;orphan=true;await assert.rejects(chain.finalized(transaction,hash(88)));
  await assert.rejects(chain.observed(transaction));
});
