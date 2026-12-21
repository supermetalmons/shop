import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { p256 } from '@noble/curves/nist.js';
import { decodeFunctionData, getAddress, padHex, toHex, type Address, type Hex } from 'viem';
import { PASSKEY_SAFE_PROFILE, PASSKEY_SAFE_CONTRACTS, isPasskeySafeNft, passkeySafeAbi, passkeySafeDeployment, passkeySafeTransfer, passkeyApprovalDigest, passkeySequenceReviewDigest } from '../../../../shared/passkeySafe.js';
import { encodePasskeySafeSignature, passkeySponsorFees, SAFE_MAXIMUM_FEE } from '../src/passkeySafeChain.js';
import { PasskeySafeJournal, transferOp, type SafeIntent } from '../src/passkeySafeJournal.js';

const point = p256.Point.BASE.toAffine();
const key = {x: padHex(toHex(point.x)), y: padHex(toHex(point.y))};
const signer = getAddress('0x8d36e6ff7e49e1b665c0b83b5394606beed804a9');
const plan = passkeySafeDeployment(key, signer);
const recipient = getAddress('0x5555555555555555555555555555555555555555');
const collection = getAddress('0xcccccccccccccccccccccccccccccccccccccccc');
const objectId = {equals: (value: unknown) => value === 'sepolia'};
const scopeEnv = {PASSKEY_SAFE_SPONSOR: {idFromName: () => 'sepolia'},
  OPS_DB:{prepare:()=>({bind:()=>({all:async()=>({results:[]})})})}} as unknown as Env;

function assertionFor(hash: Hex) {
  const auth = Buffer.alloc(37);
  auth.set(createHash('sha256').update('mons.shop').digest());
  auth[32] = 5;
  const client = Buffer.from(JSON.stringify({type:'webauthn.get',challenge:Buffer.from(hash.slice(2),'hex').toString('base64url'),
    origin:'https://mons.shop',crossOrigin:false}));
  const digest = createHash('sha256').update(auth).update(createHash('sha256').update(client).digest()).digest();
  const signature = p256.sign(digest, p256.Point.Fn.toBytes(1n), { prehash: false, format: 'der' });
  return {response:{authenticatorData:auth.toString('base64url'),clientDataJSON:client.toString('base64url'),signature:Buffer.from(signature).toString('base64url')}};
}

function database() {
  const db = new DatabaseSync(':memory:');
  const storage = {exec(query: string, ...args: SQLInputValue[]) {
    const rows = db.prepare(query).all(...args);
    return {one: () => { assert.equal(rows.length, 1); return rows[0]; }, toArray: () => rows};
  }} as unknown as SqlStorage;
  return {journal: new PasskeySafeJournal(storage), storage, db};
}

test('the Sepolia profile derives the canonical Safe and deploys only the signer and proxy atomically', () => {
  assert.equal(plan.address, '0x7d9e28645871ab5dFDE991Cb2E71A3e1D9c396Fd');
  assert.equal(plan.to, PASSKEY_SAFE_CONTRACTS.batch);
  const data = decodeFunctionData({abi: passkeySafeAbi, data: plan.data});
  assert.equal(data.functionName, 'multiSend');
  const batch = String(data.args?.[0]);
  assert.ok(batch.includes(PASSKEY_SAFE_CONTRACTS.signerFactory.slice(2).toLowerCase()));
  assert.ok(batch.includes(PASSKEY_SAFE_CONTRACTS.factory.slice(2).toLowerCase()));
  assert.ok(batch.includes(PASSKEY_SAFE_CONTRACTS.fallback.slice(2).toLowerCase()));
  assert.throws(() => passkeySafeDeployment({...key, x:'0x00'}, signer));
});

test('NFT transfer approval binds the receiving address, collection, token, Safe and nonce', () => {
  for (const id of [1,777,1_000_000,1_000_776]) assert.equal(isPasskeySafeNft(id), true);
  for (const id of [0,778,999_999,1_000_777,3.5]) assert.equal(isPasskeySafeNft(id), false);
  const hash = (safe: Address, nft: Address, id: number, to: Address, nonce: string) => passkeySafeTransfer(safe,nft,id,to,nonce).transfer.hash;
  const expected = hash(plan.address,collection,6,recipient,'0');
  assert.equal(new Set([expected, hash(signer,collection,6,recipient,'0'), hash(plan.address,signer,6,recipient,'0'),
    hash(plan.address,collection,7,recipient,'0'), hash(plan.address,collection,6,signer,'0'), hash(plan.address,collection,6,recipient,'1')]).size, 6);
  assert.throws(() => passkeySafeTransfer(plan.address,collection,6,plan.address,'0'));
  assert.throws(() => encodePasskeySafeSignature(signer,key,expected,{response:{clientDataJSON:'e30',signature:'',authenticatorData:''}}));
  const signed = assertionFor(expected);
  const encoded = encodePasskeySafeSignature(signer,key,expected,signed);
  const signature = p256.Signature.fromBytes(Buffer.from(signed.response.signature, 'base64url'), 'der');
  const highS = new p256.Signature(signature.r, p256.Point.Fn.neg(signature.s));
  assert.ok(highS.hasHighS());
  assert.equal(encodePasskeySafeSignature(signer, key, expected, {
    response: { ...signed.response, signature: Buffer.from(highS.toBytes('der')).toString('base64url') },
  }), encoded);
  const other = p256.Point.BASE.multiply(2n).toAffine();
  assert.throws(() => encodePasskeySafeSignature(signer,{x:padHex(toHex(other.x)),y:padHex(toHex(other.y))},expected,signed),/Invalid passkey signature/);
});

test('sponsorship reserves only signed attempts, recovers the exact bytes and releases a reverted claim after finality', () => {
  const {journal, storage, db} = database();
  try {
    const intent: SafeIntent = {kind:'deploy', codeHash:'a'.repeat(64), profile:PASSKEY_SAFE_PROFILE, contracts:PASSKEY_SAFE_CONTRACTS, initializer:plan.initializer, saltNonce:plan.saltNonce, claimScope:`${collection}:6`};
    const quote = {sender:recipient,fee:SAFE_MAXIMUM_FEE,balance:10n ** 18n,latest:0,pending:0};
    const admit = (who = plan.address) => journal.admit(`deploy:${who}`,who,intent,quote,5);
    assert.equal(admit(),0);
    assert.equal(admit(),0);
    assert.throws(() => journal.admit('another',signer,intent,{...quote,pending:1},5));
    const state = journal.add({op:`deploy:${plan.address}`, wallet:plan.address, signer, key, intent,
      sender:quote.sender,nonce:0,fee:quote.fee,hash:padHex('0x01'),raw:'0x0123',now:5});
    const restored = new PasskeySafeJournal(storage);
    assert.equal(restored.latest(state.op).raw,'0x0123');
    assert.equal(restored.knownSigner(key),signer);
    assert.throws(() => admit(signer),/already sponsored/);
    journal.setState(state.id,'reverting');
    assert.throws(() => admit(signer),/already sponsored/);
    journal.setState(state.id,'failed');
    assert.equal(admit(signer),1);
    assert.equal(restored.live().length,0);
  } finally {db.close();}
});

