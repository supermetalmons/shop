import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import type { TarotBackendClaim } from '../../../../shared/ethereum/tarot.ts';
import type { TarotClaimRejection, TarotClaimRejectionInput } from '../src/tarotClaimRejection.ts';
import type { TarotClaimInput } from '../src/tarotClaimRelayer.ts';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS, DMX_SEPOLIA_SALE_RELAYER, pendingOccupancyDigest, type DmxClaimFenceReadiness } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';

const CONTRACT = `0x${'11'.repeat(20)}`;
const RECIPIENT = `0x${'22'.repeat(20)}`;
const PAYER = '0x4444444444444444444444444444444444444444';
const input: TarotClaimInput = { chainId: 1, contractAddress: CONTRACT, tokenId: 1, recipient: RECIPIENT,
  requestId: '11111111-1111-4111-8111-111111111111', codeHash: '33'.repeat(32) };

async function fixture(sponsorshipEnabled = true) {
  const source = `
    import { TarotClaimRelayerObject } from ${JSON.stringify(resolve('cloud/workers/api/src/tarotClaimRelayerObject.ts'))};
    export class RuntimeTarotClaimRelayer extends TarotClaimRelayerObject {
      async arm() {
        this.ctx.storage.sql.exec('UPDATE claim_attempts SET last_broadcast_at_ms=?,last_checked_at_ms=?', Date.now()-31000,Date.now()-16000);
        await this.ctx.storage.setAlarm(Date.now()+100);
      }
      async clearAlarm() { await this.ctx.storage.deleteAlarm(); }
      async alarm() {
        this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS alarm_runs(id INTEGER PRIMARY KEY,count INTEGER NOT NULL)');
        this.ctx.storage.sql.exec('INSERT INTO alarm_runs VALUES(1,1) ON CONFLICT(id) DO UPDATE SET count=count+1');
        await super.alarm();
      }
      async details() {
        return { alarmAt: await this.ctx.storage.getAlarm(),
          rows: this.ctx.storage.sql.exec('SELECT * FROM claim_attempts ORDER BY id').toArray(),
          account: this.ctx.storage.sql.exec('SELECT * FROM relayer_account').toArray()[0] ?? null,
          alarms: this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name='alarm_runs'").toArray().length
            ? this.ctx.storage.sql.exec('SELECT count FROM alarm_runs').toArray()[0].count : 0 };
      }
    }
    export default { async fetch(request,env) {
      const body=await request.json();
      const target=env.TAROT_CLAIM_RELAYER.getByName(body.objectName ?? 'tarot-claims:1');
      try {
        if(body.action==='arm') { await target.arm();return Response.json({ok:true}); }
        if(body.action==='clearAlarm') { await target.clearAlarm();return Response.json({ok:true}); }
        if(body.action==='details') return Response.json(await target.details());
        if(body.action==='status') return Response.json(await target.status(body.input));
        if(body.action==='reserve') return Response.json(await target.reservePasskey(body.input));
        if(body.action==='reservation') return Response.json(await target.passkeyReservation(body.input));
        if(body.action==='readiness') return Response.json(await target.saleFenceReadiness(body.input));
        if(body.action==='reject') return Response.json(await target.reject(body.input));
        return Response.json(await target.claim(body.input));
      } catch(error) { return Response.json({error:error.message},{status:400}); }
    } };
  `;
  const adapter = `
    const payer='${PAYER}';
    let networkNonce=0;
    export function createTarotClaimChain() { return {
      relayerAddress:()=>payer, validate:async()=>{}, nonce:async()=>({latest:'0',pending:String(networkNonce)}),
      nonceBlock:async()=>({number:'0x1', hash:'0x'+'ab'.repeat(32), parentHash:'0x'+'00'.repeat(32), transactions:[]}),
      async prepare(input,nonce) { return { rawTransaction:'0x0200'+Number(nonce).toString(16).padStart(2,'0'),
        transactionHash:'0x'+(Number(nonce)+1).toString(16).padStart(64,'0'),nonce,
        authorizationDeadline:Math.floor(Date.now()/1000)+600,maximumFeeWei:'1000',relayerAddress:payer }; },
      observeMint:async()=>({kind:'holder',mint:{transactionHash:'0x'+'af'.repeat(32),blockNumber:100,blockHash:'0x'+'bc'.repeat(32)}}),
      inspect:async attempt=>attempt.tokenId===2
        ? {status:'confirmed',blockNumber:100,blockHash:'0x'+'bb'.repeat(32),finalized:false}
        : {status:'pending',blockNumber:null,blockHash:null,finalized:false},
      async broadcast(attempt) { networkNonce=Math.max(networkNonce,Number(attempt.signed.nonce)+1);
        if(attempt.tokenId===1 && attempt.lastBroadcastAtMs===null) throw new Error('Lost broadcast response'); }
    }; }
  `;
  const bundle = await build({ stdin: { contents: source, resolveDir: resolve('.'), loader: 'ts' }, bundle: true,
    write: false, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers'],
    plugins: [{ name: 'fake-tarot-chain', setup(builder) {
      builder.onResolve({ filter: /^\.\/tarotClaimChain\.js$/ }, () => ({ path: 'tarot-claim-chain', namespace: 'fake' }));
      builder.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: adapter, loader: 'js' }));
    } }],
  });
  const name = 'tarot-relayer-runtime';
  const runtime = new Miniflare({ unsafeInspectDurableObjects: true, workers: [{ config: {
    name, compatibilityDate: '2026-08-08',
    manifest: { mainModule: 'tarot.mjs', modulesRoot: resolve('.'), modules: {
      'tarot.mjs': { type: 'esm', contents: bundle.outputFiles[0].text },
    } },
    env: { OPS_DB:{type:'d1',id:'ops'}, TAROT_CLAIM_RELAYER: { type: 'durable-object', worker: name, exportName: 'RuntimeTarotClaimRelayer' },
      ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED: {type: 'text', value: String(sponsorshipEnabled)} },
    exports: { RuntimeTarotClaimRelayer: { type: 'durable-object', storage: 'sqlite' } },
  } }] });
  const run = async <T>(action: string, value: typeof input | TarotClaimRejectionInput = input, objectName?: string): Promise<T> => {
    const response = await runtime.dispatchFetch('https://tarot.test/', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input: value, objectName }) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<T>;
  };
  const evict = () => runtime.unsafeEvictDurableObject(name, 'RuntimeTarotClaimRelayer', { name: 'tarot-claims:1' });
  return { runtime, run, evict };
}

