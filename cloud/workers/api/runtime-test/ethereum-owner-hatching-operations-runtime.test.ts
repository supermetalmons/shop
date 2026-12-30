import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import type { OwnerHatchingMaintenanceResult } from '../../../../shared/ethereum/ownerHatchingMaintenance.ts';

test('native historical owner batches support status and resumable verification without recreating the standalone writer', { timeout: 60_000 }, async () => {
  const path = (value: string) => JSON.stringify(resolve(value));
  const source = `
    import { DurableObject } from 'cloudflare:workers';
    import { createHash } from 'node:crypto';
    import { EthereumOwnerHatchingOperations } from ${path('cloud/workers/api/src/ethereumOwnerHatchingOperations.ts')};
    import { EthereumOwnerHatchingStore } from ${path('cloud/workers/api/src/ethereumOwnerHatchingStore.ts')};
    import { fetchRevealAttributePayload } from ${path('cloud/workers/api/src/ethereumRevealAttributes.ts')};
    import { revealTraitFixtureBlock } from ${path('cloud/workers/api/runtime-test/revealTraitFixture.ts')};
    import { getRevealCatalog } from ${path('shared/ethereum/revealCatalogRegistry.ts')};
    import { ownerHatchingCatalogSha256 } from ${path('shared/ethereum/ownerHatchingCatalog.ts')};
    import supplement from ${path('shared/ethereum/ownerHatchingCatalog.json')};
    const deployment={deploymentId:'mainnet-native-owner',dropId:'111k',chainId:1,contractAddress:'0x'+'1'.repeat(40),
      metadataBaseUri:'https://cdn.mons.shop/111k/',deploymentBlock:100,catalogVersion:'111k-v8',templateJson:'{}',
      templateSha256:'0'.repeat(64),state:'active',revision:9,createdAtMs:0,updatedAtMs:0,activatedAtMs:0,provisionedAtMs:0,lastError:null};
    const identity={deploymentId:deployment.deploymentId,batchId:'native-drowee',expectedRevision:9};
    const frozen={...identity,action:'begin',sourceSha256:supplement.batches[0].source.sha256,catalogSha256:ownerHatchingCatalogSha256,
      readyCount:118,grailIds:Array.from({length:9},(_,i)=>422+i),freshEggIds:Array.from({length:109},(_,i)=>55304+i)};
    let now=1000000,traitsUnavailable=true;
    Date.now=()=>now;
    const hash=value=>createHash('sha256').update(value).digest('hex');
    globalThis.fetch=async input=>{
      if(!String(input).startsWith('https://cdn.lil.org/')) throw new Error('Unexpected request');
      return traitsUnavailable?new Response(null,{status:503}):Response.json({'collection block':revealTraitFixtureBlock(String(input)),attributes:[{trait_type:'Recovered',value:'yes'}]});
    };
    export class Preparation extends DurableObject {
      constructor(ctx,env){
        super(ctx,env);this.depth=0;
        this.transaction=action=>this.depth?action():ctx.storage.transactionSync(()=>{this.depth++;try{return action();}finally{this.depth--;}});
        const sql=ctx.storage.sql;
        sql.exec('CREATE TABLE IF NOT EXISTS assignments(id INTEGER PRIMARY KEY)');
        if(!sql.exec('SELECT 1 FROM assignments LIMIT 1').toArray().length){
          this.transaction(()=>{for(let id=1;id<=240;id++)sql.exec('INSERT INTO assignments VALUES(?)',id);});
        }
        this.original=tokenId=>{
          const artwork={tokenId,crateTokenId:'111112',category:'egg',name:'Egg #'+tokenId,
            image:'https://cdn.lil.org/nft/111k/eggs/'+tokenId+'.png',aspectRatio:{width:1,height:1},
            observation:{transactionHash:'0x'+'3'.repeat(64),blockHash:'0x'+'4'.repeat(64),blockNumber:101}};
          const metadataJson=JSON.stringify({name:artwork.name,image:artwork.image,category:'egg',attributes:[]})+String.fromCharCode(10);
          return {tokenId,category:'egg',assetId:Number(tokenId),assignmentRevision:1,metadataRevision:2,artwork,metadataJson,
            targetSha256:hash(metadataJson),expectedJsons:[metadataJson],allowMissing:false,migration:false};
        };
        this.owner=new EthereumOwnerHatchingStore(sql,this.transaction,{canonical:this.original,originForToken:tokenId=>({category:'egg',assetId:Number(tokenId)}),
          build:(tokenId,asset,original)=>{
            const artwork={...original.artwork,category:asset.category,name:'Painting #'+asset.assetId,image:'https://cdn.lil.org/nft/111k/paintings/'+asset.assetId+'.png'};
            return {artwork,metadataJson:JSON.stringify({name:artwork.name,image:artwork.image,category:asset.category,attributes:[]})+String.fromCharCode(10)};
          },takeOrdinary:()=>({origin:{category:'painting',assetId:1},effective:{category:'painting',assetId:1}}),
          transitionSlot:()=>{},releaseReplacement:()=>{},
          freshEggAvailable:id=>id>=55304&&id<=76700,eligibleEgg:()=>true},()=>0);
        this.owner.initialize();
        sql.exec("CREATE TABLE IF NOT EXISTS owner_hatching_preparations (batch_id TEXT PRIMARY KEY,request_json TEXT,block_number INTEGER,block_hash TEXT,total INTEGER,scanned INTEGER,catalog_revision INTEGER,phase TEXT,candidates INTEGER,verification_cursor TEXT,verification_passes INTEGER,observation_until_ms INTEGER)");
        if(!sql.exec('SELECT 1 FROM owner_hatching_preparations').toArray().length) this.transaction(()=>{
          const {batchId,sourceSha256,readyCount,grailIds,freshEggIds}=frozen;
          this.owner.prepare({batchId,sourceSha256,readyCount,freshEggIds,
            candidateTokenIds:Array.from({length:readyCount},(_,i)=>String(i+1)),
            grails:grailIds.map(assetId=>({category:'animated',assetId,attributesJson:'[]'}))});
          sql.exec("INSERT INTO owner_hatching_preparations VALUES(?,?,500,?,240,240,1,'complete',240,NULL,2,0)",
            batchId,JSON.stringify(frozen),'0x'+'1'.repeat(64));
        });
        this.open();
      }
      open(){
        this.operations=new EthereumOwnerHatchingOperations({env:this.env,sql:this.ctx.storage.sql,transaction:this.transaction,
          store:{catalogUpdate:{ownerHatching:this.owner,reader:{pools:()=>[{available:111111-240,total:111111}]}}},
          requireCurrent:async()=>{},wake:async()=>{}});
      }
      async run(action){
        if(action==='reopen'){this.open();action='status';}
        if(action==='hatch'){
          const tokenId=this.ctx.storage.sql.exec('SELECT token_id FROM owner_hatching_tokens WHERE grail_asset_id IS NULL LIMIT 1').one().token_id;
          this.owner.hatch(tokenId,now);action='status';
        }
        if(action==='enrich'||action==='recover-traits'){
          if(action==='recover-traits'){traitsUnavailable=false;now+=300000;}
          for(const row of this.owner.enrichmentPage(now)){
            try{
              const attributes=JSON.parse(await fetchRevealAttributePayload(row.category,row.assetId,AbortSignal.timeout(20000),fetch,getRevealCatalog('111k-v9')));
              this.owner.acceptEnrichment(row.tokenId,row.metadataRevision,JSON.stringify({...JSON.parse(row.baseJson),attributes})+String.fromCharCode(10));
            }catch{this.owner.failEnrichment(row.tokenId,row.metadataRevision,now,'source-unavailable');}
          }
          action='status';
        }
        if(action==='remove-metadata'||action==='restore-metadata'){
          const tokenId=this.ctx.storage.sql.exec('SELECT token_id FROM owner_hatching_tokens ORDER BY CAST(token_id AS INTEGER) LIMIT 1 OFFSET 16').one().token_id;
          const key='111k/'+tokenId+'.json';
          if(action==='remove-metadata')await this.env.ETHEREUM_REVEAL_METADATA.delete(key);
          else await this.env.ETHEREUM_REVEAL_METADATA.put(key,this.owner.reader.canonical(tokenId).metadataJson,
            {httpMetadata:{contentType:'application/json; charset=utf-8',cacheControl:'no-store'}});
          action='status';
        }
        if(action==='publish'){
          let jobs;
          while((jobs=this.owner.claimPublications(now,8)).length){
            for(const job of jobs)await this.env.ETHEREUM_REVEAL_METADATA.put('111k/'+job.token_id+'.json',job.metadata_json,
              {httpMetadata:{contentType:'application/json; charset=utf-8',cacheControl:'no-store'}});
            this.owner.completePublications(jobs.map(job=>({job,status:'published'})),now);
          }
          action='status';
        }
        if(action==='evidence')return {
          added:this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('owner_hatching_activation','owner_hatching_candidates','owner_hatching_trait_staging','owner_hatching_activation_candidates','owner_hatching_verification')").one().n,
          tokens:this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM owner_hatching_tokens').one().n,
          passes:this.ctx.storage.sql.exec('SELECT verification_passes AS n FROM owner_hatching_preparations').one().n};
        return this.operations.run(deployment,{...identity,action});
      }
    }
    export default {async fetch(request,env){try{return Response.json(await env.PREPARATION.getByName('fixture').run(new URL(request.url).pathname.slice(1)));}
      catch(error){return Response.json({error:error.message},{status:409});}}};
  `;
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: 'owner-hatching-operations-native.ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', external: ['cloudflare:workers', 'node:*'] });
  const worker = 'owner-hatching-operations-native';
  const runtime = new Miniflare({ workers: [{ config: { name: worker, compatibilityDate: '2026-08-08', compatibilityFlags: ['nodejs_compat'],
    manifest: { mainModule: 'worker.mjs', modulesRoot: resolve('.'), modules: { 'worker.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } } },
    env: { PREPARATION: { type: 'durable-object', worker, exportName: 'Preparation' },
      ETHEREUM_REVEAL_METADATA: { type: 'r2', name: 'owner-hatching-operations-metadata' } },
    exports: { Preparation: { type: 'durable-object', storage: 'sqlite' } },
  } }] });
  const request = async <T = OwnerHatchingMaintenanceResult>(action: string, status = 200): Promise<T> => {
    const response = await runtime.dispatchFetch(`https://owner-native.test/${action}`);
    const body = await response.json() as T & { error?: string };
    assert.equal(response.status, status, body.error ?? action);
    return body;
  };
  try {
    for (const action of ['begin', 'scan', 'refresh-scan', 'stage', 'activate', 'refresh-activation', 'complete']) {
      assert.match((await request<{ error: string }>(action, 409)).error, /Use mixed allocation/);
    }
    const completed = await request('publish');
    assert.equal(completed.published, 118);
    assert.equal(completed.complete, true);
    assert.equal(completed.staged, 9);
    assert.equal('grailIds' in completed, false);
    assert.equal('candidateTokenIds' in completed, false);
    assert.deepEqual(await request('evidence'), { added: 0, tokens: 118, passes: 2 });
    assert.deepEqual(await request('reopen'), completed);
    const firstPage = await request('verify');
    assert.equal(firstPage.complete, true);
    assert.equal(firstPage.phase, 'complete');
    assert.notEqual(firstPage.verificationCursor, null);
    await request('remove-metadata');
    assert.match((await request<{ error: string }>('verify', 409)).error, /missing or oversized/);
    assert.deepEqual(await request('reopen'), firstPage);
    await request('restore-metadata');
    while ((await request('verify')).verificationCursor !== null) {}
    assert.deepEqual(await request('status'), completed);
    assert.notEqual((await request('verify')).verificationCursor, null);
    while ((await request('verify')).verificationCursor !== null) {}
    assert.deepEqual(await request('status'), completed);
    assert.deepEqual(await request('evidence'), { added: 0, tokens: 118, passes: 4 });
    const hatched = await request('hatch');
    assert.equal(hatched.phase, 'complete');
    assert.equal(hatched.hatched, 1);
    assert.equal(hatched.pendingEnrichment, 1);
    assert.equal(hatched.failedEnrichment, 0);
    const basePublished = await request('publish');
    assert.equal(basePublished.published, 118);
    assert.equal(basePublished.retrying, 0);
    assert.match((await request<{ error: string }>('verify', 409)).error, /enrichment is incomplete/);
    const failed = await request('enrich');
    assert.equal(failed.pendingEnrichment, 1);
    assert.equal(failed.failedEnrichment, 1);
    assert.match((await request<{ error: string }>('verify', 409)).error, /failed trait enrichments/);
    assert.equal((await request('reopen')).phase, 'complete');
    const recovered = await request('recover-traits');
    assert.equal(recovered.pendingEnrichment, 0);
    assert.equal(recovered.failedEnrichment, 0);
    await request('publish');
    assert.notEqual((await request('verify')).verificationCursor, null);
    while ((await request('verify')).verificationCursor !== null) {}
    assert.equal((await request('status')).complete, true);
    assert.deepEqual(await request('evidence'), { added: 0, tokens: 118, passes: 5 });
  } finally { await runtime.dispose(); }
});