test('sponsor admission rejects duplicate pending Safe nonces, foreign sender nonces and spent budgets', () => {
  const {journal,db} = database();
  try {
    const {transfer} = passkeySafeTransfer(plan.address,collection,6,recipient,'0');
    const intent: SafeIntent = {kind:'transfer',transfer};
    const quote = {sender:recipient,fee:SAFE_MAXIMUM_FEE,balance:10n ** 18n,latest:0,pending:0};
    const insert = (i: number) => journal.add({op:`op${i}`,wallet:plan.address,signer,key,intent,sender:recipient,nonce:i,
      fee:quote.fee,raw:'0x01',hash:padHex(toHex(i+1)),now:5});
    const first = insert(0);
    assert.throws(() => journal.admit('op2',plan.address,intent,quote,5),/already pending/);
    for (const state of ['included', 'reverting'] as const) {
      journal.setState(first.id,state);
      assert.throws(() => journal.admit('other-transfer',plan.address,{kind:'transfer',transfer:{...transfer, recipient:signer}}, quote, 5),/already pending/);
    }
    journal.setState(first.id,'confirmed');
    for (let i=1; i<10; i++) journal.setState(insert(i).id,'confirmed');
    assert.throws(() => journal.admit('op11',plan.address,intent,{...quote,latest:10,pending:10},5),/budget/);
    assert.equal(journal.admit('op11',plan.address,intent,{...quote,latest:10,pending:10},86_400_006),10);
    assert.throws(() => journal.admit('op12',plan.address,intent,{...quote,latest:11,pending:11},86_400_006),/pending transactions/);
    const raw: Hex = journal.latest('op9').raw;
    assert.equal(raw,'0x01');
  } finally {db.close();}
});

test('Sepolia state creation fees fit the deployment gas limit and the existing spend ceiling', () => {
  const estimate = 1_888_988n;
  const prices = passkeySponsorFees('deploy', estimate, 17n, 999_999_983n);
  assert.equal(prices.gas, 2_266_786n);
  assert.equal(prices.maxFeePerGas, SAFE_MAXIMUM_FEE / prices.gas);
  assert.equal(prices.tip, prices.maxFeePerGas - 34n);
  assert.ok(prices.fee <= SAFE_MAXIMUM_FEE);
  assert.equal(passkeySponsorFees('deploy', estimate, 17n, 3n).tip, 100_000_000n);
  assert.throws(() => passkeySponsorFees('deploy', estimate, 1_000_000_000n, 3n), /sponsorship/);
  assert.throws(() => passkeySponsorFees('deploy', 3_000_000n, 17n, 3n), /unavailable/);
  assert.equal(passkeySponsorFees('transfer', 655_561n, 17n, 3n).gas, 1_200_000n);
  assert.throws(() => passkeySponsorFees('transfer', estimate, 17n, 3n), /unavailable/);
});

test('the recovery scheduler rotates unconfirmed attempts without releasing their Safe nonce', () => {
  const {journal, storage, db} = database();
  try {
    for (let nonce = 0; nonce < 8; nonce++) {
      const {transfer} = passkeySafeTransfer(plan.address, collection, 6, recipient, String(nonce));
      const row = journal.add({op:'nonce-'+nonce, wallet:plan.address, signer, key, intent:{kind:'transfer', transfer},
        sender:recipient,nonce,fee:1n,raw:'0x01',hash:padHex(toHex(nonce+1)),now:1});
      journal.setState(row.id, 'included');
    }
    const first = journal.live().slice(0,4);
    first.forEach((row, index) => journal.checked(row.id, 5+index));
    const restored = new PasskeySafeJournal(storage);
    assert.deepEqual(restored.live().slice(0,4).map(row => row.sender_nonce), [4,5,6,7]);
    const {transfer} = passkeySafeTransfer(plan.address, collection, 7, signer, '3');
    assert.throws(() => restored.admit('new-transfer', plan.address, {kind:'transfer',transfer},
      {sender:recipient, latest:8,pending:8,fee:1n,balance:SAFE_MAXIMUM_FEE},20),/already pending/);
  } finally { db.close(); }
});