type Details = { alarmAt: number | null; alarms: number; account: { next_nonce: string };
  rows: Array<{ state: string; raw_transaction: string; transaction_hash: string; nonce: string; broadcast_accepted: number }> };

test('native Sepolia signing fence attests an empty journal and rolls back reserved nonce allocation across eviction', {timeout: 30_000}, async () => {
  const f = await fixture();
  const name = 'tarot-claims:11155111';
  const reserved = {...input, chainId: DMX_CLAIM_FENCE.chainId, contractAddress: DMX_CLAIM_FENCE.collection, tokenId: DMX_CLAIM_FENCE_IDS[0]};
  try {
    const ready = () => f.run<DmxClaimFenceReadiness>('readiness', reserved, name);
    assert.deepEqual(await ready(), {...DMX_CLAIM_FENCE, sponsorshipEnabled: true, relayerAddress: PAYER, signedReservedPending: 0, chainRecoveryRequired: 0,
      paidAllocationVersion: 1, paidAllocatedPending: 0,
      latestNonce: '0', pendingNonce: '0', pendingOccupancySha256: pendingOccupancyDigest('0', '0', []), journalNextNonce: null, nonceStatus: 'ready'});
    const denied = await f.run<TarotBackendClaim>('claim', reserved, name);
    assert.equal(denied.state, 'failed'); assert.equal(denied.transactionHash, null);
    await f.runtime.unsafeEvictDurableObject('tarot-relayer-runtime', 'RuntimeTarotClaimRelayer', {name});
    assert.equal((await ready()).signedReservedPending, 0);
    const unaffectedId = Array.from({length: 777}, (_, index) => index + 1).find(id => !DMX_CLAIM_FENCE_IDS.includes(id))!;
    const allowed = await f.run<TarotBackendClaim>('claim', {...reserved, tokenId: unaffectedId, requestId: '22222222-2222-4222-8222-222222222222'}, name);
    assert.equal(allowed.state, 'pending'); assert.ok(allowed.transactionHash);
    assert.equal((await f.run<Details>('details', reserved, name)).account.next_nonce, '1');
  } finally { await f.runtime.dispose(); }
});

test('native Sepolia readiness returns journal diagnostics while sponsorship is paused', {timeout: 30_000}, async () => {
  const f = await fixture(false);
  const scope = {...input, chainId: DMX_CLAIM_FENCE.chainId, contractAddress: DMX_CLAIM_FENCE.collection};
  try {
    const status = await f.run<DmxClaimFenceReadiness>('readiness', scope, 'tarot-claims:11155111');
    assert.equal(status.sponsorshipEnabled, false);
    assert.equal(status.relayerAddress, DMX_SEPOLIA_SALE_RELAYER);
    assert.equal(status.signedReservedPending, 0);
    assert.equal(status.chainRecoveryRequired, 0);
    assert.equal(status.nonceStatus, 'ready');
  } finally { await f.runtime.dispose(); }
});

