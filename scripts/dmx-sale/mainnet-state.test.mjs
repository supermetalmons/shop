import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {keccak256, toHex, zeroAddress} from 'viem';

const sha = value => createHash('sha256').update(value).digest('hex');
const bindingUrl = new URL('../../releases/dmx-mainnet-v1/credential-binding.json', import.meta.url);
const deploymentUrl = new URL('../../releases/dmx-mainnet-v1/deployments.json', import.meta.url);
const publicBinding = JSON.parse(readFileSync(bindingUrl, 'utf8'));
const publicDeployment = JSON.parse(readFileSync(deploymentUrl, 'utf8'));
const fixtureCode = '0x6000';
const manifest = {version:1, chainId:1, collectionKey:'dmx-mainnet-v1', contractAddress:null,
  batchId:'44444444-4444-4444-8444-444444444444', createdAtMs: 1000,
  links: Array.from({length:777}, (_, i) => {
    const tokenId = i + 1;
    const code = `00000000-0000-4000-8000-${tokenId.toString(16).padStart(12,'0')}`;
    return {tokenId, code, url:`https://mons.shop/nfc?code=${code}&tokenId=${tokenId}`};
  })};
const fingerprint = sha('mons:dmx:mainnet-staging-set:v1\n' + JSON.stringify({version:1, chainId:1,
  collectionKey:manifest.collectionKey, batchId:manifest.batchId, createdAtMs:manifest.createdAtMs,
  credentials:manifest.links.map(link => ({tokenId:link.tokenId,
    codeHash:sha(`mons:dmx:mainnet-staging:v1:1:${manifest.batchId}:${link.tokenId}:${link.code}`)}))}));
const fixtureBinding = {...publicBinding, credentialSetSha256:fingerprint};
const fixtureDeployment = {...publicDeployment, collection:{...publicDeployment.collection, runtimeKeccak256:keccak256(fixtureCode)}};
const hooks = registerHooks({load(url, context, next) {
  if (url === bindingUrl.href || url === deploymentUrl.href) {
    return {format:'json', source:JSON.stringify(url === bindingUrl.href ? fixtureBinding : fixtureDeployment), shortCircuit:true};
  }
  return next(url, context);
}});
const {validateMainnetCredentials, mainnetState, mainnetBaseline, safeMainnetFailure, reservedIds, admin, collection, quoteSigner} =
  await import('./mainnet-state.mjs');
hooks.deregister();
const reserved = new Set(reservedIds);
const revoked = id => reserved.has(id) ? id === 351 ? 1795957345633 : 1795871078186 : null;
const blockHash = n => toHex(n, {size:32});

function credentialsFixture() {
  const batch = {batch_id:manifest.batchId, chain_id:1, collection_key:manifest.collectionKey, status:'bound',
    contract_address:collection, credential_count:777, credential_set_sha256:fingerprint,
    created_at_ms:1000, verified_at_ms:1001, bound_at_ms:1002};
  const rows = manifest.links.map(({tokenId,code}) => ({batch_id:manifest.batchId, chain_id:1, contract_address:collection,
    token_id:tokenId, code_hash:sha(`mons:tarot:claim:v1:1:${collection}:${tokenId}:${code}`),
    created_at_ms:1000, revoked_at_ms:revoked(tokenId)}));
  return {manifest:structuredClone(manifest), batch, rows};
}

function chainFixture() {
  const state = {chainId:1, code:fixtureCode, owner:admin, pendingOwner:zeroAddress, quoteSigner,
    mintingPaused:false, redemptionsPaused:true, issuance:Array(reservedIds.length*2).fill(false),
    latestNonce:12, pendingNonce:12, reorg:false, timestamp:1795958000n};
  const block = number => ({number, hash:blockHash(number), timestamp:state.timestamp});
  const client = {getChainId:async () => state.chainId,
    getBlock:async ({blockTag,blockNumber}) => ({...block(blockNumber ?? (blockTag === 'finalized' ? 100n : 103n)),
      ...(state.reorg && blockNumber !== undefined ? {hash:blockHash(999n)} : {})}),
    getCode:async () => state.code, getBalance:async () => 1000000n,
    getTransactionCount:async ({blockTag}) => blockTag === 'latest' ? state.latestNonce : state.pendingNonce,
    multicall:async ({blockNumber,contracts,allowFailure}) => {
      assert.equal(allowFailure,false); assert.ok(blockNumber === 100n || blockNumber === 103n);
      assert.equal(contracts.length, 6 + 499*2); assert.ok(contracts.every(c => c.address === collection));
      assert.deepEqual(contracts.slice(6).map(c => c.args[0]), reservedIds.flatMap(id => [BigInt(id),BigInt(id+999999)]));
      return [state.owner,state.pendingOwner,state.quoteSigner,admin,state.mintingPaused,state.redemptionsPaused,...state.issuance];
    }};
  return {client,state,block};
}