for (const outcome of ['replacement executes', 'different Safe action', 'later Safe execution']) test(`the sponsor resolves an underpriced transaction using finalized nonce evidence (${outcome})`, async t => {
  const completed = outcome === 'replacement executes';
  const { loadCloudflareWorkersModule } = await import('./cloudflareWorkersTestLoader.js');
  const { PasskeySafeSponsorObject } = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {privateKeyToAccount} = await import('viem/accounts');
  const {encodeFunctionData, keccak256, TransactionReceiptNotFoundError} = await import('viem');
  const {journal, storage, db} = database();
  try {
    const account = privateKeyToAccount(padHex('0x12'));
    const {transfer, args} = passkeySafeTransfer(plan.address, collection, 6, recipient, '0');
    const raw = await account.signTransaction({type:'eip1559', chainId:11155111, to:plan.address, gas:900_000n,
      maxFeePerGas:20n, maxPriorityFeePerGas:3n, value:0n, nonce:0,
      data:encodeFunctionData({abi:passkeySafeAbi,functionName:'execTransaction',args:[...args,'0x12']})});
    const hash = keccak256(raw);
    const op = 'transfer:'+plan.address.toLowerCase()+':'+transfer.hash;
    journal.add({op, signer, key, intent:{kind:'transfer',transfer}, wallet:plan.address, sender:account.address,
      nonce:0, fee:18_000_000n, hash, raw, now:Date.now()});
    const occupying = padHex('0x9341');
    const blockHash = padHex('0x07');
    let finalized = 40, paid = 100n;
    const at = 100_000;
    const hashes = [...Array.from({length:29}, (_, i) => padHex(toHex(100 + i))), occupying];
    const inspected: string[] = [];
    let sends = 0;
    const externalHash = padHex('0x3541');
    const safeBlock = 150_115;
    const chain = {broadcast: async() => { sends++; },
      approvalNonceAt:async (address: Address, block:bigint) => {
        assert.equal(address,plan.address); return block>=safeBlock ? 1n : 0n;
      },
      approvalExecution:async (observed:typeof transfer, block:bigint) => {
        assert.deepEqual(observed,transfer); assert.equal(block,BigInt(safeBlock));
        return {hash:outcome === 'later Safe execution' ? externalHash : null, blockHash:padHex('0x22')};
      }, client: {
      getTransactionCount: async({blockNumber}: {blockNumber:bigint}) => blockNumber >= at ? 1 : 0,
      getTransactionReceipt: async({hash:request}: {hash:Hex}) => {
        if (request !== occupying) throw new TransactionReceiptNotFoundError({hash:request});
        const logs = completed ? [
          {address:collection, topics:[keccak256(toHex('Transfer(address,address,uint256)')),padHex(plan.address),padHex(recipient),padHex(toHex(6))]},
          {address:plan.address, topics:[keccak256(toHex('ExecutionSuccess(bytes32,uint256)')),transfer.hash], data:padHex('0x00')},
        ] : [];
        return {transactionHash:occupying, blockHash, blockNumber:BigInt(at), from:account.address,
          to:completed ? plan.address : account.address, status:'success', logs};
      },
      getBlock: async({blockNumber, blockTag, includeTransactions}: {blockNumber?:bigint;blockTag?:string;includeTransactions:boolean}) => {
        assert.equal(includeTransactions,false);
        return { number:blockNumber ?? BigInt(finalized), hash:blockHash, baseFeePerGas:blockTag==='latest' ? paid : 0n,
          transactions:blockNumber === BigInt(at) ? hashes : [] };
      },
      getTransaction: async ({hash: request}: {hash:Hex}) => {
        inspected.push(request);
        return {hash:request, from:request === occupying ? account.address : signer, nonce:0, blockHash, blockNumber:BigInt(at),
          transactionIndex:hashes.indexOf(request)};
      },
    }};
    const ctx = {id:objectId,storage:{sql:storage, getAlarm:async()=>1, setAlarm:async()=>{}}, blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
    const newActor = () => new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState, scopeEnv);
    let actor = newActor();
    Object.assign(actor,{chain:()=>chain});
    const warnings = t.mock.method(console,'warn',()=>{});
    await actor.alarm();
    assert.equal(sends,0);
    const waiting = await actor.transferStatus({wallet:key,hash:transfer.hash});
    assert.equal(waiting?.status,'recovery-required');
    assert.match(waiting!.error!,/base fee/);
    assert.equal(warnings.mock.callCount(),1);
    assert.equal(journal.latest(op).search_low,40);
    paid=1n;
    await actor.alarm();
    assert.equal(sends,1);
    assert.equal((await actor.transferStatus({wallet:key,hash:transfer.hash}))?.status,'pending');
    finalized=150_000;
    for (let count = 0; count < 6; count++) {
      actor = newActor();
      Object.assign(actor,{chain:()=>chain});
      await actor.alarm();
    }
    const settled = await actor.transferStatus({wallet:key,hash:transfer.hash});
    assert.equal(settled?.status, completed ? 'confirmed' : 'recovery-required');
    assert.equal(settled?.transactionHash,occupying);
    if (completed) assert.equal(settled?.error, undefined);
    else {
      assert.equal(settled?.approvalOutstanding,true);
      assert.deepEqual(journal.transferReview(transfer).approvals.map(approval => ({...approval})),[{hash:transfer.hash,collection,tokenId:6,recipient,nonce:'0'}]);
      journal.checkedApproval(journal.latest(op),0);
      await actor.alarm();
      assert.equal(journal.latest(op).approval_low,150_001);
      finalized=160_000;
      for (let count=0; count<4 && journal.nextApprovalCheck()!==null; count++) {
        journal.checkedApproval(journal.latest(op),0);
        actor=newActor();
        Object.assign(actor,{chain:()=>chain});
        await actor.alarm();
      }
      const result = await actor.transferStatus({wallet:key,hash:transfer.hash});
      assert.equal(result?.status,outcome === 'later Safe execution' ? 'confirmed' : 'failed');
      assert.equal(result?.safeNonceConsumed,outcome === 'different Safe action' ? true : undefined);
      assert.equal(result?.transactionHash,outcome === 'later Safe execution' ? externalHash : occupying);
      assert.deepEqual(journal.transferReview(transfer).approvals,[]);
      assert.equal(journal.nextApprovalCheck(),null);
    }
    assert.equal(journal.latest(op).tx_hash,hash);
    assert.deepEqual(inspected,hashes);
    assert.equal(journal.haveLive(),false);
    assert.equal(sends,1);
  } finally { db.close(); }
});

test('historical collection approvals verify the original claim for the exact holder, card and deployment', async () => {
  const {createPasskeySafeChain} = await import('../src/passkeySafeChain.js');
  const old = getAddress('0xdededededededededededededededededededede');
  let finalized = 0;
  let claimedBy = plan.address;
  let currentId = 'claim-one';
  let proofCalls = 0;
  const env = {ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS:collection, ETHEREUM_TAROT_SEPOLIA_ENABLED:'true',
    OPS_DB:{prepare(){return {bind:(network:string,nft:string, wallet:string, cardId:number)=>({first:async() =>
      network==='eip155:11155111' && nft===old.toLowerCase() && wallet===plan.address.toLowerCase() && cardId===6 ? {request_id:'claim-one',finalized} : null})};}},
    TAROT_CLAIM_RELAYER:{getByName:()=>({status:async(input:{contractAddress:string;requestId:string;tokenId:number})=>{
      proofCalls++;
      assert.equal(input.contractAddress,old.toLowerCase());
      assert.equal(input.requestId,'claim-one');
      assert.equal(input.tokenId,6);
      return {state:'confirmed',recipient:claimedBy,requestId:currentId};
    }})},
  } as unknown as Env;
  const chain = createPasskeySafeChain(env);
  assert.equal(chain.collection(),collection);
  assert.equal(chain.collection(old),old);
  await chain.requireClaim(plan.address, old, 1_000_005);
  await assert.rejects(chain.requireClaim(plan.address, collection, 6), /not a recorded NFC claim/);
  await assert.rejects(chain.requireClaim(recipient, old, 6), /not a recorded NFC claim/);
  claimedBy=recipient;
  await assert.rejects(chain.requireClaim(plan.address, old, 6), /not a recorded NFC claim/);
  claimedBy=plan.address; currentId='other-claim';
  await assert.rejects(chain.requireClaim(plan.address, old, 6), /not a recorded NFC claim/);
  finalized=1;
  await chain.requireClaim(plan.address, old, 6);
  assert.equal(proofCalls,3);
});