test('native Tarot relayer fences network objects and restores durable pending claims after eviction and a real alarm', { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const denied = await f.runtime.dispatchFetch('https://tarot.test/', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input, objectName: 'tarot-claims:11155111' }) });
    assert.equal(denied.status, 400);
    assert.match(await denied.text(), /does not match/);

    const pending = await f.run<TarotBackendClaim>('claim');
    assert.equal(pending.state, 'pending');
    const before = await f.run<Details>('details');
    assert.equal(before.rows.length, 1);
    assert.equal(before.rows[0].broadcast_accepted, 0);
    assert.equal(before.account.next_nonce, '1');
    assert.ok(before.alarmAt);
    await f.evict();
    assert.deepEqual(await f.run<TarotBackendClaim>('status'), pending);
    assert.deepEqual(await f.run<TarotBackendClaim>('claim'), pending);
    await f.run('arm');
    let after = await f.run<Details>('details');
    const deadline = Date.now() + 5_000;
    while (!after.alarms && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      after = await f.run<Details>('details');
    }
    assert.ok(after.alarms >= 1, 'The scheduled native alarm must run.');
    assert.equal(after.rows[0].broadcast_accepted, 1);
    assert.equal(after.rows[0].raw_transaction, before.rows[0].raw_transaction);
    assert.equal(after.rows[0].transaction_hash, pending.transactionHash);
    assert.equal(after.account.next_nonce, '1');

    await f.run('clearAlarm');
    assert.equal((await f.run<Details>('details')).alarmAt, null);
    await f.evict();
    assert.deepEqual(await f.run<TarotBackendClaim>('status'), pending);
    assert.ok((await f.run<Details>('details')).alarmAt, 'Restoring pending status repairs a missing alarm.');

    const second = { ...input, tokenId: 2, requestId: '22222222-2222-4222-8222-222222222222' };
    assert.equal((await f.run<TarotBackendClaim>('claim', second)).state, 'pending');
    await f.evict();
    await f.run('arm');
    let result = await f.run<TarotBackendClaim>('status', second);
    const confirmationDeadline = Date.now() + 5_000;
    while (result.state !== 'confirmed' && Date.now() < confirmationDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      result = await f.run<TarotBackendClaim>('status', second);
    }
    assert.equal(result.state, 'confirmed');
    assert.equal(result.finalized, false);
    assert.equal((await f.run<Details>('details')).account.next_nonce, '2');
    await f.run('clearAlarm');
    await f.evict();
    assert.ok((await f.run<Details>('details')).alarmAt, 'Provisional terminal rows must wake reconciliation on construction.');
  } finally { await f.runtime.dispose(); }
});

test('native Tarot rejection is serialized durably and excludes late admission after eviction', { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const failure = { code: 'unavailable' as const, message: 'ENS resolution is unavailable.' };
    const rejected = { rejection: failure };
    assert.deepEqual(await f.run<TarotClaimRejection>('reject', { ...input, failure }), rejected);
    await f.evict();
    assert.deepEqual(await f.run<TarotClaimRejection>('claim'), rejected);
    assert.deepEqual(await f.run<TarotClaimRejection>('reject', {
      ...input, failure: { code: 'invalid-argument', message: 'Changed failure.' },
    }), rejected);
    const before = await f.run<Details>('details');
    assert.equal(before.rows.length, 0);
    assert.equal(before.account, null);
    const retry = { ...input, requestId: '22222222-2222-4222-8222-222222222222' };
    const accepted = await f.run<TarotBackendClaim>('claim', retry);
    assert.equal(accepted.state, 'pending');
    assert.deepEqual(await f.run<TarotBackendClaim>('reject', { ...retry, failure }), accepted);
    assert.deepEqual(await f.run<TarotClaimRejection>('claim'), rejected);
    assert.equal((await f.run<Details>('details')).account.next_nonce, '1');
  } finally { await f.runtime.dispose(); }
});