test('mainnet original credential validation binds synthetic secrets to pinned release evidence', () => {
  const f = credentialsFixture();
  const proof = validateMainnetCredentials(f.manifest,f.batch,f.rows);
  assert.equal(proof.reservedCount,499); assert.equal(proof.otherActive,278);
  assert.equal(proof.latestReservedRevocationMs,1795957345633);
  const changed = structuredClone(f.manifest); changed.links[0].code = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  changed.links[0].url = `https://mons.shop/nfc?code=${changed.links[0].code}&tokenId=1`;
  assert.throws(() => validateMainnetCredentials(changed,f.batch,f.rows), /credentials changed/);
});

test('mainnet credential validation rejects identity, batch, count, ordering and reservation drift', () => {
  const cases = [f => {f.rows.pop();}, f => {f.rows.reverse();}, f => {f.batch.status='staged';},
    f => {f.batch.batch_id='55555555-5555-4555-8555-555555555555';}, f => {f.batch.chain_id=11155111;},
    f => {f.batch.credential_count=776;}, f => {f.batch.credential_set_sha256='a'.repeat(64);},
    f => {f.batch.bound_at_ms=1000;}, f => {f.rows[0].code_hash='a'.repeat(64);},
    f => {f.rows[0].created_at_ms=1001;}, f => {f.rows[0].batch_id='55555555-5555-4555-8555-555555555555';},
    f => {f.rows[350].revoked_at_ms=1795957346591;},
    f => {f.rows[reservedIds[0]-1].revoked_at_ms=null;}, f => {f.rows[0].revoked_at_ms=999;}];
  for (const mutate of cases) {
    const f=credentialsFixture(); mutate(f);
    assert.throws(() => validateMainnetCredentials(f.manifest,f.batch,f.rows));
  }
  const f=credentialsFixture(); f.rows[0].revoked_at_ms=2000;
  assert.equal(validateMainnetCredentials(f.manifest,f.batch,f.rows).otherActive,277);
});

test('mainnet credential control hashes distinguish manual revocation without changing identities', () => {
  const f=credentialsFixture(); const before=validateMainnetCredentials(f.manifest,f.batch,f.rows);
  f.rows[0].revoked_at_ms=2000; const after=validateMainnetCredentials(f.manifest,f.batch,f.rows);
  assert.equal(after.identityHash,before.identityHash); assert.notEqual(after.controlsHash,before.controlsHash);
});

test('mainnet state reads every reserved card and receipt at one revalidated block', async () => {
  const f=chainFixture();
  const state=await mainnetState(f.client,f.block(100n),{latestReservedRevocationMs:1795957345633});
  assert.equal(state.unissuedCards,499); assert.equal(state.unissuedReceipts,499);
  assert.equal(state.owner,admin); assert.equal(state.mintingPaused,false);
  for (const change of [{chainId:11155111},{code:'0x6001'},{mintingPaused:true},{quoteSigner:admin},{reorg:true},
    {timestamp:1795957975n},{issuance:[true,...Array(997).fill(false)]}]) {
    const bad=chainFixture(); Object.assign(bad.state,change);
    await assert.rejects(mainnetState(bad.client,bad.block(100n),{latestReservedRevocationMs:1795957345633}));
  }
});

test('mainnet baseline checks both block anchors, administrator nonces and stable credential controls', async () => {
  const f=chainFixture(); const c=credentialsFixture(); const credentials=validateMainnetCredentials(c.manifest,c.batch,c.rows);
  const baseline=await mainnetBaseline(f.client,()=>credentials);
  assert.equal(baseline.nonce,12); assert.equal(baseline.finalized.block,100); assert.equal(baseline.latest.block,103);
  for (const change of [{owner:quoteSigner},{pendingOwner:quoteSigner},{pendingNonce:13}]) {
    const bad=chainFixture(); Object.assign(bad.state,change);
    await assert.rejects(mainnetBaseline(bad.client,()=>credentials));
  }
  let reads=0;
  await assert.rejects(mainnetBaseline(f.client,()=>++reads===1?credentials:{...credentials,controlsHash:'changed'}), /changed during preflight/);
});

test('mainnet failure messages redact provider endpoints and omit multiline details', () => {
  assert.equal(safeMainnetFailure(new Error('Provider https://example.com/private-key failed\nsecret detail')), 'Provider [endpoint] failed');
});