for (const executed of [false,true]) test('finalized Safe evidence settles the holder while the sponsor nonce is reserved, execution='+executed, async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {privateKeyToAccount} = await import('viem/accounts');
  const {encodeFunctionData,keccak256,TransactionReceiptNotFoundError} = await import('viem');
  const {journal,storage,db}=database();
  t.after(()=>db.close());
  const eoa=privateKeyToAccount(padHex('0x12'));
  const {transfer,args}=passkeySafeTransfer(plan.address,collection,6,recipient,'0',crypto.randomUUID());
  const raw=await eoa.signTransaction({type:'eip1559',chainId:11155111,to:plan.address,gas:900_000n,
    maxFeePerGas:20n,maxPriorityFeePerGas:3n,nonce:0,data:encodeFunctionData({abi:passkeySafeAbi,functionName:'execTransaction',args:[...args,'0x12']})});
  const hash=keccak256(raw), externalHash=padHex('0x9f'), blockHash=padHex('0x11');
  const row=journal.add({op:'transfer:'+plan.address.toLowerCase()+':'+transfer.hash,wallet:plan.address,signer,key,intent:{kind:'transfer',transfer},
    sender:eoa.address,nonce:0,fee:18_000_000n,hash,raw,now:Date.now()-62_000,searchFrom:10});
  let spent=false, broadcasts=0;
  const chain={approvalNonceAt:async(_wallet:Address,block:bigint)=>block>=11n ? 1n : 0n,
    approvalExecution:async()=>({hash:executed ? externalHash : null,blockHash}),
    broadcast:async()=>{broadcasts++;},
    client:{getBlock:async()=>({number:12n,hash:blockHash,baseFeePerGas:100n}),getTransactionCount:async()=>0,
      getTransactionReceipt:async()=>{
        if (!spent) throw new TransactionReceiptNotFoundError({hash});
        return {transactionHash:hash,from:eoa.address,to:plan.address,blockHash,blockNumber:12n,status:'reverted',logs:[]};
      }}};
  const ctx={id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
  const open=()=>{const actor=new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv); Object.assign(actor,{chain:()=>chain});return actor;};
  t.mock.method(console,'warn',()=>{});
  let actor=open();
  await actor.alarm();
  const status=()=>actor.transferStatus({wallet:key,hash:transfer.hash});
  const first=await status();
  assert.equal(first?.status,executed ? 'confirmed' : 'failed');
  assert.equal(first?.safeNonceConsumed,executed ? undefined : true);
  assert.equal(first?.transactionHash,executed ? externalHash : null);
  assert.equal(journal.live()[0].id,row.id);
  actor=open(); await actor.alarm();
  assert.equal(broadcasts,0);
  assert.equal(journal.latest(row.op).state,'signed');
  spent=true; await actor.alarm();
  assert.equal(journal.haveLive(),false);
  assert.equal((await status())?.transactionHash,executed ? externalHash : hash);
});

test('retained historical approvals require acknowledgement and can be admitted once under their own hash', async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db}=database();
  t.after(()=>db.close());
  const id=crypto.randomUUID(), transfer=passkeySafeTransfer(plan.address,collection,6,recipient,'0',id).transfer;
  let estimates=0, latestNonce='1';
  const env={...scopeEnv,OPS_DB:{prepare:()=>({bind:()=>({all:async()=>({results:[{intent_id:id,safe_nonce:'0',collection,token_id:6,recipient,digest_version:2,safe_hash:transfer.hash}]})})})}} as unknown as Env;
  const chain={deployment:async()=>plan,collection:()=>collection,requireClaim:async()=>{},
    prepareTransfer:async(_plan:unknown,tokenId:number,to:string,_collection:Address,intentId:string)=>passkeySafeTransfer(plan.address,collection,tokenId,to,latestNonce,intentId),
    quote:async()=>{estimates++;return {sender:recipient,latest:0,pending:0,balance:1000n,fee:1n,searchFrom:10,sign:async()=>'0x0102'};},
    broadcast:async()=>{}};
  const ctx={id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
  const actor=new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,env);
  Object.assign(actor,{chain:()=>chain});
  await assert.rejects(actor.prepareSequencedTransfer({wallet:key,collection,tokenId:6,recipient:signer,intentId:crypto.randomUUID()}), /earlier transfer to settle/);
  latestNonce='0';
  const other=await actor.prepareSequencedTransfer({wallet:key,collection,tokenId:6,recipient:signer,intentId:crypto.randomUUID()});
  assert.deepEqual(other.outstandingApprovals?.map(row=>row.hash),[transfer.hash]);
  const old=await actor.observeHistoricalApproval({wallet:key,transfer});
  assert.equal(old.approvalOutstanding,true);
  assert.equal(old.transactionHash,null);
  const query={wallet:key,hash:transfer.hash,deadlineMs:Date.now()-1};
  assert.deepEqual(await actor.transferStatus(query),old);
  assert.equal(journal.haveLive(),false);
  const submit={wallet:key,intentId:id,collection,tokenId:6,recipient,nonce:'0',assertion:assertionFor(transfer.hash),deadlineMs:Date.now()+300_000};
  assert.deepEqual(await actor.submitTransfer({...submit,deadlineMs:Date.now()-1}),old);
  const result=await actor.submitTransfer(submit);
  assert.equal(result.status,'pending');
  assert.equal(estimates,1);
  assert.deepEqual(await actor.observeHistoricalApproval({wallet:key,transfer}),result);
  assert.deepEqual(await actor.transferStatus(query),result);
  assert.equal(journal.historical(key,transfer.hash),undefined);
});

test('a historical approval can reach finality without a sponsored transaction', async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db}=database();
  t.after(()=>db.close());
  const transfer=passkeySafeTransfer(plan.address,collection,6,recipient,'0').transfer;
  const hash=padHex('0x44'), blockHash=padHex('0x21');
  const ctx={id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
  const open=()=>{
    const actor=new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv);
    Object.assign(actor,{chain:()=>({deployment:async()=>plan,client:{getBlock:async()=>({number:32n})},
      approvalNonceAt:async(_address:Address,n:bigint)=>n>=17n ? 1n : 0n,
      approvalExecution:async(_transfer: unknown, n:bigint)=>{assert.equal(n,17n);return {hash,blockHash};}})});
    return actor;
  };
  await open().observeHistoricalApproval({wallet:key,transfer});
  await open().alarm();
  assert.deepEqual(await open().transferStatus({wallet:key,hash:transfer.hash,deadlineMs:0}),
    {hash:transfer.hash,status:'confirmed',transactionHash:hash});
  assert.equal(journal.nextApprovalCheck(),null);
  assert.equal(journal.haveLive(),false);
});

test('an observation that finishes after promotion cannot update a different approval with a reused row ID', t => {
  const {journal,db}=database();
  t.after(()=>db.close());
  const first = passkeySafeTransfer(plan.address,collection,6,recipient,'0',crypto.randomUUID()).transfer;
  const next = passkeySafeTransfer(plan.address,collection,7,recipient,'0',crypto.randomUUID()).transfer;
  assert.equal(journal.recordHistorical(key,first),true);
  const stale = journal.historical(key,first.hash);
  journal.approvalSearch(stale,3,15);
  const admitted = journal.add({op:transferOp(plan.address,first.hash),wallet:plan.address,signer,key,
    intent:{kind:'transfer',transfer:first},sender:recipient,nonce:0,fee:1n,raw:'0x01',hash:padHex('0x45'),now:10});
  assert.equal(journal.recordHistorical(key,first),false);
  assert.equal(journal.historical(key,first.hash),undefined);
  assert.equal(journal.recordHistorical(key,next),true);
  const reused = journal.historical(key,next.hash);
  assert.equal(reused.id,stale.id);
  journal.checkedApproval(stale,500);
  journal.approvalSearch(stale,20,40);
  journal.resolveApproval(stale,padHex('0x30'),padHex('0x31'),30);
  assert.deepEqual(journal.historical(key,next.hash),reused);
  assert.equal(journal.latest(admitted.op).approval_low,3);
  assert.equal(journal.latest(admitted.op).approval_high,15);
  assert.equal(journal.latest(admitted.op).approval_consumed,0);
  journal.resolveApproval(admitted,padHex('0x32'),padHex('0x33'),32);
  journal.resolveApproval(admitted,null,padHex('0x34'),34);
  assert.equal(journal.latest(admitted.op).approval_tx_hash,padHex('0x32'));
});