test('native provisional success alone restarts reconciliation after eviction', { timeout: 30_000 }, async () => {
  const f = await fixture();
  const second = { ...input, tokenId: 2 };
  try {
    await f.run('claim', second);
    await f.run('arm');
    let result = await f.run<TarotBackendClaim>('status', second);
    const deadline = Date.now() + 5_000;
    while (result.state !== 'confirmed' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      result = await f.run<TarotBackendClaim>('status', second);
    }
    assert.equal(result.state, 'confirmed');
    assert.equal(result.finalized, false);
    await f.run('clearAlarm');
    await f.evict();
    const details = await f.run<Details>('details');
    assert.equal(details.rows.length, 1);
    assert.equal(details.rows[0].state, 'confirmed');
    assert.ok(details.alarmAt);
    assert.deepEqual(await f.run<TarotBackendClaim>('status', second), result);
  } finally { await f.runtime.dispose(); }
});

test('an evicted relayer keeps a live passkey outbox reserved and releases an abandoned one before spending', {timeout:30_000}, async () => {
  const f = await fixture();
  const name = 'tarot-claims:11155111';
  const claim = {...input, chainId:11155111 as const};
  try {
    const db = await f.runtime.getD1Database('OPS_DB','tarot-relayer-runtime');
    await db.prepare('CREATE TABLE passkey_nfc_claims(network TEXT,collection TEXT,wallet TEXT,token_id INTEGER,request_id TEXT,pending_code_hash TEXT)').run();
    await db.prepare('INSERT INTO passkey_nfc_claims VALUES(?,?,?,?,?,?)').bind('eip155:11155111',
      claim.contractAddress, claim.recipient, claim.tokenId, claim.requestId, claim.codeHash).run();
    assert.equal(await f.run('reserve',claim,name),null);
    await f.runtime.unsafeEvictDurableObject('tarot-relayer-runtime','RuntimeTarotClaimRelayer',{name});
    assert.equal(await f.run('reservation',claim,name),true);
    const refused = await f.run<TarotClaimRejection>('claim',{...claim,requestId:'22222222-2222-4222-8222-222222222222'},name);
    assert.equal(refused.rejection.code, 'failed-precondition');
    await db.prepare('DELETE FROM passkey_nfc_claims').run();
    assert.equal(await f.run('reservation',claim,name),false);
    assert.equal((await f.run<TarotClaimRejection>('reserve',claim,name)).rejection.code,'failed-precondition');
    assert.equal((await f.run<TarotBackendClaim>('claim',{...claim, requestId:'33333333-3333-4333-8333-333333333333'},name)).state,'pending');
  } finally { await f.runtime.dispose(); }
});

test('routed original issuance grants indexed wallet eligibility across eviction without changing public sponsor status', {timeout:30_000}, async () => {
  const f = await fixture();
  const name = 'tarot-claims:11155111';
  const legacy = {...input,chainId:11155111 as const,tokenId:3};
  try {
    const db = await f.runtime.getD1Database('OPS_DB','tarot-relayer-runtime');
    await db.prepare('CREATE TABLE passkey_nfc_claims(network TEXT,collection TEXT,wallet TEXT,token_id INTEGER,request_id TEXT,pending_code_hash TEXT)').run();
    await db.prepare('INSERT INTO passkey_nfc_claims VALUES(?,?,?,?,?,NULL)').bind('eip155:11155111',
      legacy.contractAddress,legacy.recipient,legacy.tokenId,legacy.requestId).run();
    const original = await f.run<TarotBackendClaim>('claim',legacy,name);
    assert.equal(original.state,'pending');
    const scope = {...legacy,indexedWallet:legacy.recipient};
    const first = await f.run<TarotBackendClaim & {indexedMintFinalized?:true;indexedMintObserved?:true}>('status',scope,name);
    assert.equal(first.indexedMintObserved,true);
    assert.equal(first.indexedMintFinalized,undefined);
    await f.run('arm',legacy,name);
    const deadline=Date.now()+10_000;
    let privateStatus=first;
    while (!privateStatus.indexedMintFinalized && Date.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,50));
      privateStatus=await f.run('status',scope,name);
    }
    assert.equal(privateStatus.indexedMintFinalized,true);
    await f.runtime.unsafeEvictDurableObject('tarot-relayer-runtime','RuntimeTarotClaimRelayer',{name});
    const publicStatus = await f.run<TarotBackendClaim & {indexedMintFinalized?:true}>('status',legacy,name);
    assert.equal(publicStatus.indexedMintFinalized,undefined);
    assert.notEqual(publicStatus.state,'confirmed');
    assert.equal(publicStatus.transactionHash,original.transactionHash);
    assert.equal((await f.run<{indexedMintFinalized?:true}>('status',scope,name)).indexedMintFinalized,true);
  } finally { await f.runtime.dispose(); }
});
