import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { p256 } from '@noble/curves/nist.js';
import { createPublicClient, encodeDeployData, getAddress, hexToBytes, http, padHex, parseAbi,
  toFunctionSelector, toHex, type Abi, type Address, type Hex } from 'viem';
import { sepolia } from 'viem/chains';
import { PASSKEY_SAFE_CONTRACTS, passkeySafeAbi, passkeySafeDeployment, passkeySafeSignerArgs, passkeySafeTransfer } from '../../../../shared/passkeySafe.js';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { finishTransfer } from '../src/passkeyWallet.js';
import { tarotConfig } from '../src/tarotClaimSupport.js';
import { d1Database } from '../test/commerceD1Harness.js';
import { createPasskeySafeChain, safeTransferReceiptMatches } from '../src/passkeySafeChain.js';
import { loadCloudflareWorkersModule } from '../test/cloudflareWorkersTestLoader.js';
import { signDigest } from '../../../../shared/ethereum/crypto.js';
import { encodeTarotClaimTo } from '../../../../shared/ethereum/tarot.js';
import { tarotClaimDigest } from '../../../../shared/ethereum/tarotCrypto.js';
import { startAnvil } from './anvil.js';

const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const db = new DatabaseSync(':memory:');
const ops = new DatabaseSync(':memory:');
const host = await startAnvil({chainId: sepolia.id, hardfork: 'osaka'});
try {
  const source = createPublicClient({chain: sepolia, transport: http(process.env.PASSKEY_SAFE_FIXTURE_SOURCE_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com')});
  const local = createPublicClient({chain: sepolia, transport: http(host.rpcUrl), pollingInterval: 50});
  assert.equal(await source.getChainId(), sepolia.id);
  const signerSingleton = await source.readContract({address: PASSKEY_SAFE_CONTRACTS.signerFactory,
    abi: parseAbi(['function SINGLETON() view returns (address)']), functionName: 'SINGLETON'});
  for (const address of [...Object.values(PASSKEY_SAFE_CONTRACTS), signerSingleton, sepolia.contracts.multicall3.address]) {
    const runtime = await source.getCode({address});
    assert.ok(runtime && runtime !== '0x');
    await host.rpc('anvil_setCode', [address, runtime]);
  }
  const [admin] = await host.rpc<Address[]>('eth_accounts');
  async function send(to: Address | undefined, data: Hex) {
    const hash = await host.rpc<Hex>('eth_sendTransaction', [{from: admin, ...(to ? {to} : {}), data, gas: '0xb71b00'}]);
    const receipt = await local.waitForTransactionReceipt({hash, timeout: 10_000, pollingInterval: 50});
    assert.equal(receipt.status, 'success');
    return receipt;
  }
  async function deploy(name: string, args: readonly unknown[]) {
    const artifact = JSON.parse(await readFile(new URL(`../../../../onchain/ethereum/out/${name}.sol/${name}.json`, import.meta.url), 'utf8')) as {abi: Abi; bytecode: {object: Hex}};
    const result = await send(undefined, encodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object, args}));
    assert.ok(result.contractAddress);
    return getAddress(result.contractAddress);
  }
  const privateKey = p256.utils.randomSecretKey();
  const point = p256.Point.fromBytes(p256.getPublicKey(privateKey)).toAffine();
  const key = {x: padHex(toHex(point.x)), y: padHex(toHex(point.y))};
  const signer = await local.readContract({address: PASSKEY_SAFE_CONTRACTS.signerFactory, abi: passkeySafeAbi, functionName: 'getSigner', args: passkeySafeSignerArgs(key)});
  const plan = passkeySafeDeployment(key, signer);
  const renderer = await deploy('DMXWebpRenderer', []);
  const authorization = generatePrivateKey();
  const nft = await deploy('TarotCards', [admin, privateKeyToAccount(authorization).address, renderer]);
  const sponsor = generatePrivateKey();
  const recipient = await deploy('PasskeyTransferReceiver', [privateKeyToAccount(sponsor).address, plan.address, nft]);
  await host.rpc('anvil_setBalance', [privateKeyToAccount(sponsor).address, toHex(10n ** 18n)]);
  const codeHash = 'f'.repeat(64);
  let alarmAt: number | null = null;
  const ctx = {id: {equals: () => true}, blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    storage: {sql: {exec(query: string, ...values: SQLInputValue[]) {
      const rows = db.prepare(query).all(...values);
      return {one: () => { assert.equal(rows.length, 1); return rows[0]; }, toArray: () => rows};
    }}, getAlarm: async () => alarmAt, setAlarm: async (ms: number) => {alarmAt = ms;}, deleteAlarm: async () => {alarmAt = null;}}} as unknown as DurableObjectState;
  const opsDb = d1Database(ops);
  for (const migration of ['0024_passkey_wallets.sql','0025_passkey_wallet_claim_inventory.sql','0026_passkey_recovery.sql',
    '0027_passkey_v1_cutover.sql','0028_passkey_nfc_mint_intents.sql','0029_recheck_passkey_transfer_failures.sql','0030_passkey_private_preflight.sql',
    '0031_passkey_historical_refusals.sql', '0032_keep_historical_passkey_authorization.sql', '0033_passkey_historical_admission.sql']) {
    ops.exec(await readFile(new URL('../ops-migrations/'+migration,import.meta.url),'utf8'));
  }
  ops.prepare('INSERT INTO passkey_accounts VALUES (?,?)').run('holder',Date.now());
  const publicKey = Buffer.from(isoCBOR.encode(new Map<number,number | Uint8Array>([
    [1,2],[3,-7],[-1,1],[-2,hexToBytes(key.x)],[-3,hexToBytes(key.y)],
  ]))).toString('base64url');
  const identity = {user_id:'holder',credential_id:'Zml4dHVyZQ',cose_public_key:publicKey,sign_count:0,
    x:key.x,y:key.y,address:plan.address.toLowerCase(),deployment_profile:'fixture',network:'eip155:11155111'};
  ops.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,?,?,?,?)').run(identity.credential_id,'holder',publicKey,key.x,key.y,0,Date.now());
  ops.prepare('INSERT INTO passkey_wallets VALUES (?,?,?,?,?)').run('holder','eip155:11155111',plan.address.toLowerCase(),'fixture',identity.credential_id);
  let paidFailure = true, reserved = false;
  const requestId = crypto.randomUUID();
  const env = {PASSKEY_SAFE_SPONSOR: {idFromName: () => 'sepolia'}, PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET: sponsor,
    TAROT_CLAIM_RELAYER:{getByName:()=>({status:async()=>paidFailure ? {state:'failed',finalized:true,transactionHash:padHex('0x01')} : null,
      passkeyReservation:async (input:Record<string,unknown>)=>reserved && input.requestId===requestId && input.recipient===plan.address.toLowerCase()})},
    ETHEREUM_SEPOLIA_PASSKEYS_ENABLED: 'true', ETHEREUM_TAROT_SEPOLIA_ENABLED: 'true', ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: authorization,
    ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: nft, ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK: '0', ALCHEMY_MI_NOTE_API_KEY: 'fixture',
    OPS_DB: {batch:opsDb.batch.bind(opsDb),prepare(query: string) {if (query.includes('passkey_transfer_intents') || query.includes('passkey_credentials')) return opsDb.prepare(query); return {bind: () => ({first: async () => query.includes('dmx_retired_sepolia') ? null : query.includes('passkey_nfc_claims') ? {request_id:'fixture', finalized:1} : {code_hash: codeHash, revoked_at_ms: null}})};}},
  } as unknown as Env;
  let skipFirstBroadcast = true;
  let failAdmission = false;
  let allowFinality = false;
  const holderSignatures: Array<[string,string]> = [];
  globalThis.fetch = (input, options) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    if (url === host.rpcUrl || url === host.rpcUrl + '/') return originalFetch(input, options);
    assert.match(url, /^https:\/\/eth-sepolia\.g\.alchemy\.com\//);
    const body = JSON.parse(String(options?.body));
    if (body.method !== 'eth_sendRawTransaction') {
      const payload = String(options?.body).toLowerCase();
      for (const [r,s] of holderSignatures) assert.ok(!(payload.includes(r) && payload.includes(s)), 'Preflight exposed a holder signature');
    }
    if (body.method==='eth_call' || body.method==='eth_estimateGas') {
      assert.notEqual(body.params[0].data?.slice(0,10),'0x6a761202','RPC received signed Safe execution calldata during preflight');
    }
    if (body.method==='eth_sendRawTransaction') assert.ok(db.prepare('SELECT id FROM safe_attempts WHERE raw=?').get(body.params[0]));
    if (body.method === 'eth_call' && body.params[0].data?.startsWith(toFunctionSelector('simulate(address,bytes)')) && failAdmission) {
      return Promise.reject(new Error('Temporary loopback admission failure'));
    }
    if (body.method === 'eth_sendRawTransaction' && skipFirstBroadcast) {
      skipFirstBroadcast = false;
      return Promise.reject(new Error('Interrupted loopback submission'));
    }
    if (!allowFinality && body.method === 'eth_getBlockByNumber' && body.params[0] === 'finalized') {
      body.params[0] = 'earliest';
      return originalFetch(host.rpcUrl, {...options, body: JSON.stringify(body)});
    }
    return originalFetch(host.rpcUrl, options);
  };
  const {PasskeySafeSponsorObject} = await loadCloudflareWorkersModule(() => import('../src/passkeySafeSponsorObject.js'));
  let actor = new PasskeySafeSponsorObject(ctx, env);
  const inspection = await actor.walletInfo({wallet:key});
  assert.equal(inspection.address, plan.address);
  assert.equal(inspection.status, 'undeployed');
  const claim = {tokenId:6, codeHash, contractAddress:nft,requestId};
  await assert.rejects(actor.ensureWallet({wallet:key,claim}),/Connect an Ethereum wallet/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM safe_attempts').get()?.n,0);
  paidFailure=false;
  await assert.rejects(actor.ensureWallet({wallet:key,claim}),/NFC claim is unavailable/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM safe_attempts').get()?.n,0);
  reserved=true;
  const [requestA, requestB] = await Promise.all([actor.ensureWallet({wallet:key,claim}),actor.ensureWallet({wallet:key,claim})]);
  assert.equal(requestA.transactionHash, requestB.transactionHash);
  assert.ok(requestA.transactionHash);
  actor = new PasskeySafeSponsorObject(ctx, env);
  await actor.alarm();
  const deploymentReceipt = await local.waitForTransactionReceipt({hash:requestA.transactionHash, pollingInterval:50, timeout:10_000});
  assert.equal(deploymentReceipt.status,'success');
  await actor.alarm();
  assert.equal((await actor.ensureWallet({wallet:key,claim})).status,'pending');
  allowFinality = true;
  await host.rpc('anvil_mine', ['0x81']);
  await actor.alarm();
  assert.equal((await actor.ensureWallet({wallet:key,claim})).status,'ready');
  assert.deepEqual(await local.readContract({address: plan.address, abi: passkeySafeAbi, functionName: 'getOwners'}), [signer]);
  const deadline = Number((await local.getBlock()).timestamp) + 60;
  const claimSignature = signDigest(authorization, tarotClaimDigest({chainId:sepolia.id,contractAddress:nft,wallet:plan.address,tokenId:6,deadline}));
  await send(nft, encodeTarotClaimTo(plan.address,6,deadline,claimSignature) as Hex);
  const ownerOf = (tokenId: bigint) => local.readContract({address: nft, abi: passkeySafeAbi, functionName: 'ownerOf', args: [tokenId]});
  for (const id of [6n, 1_000_005n]) assert.equal(await ownerOf(id), plan.address);
  env.ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS = renderer;
  assert.deepEqual(await actor.ownership({wallet:key, tokenIds:[6,7,1_000_005], collection:nft}), [6,1_000_005]);
  const intentId = crypto.randomUUID();
  const {transfer, args} = passkeySafeTransfer(plan.address, nft, 6, recipient, '0', intentId);
  assert.deepEqual(await actor.prepareSequencedTransfer({wallet:key,tokenId:6,recipient,collection:nft,intentId}), transfer);
  const onchainHash = await local.readContract({address: plan.address, abi: passkeySafeAbi, functionName: 'getTransactionHash', args: [...args, 0n]});
  assert.equal(onchainHash, transfer.hash);
  function assertionFor(hash: Hex) {
    const auth = Buffer.alloc(37);
    auth.set(createHash('sha256').update('mons.shop').digest());
    auth[32] = 1 | 4 | 8 | 16;
    const clientData = Buffer.from(JSON.stringify({type:'webauthn.get',challenge:Buffer.from(hexToBytes(hash)).toString('base64url'),
      origin:'https://mons.shop',crossOrigin:false}));
    const signed = Buffer.concat([auth,createHash('sha256').update(clientData).digest()]);
    const signature = p256.sign(signed, privateKey, { format: 'der', lowS: true });
    const canonical = p256.Signature.fromBytes(signature, 'der');
    holderSignatures.push([toHex(canonical.r,{size:32}).slice(2),toHex(canonical.s,{size:32}).slice(2)]);
    return {response:{authenticatorData:auth.toString('base64url'),clientDataJSON:clientData.toString('base64url'),
      signature:Buffer.from(signature).toString('base64url')}};
  }
  const assertion = assertionFor(transfer.hash);
  allowFinality = false;
  const approved = {intentId,deadlineMs:Date.now()+300_000,wallet:key,tokenId:6,recipient,nonce:'0',assertion,collection:nft};
  const staleId = crypto.randomUUID();
  const staleTransfer = await actor.prepareSequencedTransfer({wallet:key,tokenId:1_000_005,recipient,collection:nft,intentId:staleId});
  const stale = {...approved,intentId:staleId,tokenId:1_000_005,assertion:assertionFor(staleTransfer.hash)};
  await assert.rejects(actor.submitTransfer({...approved,intentId:crypto.randomUUID()}),/Invalid passkey approval/);
  ops.prepare(`INSERT INTO passkey_transfer_intents(intent_id,user_id,network,collection,token_id,recipient,safe_nonce,safe_hash,deadline_ms,expires_at_ms,digest_version)
    VALUES (?,'holder','eip155:11155111',?,6,?,'0',?,?,?,2)`).run(intentId,nft.toLowerCase(),recipient.toLowerCase(),transfer.hash,approved.deadlineMs,approved.deadlineMs);
  let clockOffset = 0;
  Date.now = () => originalNow() + clockOffset;
  Object.assign(env.PASSKEY_SAFE_SPONSOR, {getByName:() => ({
    transferStatus:(input:Parameters<typeof actor.transferStatus>[0]) => actor.transferStatus(input),
    watchSequencedApproval:async (input:Parameters<typeof actor.watchSequencedApproval>[0]) => {
      const armed = await actor.watchSequencedApproval(input);
      clockOffset += 2_000;
      alarmAt = null;
      await actor.alarm();
      assert.ok(alarmAt !== null);
      assert.equal(db.prepare('SELECT count(*) AS n FROM safe_approval_watches').get()?.n,1);
      assert.equal(ops.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(intentId)?.authorization,null);
      return armed;
    },
    submitTransfer:(input:Parameters<typeof actor.submitTransfer>[0]) => actor.submitTransfer(input),
    submitSequencedTransfer:(input:Parameters<typeof actor.submitSequencedTransfer>[0]) => actor.submitSequencedTransfer(input),
  })});
  const beforeTransfer = await host.rpc<string>('evm_snapshot');
  failAdmission = true;
  const response = {id:identity.credential_id,rawId:identity.credential_id,type:'public-key' as const,clientExtensionResults:{},...assertion};
  const context = {env,nowMs:Date.now(),signal:new AbortController().signal,config:tarotConfig(env,true),fetch};
  const accepted = await finishTransfer(context,identity,intentId,response,plan.address);
  assert.deepEqual(accepted,{operationId:intentId,state:'pending',transactionHash:null});
  assert.ok(ops.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(intentId)?.authorization);
  clockOffset += 10_000;
  alarmAt = null;
  await actor.alarm();
  assert.equal(await ownerOf(6n),plan.address);
  assert.ok(alarmAt !== null);
  failAdmission = false;
  alarmAt = null;
  actor = new PasskeySafeSponsorObject(ctx,env);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(alarmAt !== null);
  clockOffset += 10_000;
  alarmAt = null;
  await actor.alarm();
  const recorded = db.prepare("SELECT tx_hash FROM safe_attempts WHERE op LIKE 'transfer:%'").get();
  assert.ok(recorded?.tx_hash,'Alarm alone must admit and submit the approved transfer');
  assert.equal(ops.prepare('SELECT authorization FROM passkey_transfer_intents WHERE intent_id=?').get(intentId)?.authorization,null);
  const [first,retry] = await Promise.all([actor.submitTransfer(approved),actor.submitTransfer(approved)]);
  assert.equal(first.transactionHash,retry.transactionHash);
  assert.equal(first.transactionHash,recorded.tx_hash);
  assert.ok(first.transactionHash);
  const receipt = await local.waitForTransactionReceipt({hash:first.transactionHash, pollingInterval:50, timeout:10_000});
  assert.equal(receipt.status,'success');
  await actor.alarm();
  assert.equal((await actor.transferStatus({wallet:key,hash:transfer.hash}))?.status,'pending');
  const refused = await actor.submitTransfer(stale);
  assert.equal(refused.status,'failed');
  assert.equal(refused.transactionHash,null);
  assert.match(refused.error ?? '', /Approve the transfer again/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM safe_attempts WHERE op LIKE 'transfer:%'").get()?.n,1);
  assert.equal(await host.rpc('evm_revert', [beforeTransfer]),true);
  assert.equal(await ownerOf(6n),plan.address);
  actor = new PasskeySafeSponsorObject(ctx,env);
  assert.deepEqual(await actor.submitTransfer(stale),refused);
  assert.deepEqual(await actor.transferStatus({wallet:key,hash:staleTransfer.hash}),refused);
  await actor.alarm();
  const recovered = await local.waitForTransactionReceipt({hash:first.transactionHash, pollingInterval:50, timeout:10_000});
  assert.equal(recovered.status,'success');
  allowFinality = true;
  await host.rpc('anvil_mine', ['0x81']);
  await actor.alarm();
  assert.equal((await actor.transferStatus({wallet:key,hash:transfer.hash}))?.status,'confirmed');
  assert.ok(safeTransferReceiptMatches(receipt, transfer));
  assert.equal(await ownerOf(6n), getAddress(recipient));
  assert.equal(await ownerOf(1_000_005n), plan.address);
  const chain = createPasskeySafeChain(env);
  assert.equal(await chain.approvalNonceAt(plan.address,recovered.blockNumber),1n);
  assert.deepEqual(await chain.approvalExecution(transfer,recovered.blockNumber),{hash:first.transactionHash,blockHash:recovered.blockHash});
  const toContract = await actor.prepareSequencedTransfer({wallet:key, tokenId:1_000_005, recipient:renderer, collection:nft, intentId:crypto.randomUUID()});
  const denied = await actor.submitTransfer({wallet:key, tokenId:toContract.tokenId, recipient:renderer, collection:nft, intentId:toContract.intentId,
    nonce:toContract.nonce, assertion:assertionFor(toContract.hash), deadlineMs:Date.now()+300_000});
  assert.equal(denied.status,'failed');
  assert.equal(denied.transactionHash,null);
  assert.match(denied.error ?? '',/recipient reverted/);
  assert.deepEqual(await actor.transferStatus({wallet:key,hash:toContract.hash}),denied);
  console.log('Passkey Safe loopback deployment, NFT receipt and transfer verified.', {deploymentGas: String(deploymentReceipt.gasUsed), transferGas: String(receipt.gasUsed)});
} finally { globalThis.fetch = originalFetch; Date.now = originalNow; await host.stop(); db.close(); ops.close(); }