test('an outstanding approval discovered during quoting needs fresh holder acknowledgement', async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db} = database();
  t.after(() => db.close());
  const old = passkeySafeTransfer(plan.address,collection,6,recipient,'0',crypto.randomUUID()).transfer;
  const previous = journal.add({op:'transfer:'+plan.address.toLowerCase()+':'+old.hash, wallet:plan.address, signer,key,
    intent:{kind:'transfer',transfer:old},sender:recipient,nonce:0,fee:1n,raw:'0x01',hash:padHex('0x42'),now:Date.now()});
  const ctx = {id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
  const actor = new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv);
  let signed = 0;
  Object.assign(actor,{chain:()=>({collection:()=>collection, requireClaim:async()=>{},
    prepareTransfer:async (_plan:unknown,tokenId:number,to:string,_nft:Address,id:string)=>passkeySafeTransfer(plan.address,collection,tokenId,to,'0',id),
    quote:async()=>{journal.setState(previous.id,'failed',padHex('0x99'),12);
      return {sender:recipient,latest:1,pending:1,balance:1000n,fee:1n,searchFrom:10,sign:async()=>{signed++;return '0x0102';}};},
    broadcast:async()=>{},
  })});
  const submit = async (id:string, reviewDigest?: string) => {
    const transfer = passkeySafeTransfer(plan.address,collection,6,signer,'0',id).transfer;
    const assertion = assertionFor(transfer.hash);
    return actor.submitTransfer({wallet:key,collection,tokenId:6,recipient:signer,nonce:'0',intentId:id,deadlineMs:Date.now()+300_000,assertion,reviewDigest});
  };
  const rejectedId = crypto.randomUUID();
  const first = await submit(rejectedId);
  assert.equal(first.status,'failed');
  assert.equal(first.transactionHash,null);
  assert.equal(signed,0);
  assert.deepEqual(await actor.transferStatus({wallet:key,hash:first.hash}),first);
  const nextId = crypto.randomUUID();
  const prepared = await actor.prepareSequencedTransfer({wallet:key,collection,tokenId:6,recipient:signer,intentId:nextId});
  assert.deepEqual(prepared.outstandingApprovals?.map(row=>row.hash),[old.hash]);
  const mismatch = await submit(crypto.randomUUID(),passkeyApprovalDigest(plan.address,'1',[old.hash])!);
  assert.equal(mismatch.status,'failed');
  assert.equal(signed,0);
  const next = await submit(nextId,passkeyApprovalDigest(plan.address,'0',[old.hash])!);
  assert.equal(next.status,'pending');
  assert.equal(signed,1);
});

test('a slow alarm leaves concurrent wallet admission available', {timeout:2000}, async () => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db} = database();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<never>();
  try {
    const claim = {contractAddress:collection, tokenId:6, codeHash:'1'.repeat(64)};
    const op = 'deploy:'+plan.address.toLowerCase();
    journal.add({op,wallet:plan.address,signer,key,intent:{kind:'deploy',claimScope:collection+':6',codeHash:claim.codeHash,
      contracts:PASSKEY_SAFE_CONTRACTS,profile:PASSKEY_SAFE_PROFILE,initializer:plan.initializer,saltNonce:'0'},
      sender:recipient,nonce:0,fee:1n,raw:'0xab',hash:padHex('0x01'),now:Date.now()});
    const ctx = {id:objectId,storage:{sql:storage,getAlarm:async()=>1,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
    const actor = new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv);
    let deployed = false;
    Object.assign(actor,{chain:()=>({deployed:async()=>deployed, client:{getBlock:async()=>{entered.resolve();return release.promise;}}})});
    const alarm = actor.alarm();
    await entered.promise;
    const result = await actor.ensureWallet({wallet:key,claim});
    assert.equal(result.status,'pending');
    deployed = true;
    const ready = await actor.ensureWallet({wallet:key,claim});
    assert.equal(ready.status,'ready');
    assert.equal(ready.transactionHash,null);
    assert.equal(journal.live().length,1);
    release.reject(new Error('test RPC timeout'));
    await assert.rejects(alarm,/test RPC timeout/);
  } finally {db.close();}
});

test('each prepared transfer signs its own UUID and the ERC721 receives the original three arguments', () => {
  const firstId = crypto.randomUUID(), secondId = crypto.randomUUID();
  const legacy = passkeySafeTransfer(plan.address, collection, 6, recipient, '2');
  const first = passkeySafeTransfer(plan.address, collection, 6, recipient, '2', firstId);
  const second = passkeySafeTransfer(plan.address, collection, 6, recipient, '2', secondId);
  assert.equal(new Set([legacy.transfer.hash, first.transfer.hash, second.transfer.hash]).size, 3);
  assert.equal(first.args[2].length, legacy.args[2].length + 64);
  assert.equal(first.args[2].slice(0,-64), legacy.args[2]);
  const call = decodeFunctionData({abi:passkeySafeAbi,data:first.args[2]});
  assert.equal(call.functionName,'safeTransferFrom');
  assert.deepEqual(call.args,[plan.address,recipient,6n]);
  assert.throws(() => passkeySafeTransfer(plan.address, collection, 6, recipient, '2','not-a-uuid'));
  const {journal,db} = database();
  try {
    const old = journal.add({op:'legacy', wallet:plan.address, signer, key, intent:{kind:'transfer',transfer:legacy.transfer},
      sender:recipient,nonce:0,fee:1n,raw:'0x01',hash:padHex('0x11'),now:1});
    journal.setState(old.id,'failed',padHex('0xaf'),1);
    assert.throws(() => journal.requireUnfailed(first.transfer), /failed onchain/);
    assert.doesNotThrow(() => journal.requireUnfailed(passkeySafeTransfer(plan.address, collection, 6, recipient, '3', firstId).transfer));
  } finally { db.close(); }
});

test('same-recipient recovery requires an unrelated finalized winner and a fresh review before signing', async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {EthereumApiError} = await import('../src/ethereumError.js');
  const {journal,storage,db}=database();
  t.after(()=>db.close());
  const previous = passkeySafeTransfer(plan.address,collection,6,recipient,'0',crypto.randomUUID()).transfer;
  const original = padHex('0x10'), winner = padHex('0x11'), blockHash = padHex('0x12');
  const old = journal.add({op:transferOp(plan.address,previous.hash),wallet:plan.address,signer,key,intent:{kind:'transfer',transfer:previous},
    sender:recipient,nonce:0,fee:1n,raw:'0x01',hash:original,now:Date.now()});
  journal.setState(old.id,'failed',blockHash,12,'Another finalized transaction used the sponsor nonce.',winner);
  let finalized = 11n, reverted = true, relevantLog = false, owned = true, balance = 0n, signatures = 0;
  const ctx={id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
  const actor=new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv);
  Object.assign(actor,{chain:()=>({
    collection:()=>collection,requireClaim:async()=>{},currentNonce:async()=>0n,
    prepareTransfer:async (_plan:unknown,tokenId:number,to:string,_collection:Address,id:string)=>{
      if (!owned) throw new EthereumApiError('failed-precondition','The passkey wallet does not own this NFT.');
      return passkeySafeTransfer(plan.address,collection,tokenId,to,'0',id);
    },
    client:{
      getBlock:async({blockTag}:{blockTag?:string})=>({number:blockTag==='finalized' ? finalized : 12n,hash:blockHash,transactions:[winner]}),
      getTransaction:async()=>({hash:winner,blockHash,blockNumber:12n,nonce:0,transactionIndex:0,from:recipient,to:recipient}),
      getTransactionReceipt:async()=>({transactionHash:winner,blockHash,blockNumber:12n,transactionIndex:0,from:recipient,to:recipient,
        status:reverted ? 'reverted' : 'success',logs:relevantLog ? [{address:collection}] : []}),
    },
    quote:async()=>({sender:recipient,latest:1,pending:1,fee:1n,balance,searchFrom:12,sign:async()=>{signatures++;return '0x0102';}}),
    broadcast:async()=>{},
  })});
  const prepare = () => actor.prepareSequencedTransfer({wallet:key,collection,tokenId:6,recipient,intentId:crypto.randomUUID()});
  const submit = (transfer:typeof previous, sequenceReviewDigest?:string) => actor.submitSequencedTransfer({
    wallet:key,collection,tokenId:6,recipient,nonce:'0',intentId:transfer.intentId,deadlineMs:Date.now()+300_000,
    assertion:assertionFor(transfer.hash),sequenceReviewDigest,
  });
  await assert.rejects(prepare(), {code:'unavailable'});
  finalized=12n;
  await assert.rejects(prepare(), /failed onchain/);
  reverted=false; relevantLog=true;
  await assert.rejects(prepare(), /failed onchain/);
  relevantLog=false;
  const retry = await prepare();
  assert.notEqual(retry.hash,previous.hash);
  assert.deepEqual(retry.outstandingApprovals?.map(a=>a.hash),[previous.hash]);
  assert.equal((await submit(previous)).approvalOutstanding,true);
  balance=5n;
  assert.equal((await submit(retry)).status,'failed');
  const badReview = await prepare();
  assert.equal((await submit(badReview,padHex('0xfe'))).status,'failed');
  const fresh = await prepare();
  const digest = passkeySequenceReviewDigest(plan.address,'0',fresh.outstandingApprovals!)!;
  owned=false;
  await assert.rejects(submit(fresh,digest), /does not own this NFT/);
  owned=true; balance=0n;
  await assert.rejects(submit(fresh,digest), {code:'resource-exhausted'});
  assert.equal(signatures,0);
  balance=5n;
  const final = await prepare();
  assert.equal((await submit(final,digest)).status,'pending');
  assert.equal(signatures,1);
});

test('a Safe created outside the sponsor remains pending until its owner configuration is final', async () => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {storage,db} = database();
  try {
    let final = false;
    const ctx = {id:objectId,storage:{sql:storage}};
    const actor = new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv);
    Object.assign(actor, {chain:() => ({deployment:async()=>plan, deployed:async()=>final,
      client:{getCode:async({blockTag}: {blockTag:string}) => {assert.equal(blockTag,'latest');return '0xff';}}})});
    const claim = {contractAddress:collection,tokenId:6,codeHash:'f'.repeat(64)};
    assert.equal((await actor.ensureWallet({wallet:key,claim})).status,'pending');
    final = true;
    assert.equal((await actor.ensureWallet({wallet:key,claim})).status,'ready');
  } finally {db.close();}
});

test('quote derives spendable balance and mined nonce from the same verified block and seeds recovery at finality', async () => {
  const {createPasskeySafeChain} = await import('../src/passkeySafeChain.js');
  const env = {ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS:collection,ETHEREUM_SEPOLIA_PASSKEYS_ENABLED:'true',
    PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET:padHex('0x12')} as Env;
  const chain = createPasskeySafeChain(env);
  let reorg = false;
  Object.assign(chain.client,{
    estimateGas:async()=>50_000n, getFeeHistory:async()=>({reward:[[1n]],baseFeePerGas:[10n]}),
    getBlock:async({blockTag,blockNumber}:{blockTag?:string;blockNumber?:bigint}) => {
      const number = blockNumber ?? (blockTag === 'latest' ? 16n : 12n);
      return {number,hash:padHex(toHex(reorg && blockNumber === 16n ? 17n : number))};
    },
    getBalance:async({blockHash,requireCanonical}:{blockHash:Hex;requireCanonical:boolean})=>{
      assert.equal(blockHash,padHex(toHex(16n))); assert.equal(requireCanonical,true); return SAFE_MAXIMUM_FEE;},
    getTransactionCount:async({blockHash,blockTag,requireCanonical}:{blockHash?:Hex;blockTag?:string;requireCanonical?:boolean})=>{
      if (blockTag) {assert.equal(blockTag,'pending');return 8;}
      assert.equal(requireCanonical,true); assert.ok(blockHash === padHex(toHex(12n)) || blockHash === padHex(toHex(16n)));
      return blockHash === padHex(toHex(12n)) ? 2 : 7;
    },
  });
  const quote = () => chain.quote({kind:'deploy',call:{to:recipient,data:'0x'}});
  const result = await quote();
  assert.equal(result.latest,7); assert.equal(result.pending,8); assert.equal(result.searchFrom,12);
  reorg = true;
  await assert.rejects(quote(),/unavailable/);
});

for (const admitted of [false,true]) test(`expiry and transfer status agree with durable admission (admitted=${admitted})`, async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db} = database();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const now = 1_800_000_000_000;
  t.mock.timers.enable({apis:['Date'],now});
  const intentId = crypto.randomUUID();
  const {transfer} = passkeySafeTransfer(plan.address,collection,6,recipient,'0',intentId);
  try {
    const ctx = {id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{} }};
    const actor = new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv);
    const raw = '0x0102';
    let broadcasts = 0;
    Object.assign(actor, {chain:()=>({deployment:async()=>plan,collection:()=>collection,requireClaim:async()=>{},
      prepareTransfer:async()=>({transfer}), quote:async()=>({sender:recipient,latest:0,pending:0,balance:1000n,fee:1n,
        searchFrom:42,sign:async()=>{if (!admitted) {entered.resolve();await release.promise;}return raw;}}),
      broadcast:async()=>{broadcasts++; if (admitted) {entered.resolve();await release.promise;}},
    })});
    const assertion = assertionFor(transfer.hash);
    const deadlineMs = now + 10;
    const submit = actor.submitTransfer({wallet:key,collection,tokenId:6,recipient,nonce:'0',intentId,deadlineMs,assertion});
    await entered.promise;
    t.mock.timers.tick(20);
    const query = {wallet:key,hash:transfer.hash,deadlineMs};
    const observed = actor.transferStatus(query);
    release.resolve();
    const [submission, status] = await Promise.all([submit, observed]);
    assert.equal(submission.status, admitted ? 'pending' : 'failed');
    assert.deepEqual(status,submission);
    assert.equal(broadcasts,admitted ? 1 : 0);
    assert.equal(journal.haveLive(),admitted);
    if (admitted) assert.equal(journal.live()[0].search_low,42);
    assert.equal((await actor.transferStatus(query))?.status,submission.status);
  } finally {db.close();}
});

test('only a previously persisted and unexpired approval can finish an untagged legacy transfer', async () => {
  const {readFileSync} = await import('node:fs');
  const {d1Database} = await import('./commerceD1Harness.js');
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db} = database();
  try {
    const now = Date.now(), deadlineMs = now+60_000, id = crypto.randomUUID();
    const {transfer} = passkeySafeTransfer(plan.address,collection,6,recipient,'0');
    const assertion = assertionFor(transfer.hash);
    const ctx = {id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{} }};
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0024_passkey_wallets.sql','utf8'));
    db.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run('holder',now);
    db.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,?,?,?,?)').run('credential','holder','cose',key.x,key.y,0,now);
    db.prepare('INSERT INTO passkey_wallets (user_id,network,address,deployment_profile,signing_credential_id) VALUES (?,?,?,?,?)')
      .run('holder','eip155:11155111',plan.address.toLowerCase(),PASSKEY_SAFE_PROFILE,'credential');
    db.prepare(`INSERT INTO passkey_transfer_intents
      (intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,authorization,deadline_ms,expires_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,'holder','eip155:11155111',collection.toLowerCase(),6,recipient.toLowerCase(),'0',transfer.hash,JSON.stringify(assertion),deadlineMs,deadlineMs+1000);
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0026_passkey_recovery.sql','utf8'));
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0029_recheck_passkey_transfer_failures.sql','utf8'));
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0030_passkey_private_preflight.sql','utf8'));
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0031_passkey_historical_refusals.sql','utf8'));
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0032_keep_historical_passkey_authorization.sql','utf8'));
    db.exec(readFileSync('cloud/workers/api/ops-migrations/0033_passkey_historical_admission.sql','utf8'));
    const actor = new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,{...scopeEnv,OPS_DB:d1Database(db)});
    let sends = 0;
    Object.assign(actor,{chain:()=>({deployment:async()=>plan, collection:()=>collection,requireClaim:async()=>{},prepareTransfer:async()=>({transfer}),
      quote:async()=>({sender:recipient,fee:1n,balance:1000n,latest:0,pending:0,searchFrom:1,sign:async()=>'0x01'}),
      broadcast:async()=>{sends++;}})});
    const input = {wallet:key,collection,tokenId:6,recipient,nonce:'0',deadlineMs,assertion,legacyOperationId:id};
    assert.equal((await actor.submitTransfer({...input,legacyOperationId:crypto.randomUUID()})).approvalOutstanding,true);
    assert.equal((await actor.submitTransfer({...input,assertion:{response:{...assertion.response,signature:'invalid'}}})).approvalOutstanding,true);
    assert.equal((await actor.submitTransfer({...input,deadlineMs:now-1})).approvalOutstanding,true);
    assert.equal(journal.haveLive(),false);
    assert.equal(sends,0);
    const accepted = await actor.submitTransfer(input);
    assert.equal(accepted.status,'pending');
    assert.equal((await actor.submitTransfer({...input,deadlineMs:undefined,legacyOperationId:undefined})).transactionHash,accepted.transactionHash);
    assert.equal(sends,1);
  } finally {db.close();}
});

test('receipt reconciliation runs while approval admission is queued and an expired alarm cannot sign later', {timeout:3_000}, async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db} = database();
  const slow = Promise.withResolvers<void>();
  const busy = Promise.withResolvers<void>();
  const approvalRead = Promise.withResolvers<void>();
  const receiptRead = Promise.withResolvers<void>();
  const budget = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 15_000 ? budget.signal : timeout(ms));
  const now = Date.now(), deadline = now + 120_000, id = crypto.randomUUID();
  const claim = {contractAddress:collection,tokenId:6,codeHash:'1'.repeat(64)};
  const op = 'deploy:'+plan.address.toLowerCase();
  const hash=padHex('0x10'), blockHash=padHex('0xab');
  const transfer=passkeySafeTransfer(plan.address,collection,6,recipient,'0',id).transfer;
  try {
    const row = journal.add({op,wallet:plan.address,signer,key,intent:{kind:'deploy',claimScope:collection+':6',codeHash:claim.codeHash,
      contracts:PASSKEY_SAFE_CONTRACTS,profile:PASSKEY_SAFE_PROFILE,initializer:plan.initializer,saltNonce:'0'},
      sender:recipient,nonce:0,fee:1n,raw:'0x01',hash,now});
    journal.setState(row.id,'included',blockHash,8);
    journal.watchApproval(id,transfer.hash,deadline,now);
    const ops = {prepare: () => ({bind: () => ({first: async () => {
      approvalRead.resolve();
      return {intent_id:id,digest_version:2,authorization:'{}',deadline_ms:deadline,collection,token_id:6,recipient,safe_nonce:'0',...key};
    }})})};
    const ctx={id:objectId,storage:{sql:storage,getAlarm:async()=>now,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
    const actor = new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,{...scopeEnv,OPS_DB:ops} as unknown as Env);
    let transferChecks=0;
    Object.assign(actor,{chain:()=>({
      deployment:async()=>{busy.resolve();await slow.promise;return plan;},deployed:async()=>true,
      requireClaim:async()=>{transferChecks++;},collection:()=>collection,
      client:{getBlock:async()=>({number:8n,hash:blockHash}),
        getTransactionReceipt:async()=>{receiptRead.resolve();return {transactionHash:hash,blockNumber:8n,blockHash};}},
    })});
    const foreground = actor.ensureWallet({wallet:{...key,x:padHex('0xa1')},claim});
    await busy.promise;
    const alarm = actor.alarm();
    await Promise.all([approvalRead.promise,receiptRead.promise]);
    budget.abort();
    await alarm;
    assert.equal(journal.latest(op).state,'confirmed');
    assert.equal(transferChecks,0);
    slow.resolve();
    assert.equal((await foreground).status,'ready');
    assert.equal(await actor.transferStatus({wallet:key,hash:transfer.hash,deadlineMs:deadline}),null);
    assert.equal(transferChecks,0);
    assert.equal(journal.live().length,0);
  } finally { slow.resolve(); db.close(); }
});

for (const exhausted of ['local wallet count', 'quoted fees'] as const) {
  test('approval retries share a durable capacity hold for '+exhausted, async t => {
    const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
    const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
    const {EthereumApiError} = await import('../src/ethereumError.js');
    const {journal,storage,db} = database();
    const now=1_800_000_000_000, id=crypto.randomUUID();
    const consumed = exhausted === 'local wallet count' ? 12 : 0;
    const delay = consumed ? 5_001 : 60_000;
    const deadlineMs = now + (consumed ? 20_000 : 180_000);
    t.mock.timers.enable({apis:['Date'],now});
    const {transfer,args} = passkeySafeTransfer(plan.address,collection,6,recipient,'0',id);
    const assertion = assertionFor(transfer.hash);
    const input = {wallet:key,tokenId:6,recipient,collection,intentId:id,deadlineMs,nonce:'0',assertion};
    try {
      for (let nonce=0; nonce<consumed; nonce++) {
        const row=journal.add({op:'past'+nonce,wallet:plan.address,signer,key,intent:{kind:'transfer',transfer},sender:recipient,
          nonce,fee:1n,raw:'0x01',hash:padHex(toHex(nonce+1)),now:now-86_400_000+5_000});
        journal.setState(row.id,'confirmed');
      }
      let reads=0, checks=0, quotes=0, sends=0, deployments=0;
      const ops={batch:async()=>[{results:[]},{results:[{terminal_result:null}]}],prepare:()=>({bind:()=>({first:async()=>{
        reads++;
        return {intent_id:id,digest_version:2,safe_hash:transfer.hash,authorization:JSON.stringify(assertion),deadline_ms:deadlineMs,
          collection,token_id:6,recipient,safe_nonce:'0',...key};
      },all:async()=>({results:[]}),run:async()=>({meta:{changes:1}})})})};
      let scheduled: number | null=null;
      const ctx={id:objectId,storage:{sql:storage,getAlarm:async()=>scheduled,setAlarm:async(at:number)=>{scheduled=at;}},
        blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
      const chain={
        deployment:async()=>{deployments++;return plan;},collection:()=>collection,requireClaim:async()=>{checks++;},
        prepareTransfer:async()=>({transfer,args}),quote:async()=>{
          quotes++;
          if (Date.now()<now+delay) throw new EthereumApiError('resource-exhausted','Wallet sponsorship is temporarily unavailable.');
          return {sender:recipient,latest:consumed,pending:consumed,fee:1n,balance:1000n,searchFrom:0,sign:async()=>'0x0102'};
        },broadcast:async()=>{sends++;},
      };
      const open = () => {
        const actor=new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,{...scopeEnv,OPS_DB:ops} as unknown as Env);
        Object.assign(actor,{chain:()=>chain});
        return actor;
      };
      let actor=open();
      await actor.watchApproval({id,hash:transfer.hash,deadlineMs});
      await assert.rejects(actor.submitTransfer(input),{code:'resource-exhausted'});
      assert.equal(journal.nextWatch(),now+delay);
      assert.equal(checks,consumed ? 0 : 1);
      assert.equal(quotes,checks);
      const originalDeployments=deployments;
      actor=open();
      t.mock.timers.tick(delay-1);
      await actor.watchApproval({id,hash:transfer.hash,deadlineMs});
      await assert.rejects(actor.submitTransfer(input),{code:'resource-exhausted'});
      assert.equal(await actor.transferStatus({wallet:key,hash:transfer.hash,deadlineMs}),null);
      await actor.alarm();
      assert.equal(reads,0);
      assert.equal(checks,consumed ? 0 : 1);
      assert.equal(quotes,checks);
      assert.equal(deployments,originalDeployments);
      assert.equal(journal.nextWatch(),now+delay);
      t.mock.timers.tick(1);
      await actor.alarm();
      assert.equal(reads,1);
      assert.equal(sends,1);
      assert.equal(journal.nextWatch(),null);
      assert.equal((await actor.transferStatus({wallet:key,hash:transfer.hash,deadlineMs}))?.status,'pending');
    } finally {db.close();}
  });
}

test('advancing past a reorg requires explicit review of future approvals and keeps them live', async t => {
  const {loadCloudflareWorkersModule} = await import('./cloudflareWorkersTestLoader.js');
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  const {journal,storage,db} = database();
  t.after(() => db.close());
  const ctx = {id:objectId,storage:{sql:storage,getAlarm:async()=>null,setAlarm:async()=>{}},blockConcurrencyWhile:async(fn:()=>Promise<void>)=>fn()};
  const actor = new PasskeySafeSponsorObject(ctx as unknown as DurableObjectState,scopeEnv);
  let nonce='0', signed=0;
  Object.assign(actor,{chain:()=>({deployment:async()=>plan,collection:()=>collection,requireClaim:async()=>{},
    prepareTransfer:async (_plan:unknown,tokenId:number,to:string,_nft:Address,id:string)=>passkeySafeTransfer(plan.address,collection,tokenId,to,nonce,id),
    quote:async()=>({sender:recipient,latest:0,pending:0,fee:1n,balance:1000n,searchFrom:0,sign:async()=>{signed++;return '0x0102';}}),
    broadcast:async()=>{},
  })});
  const future = passkeySafeTransfer(plan.address,collection,6,recipient,'1',crypto.randomUUID()).transfer;
  await actor.observeHistoricalApproval({wallet:key, transfer:future});
  const prepare = () => actor.prepareSequencedTransfer({wallet:key,tokenId:7,collection,recipient:signer,intentId:crypto.randomUUID()});
  const submit = (tx:typeof future, review?:{reviewDigest?:string;sequenceReviewDigest?:string}) =>
    actor.submitTransfer({wallet:key,tokenId:tx.tokenId,intentId:tx.intentId,collection,recipient:tx.recipient,nonce:tx.nonce,
      assertion:assertionFor(tx.hash),deadlineMs:Date.now()+300_000,...review});
  const first = await prepare();
  assert.equal(first.nonce,'0');
  assert.equal(first.outstandingApprovals?.[0]?.nonce,'1');
  assert.equal((await submit(first)).status,'failed');
  const legacy = await prepare();
  assert.equal((await submit(legacy, {reviewDigest:passkeyApprovalDigest(plan.address,'0',[future.hash])!})).status,'failed');
  const current = await prepare();
  const digest = passkeySequenceReviewDigest(plan.address,'0',current.outstandingApprovals!)!;
  assert.equal((await submit(current,{sequenceReviewDigest:digest})).status,'pending');
  assert.equal(signed,1);
  assert.equal(journal.historical(key,future.hash)?.approval_consumed,0);
  const attempt = journal.live()[0];
  journal.setState(attempt.id,'confirmed');
  nonce='1';
  const competing = await prepare();
  assert.equal(competing.outstandingApprovals?.[0]?.nonce,competing.nonce);
  nonce='2';
  await assert.rejects(prepare(), /earlier transfer to settle/);
});
