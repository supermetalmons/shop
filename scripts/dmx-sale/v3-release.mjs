import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {formatEther, getContractAddress, keccak256, zeroAddress} from 'viem';
import {privateDirectory} from '../tarot/claimLinks.ts';
import {withMetadataLock} from '../ethereum-metadata/lock.ts';
import {createD1MaintenanceRunner} from '../shared/d1MaintenanceRunner.ts';
import {withDmxMainnetMaintenance} from '../shared/dmxMainnetFeeCommitments.ts';
import {DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS} from '../../shared/ethereum/dmxStripe.ts';
import {admin, collection, digest, mainnetProvider, root, sameBlock, safeMainnetFailure} from './mainnet-state.mjs';
import {buildInput} from './controller-build.mjs';
import {replacementJournal} from './adminNonce.mjs';
import {mainnetFeeQuote, readAttempts, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {budget, fundingLimit, fundingQuote, executeV3, fundV3, availableBudget} from './v3-transactions.mjs';
import {allocator, calldata, deploymentData, openingData, poolHash, price, snapshotV2, v2} from './v3-inventory.mjs';
import {checkV2Drain} from './v3-drain.mjs';
import {frozenV3Source, requireV3SourceVerification, verifyV3SourceDeployment} from './v3-source.mjs';

export const directory = resolve(root,'.operations/dmx-sale-mainnet-v3');
const journal = replacementJournal(directory);
const lockPath = resolve(root,'.operations/dmx-sale-mainnet-public-v1/.mainnet.lock');
const getBlock = (client,blockTag='latest')=>client.getBlock({blockTag});

export function validateRehearsal(fork, artifact, now = Date.now()) {
  assert.equal(fork.mode,'local-anvil-dmx-v3');
  assert.equal(fork.publicWrites,0);
  assert.equal(fork.realSigningKeysUsed,false);
  assert.equal(fork.creationHash,keccak256(deploymentData(artifact)));
  const age = now-Date.parse(fork.checkedAt);
  assert.ok(age>=0 && age<24*3600_000,'Rehearse at a fresh finalized block');
  for(const name of ['deploy','nominate','switch','cancel','resumeV2','configure','discount','regular','allocate','v3Claim','redeem']) {
    assert.ok(Number.isSafeInteger(fork.gas[name]?.estimate) && fork.gas[name].estimate>0);
  }
  if(fork.original.unclaimed) assert.ok(fork.legacyClaim);
}

async function prepare(client, file) {
  const {artifact,standardInput} = buildInput('DMXSaleControllerV3');
  const fork = JSON.parse(readFileSync(file,'utf8'));
  validateRehearsal(fork,artifact);
  const [latest,final,nonce,pending,fees,balance] = await Promise.all([
    getBlock(client),getBlock(client,'finalized'),client.getTransactionCount({address:admin}),
    client.getTransactionCount({address:admin,blockTag:'pending'}),mainnetFeeQuote(client),client.getBalance({address:admin})]);
  assert.equal(nonce,pending);
  assert.ok(BigInt(fork.original.block)<=final.number);
  await sameBlock(client,{number:BigInt(fork.original.block),hash:fork.original.blockHash});
  const address=getContractAddress({from:admin,nonce:BigInt(nonce)}).toLowerCase();
  assert.equal(address,fork.controller,'Repeat rehearsal after administrator nonce change');
  assert.ok(!await client.getCode({address}));
  const {summary} = await snapshotV2(client,latest);
  const deployGas = await client.estimateGas({account:admin,data:deploymentData(artifact)});
  const estimated = (deployGas+BigInt(fork.gas.nominate.estimate+fork.gas.switch.estimate)+21000n)*
    (BigInt(fees.baseFeePerGas)+BigInt(fees.maxPriorityFeePerGas));
  assert.ok(estimated<budget,'Wait for lower gas before funding');
  const source = {chainId:1,collection,admin,predecessor:v2,address,nonce,allocator,poolHash,unitPriceWei:price.toString(),
    maximumFeeWei:budget.toString(),funding:fundingQuote(balance),artifactHash:digest(artifact),compilerInputHash:digest(standardInput),
    runtimeKeccak256:fork.runtimeHash,creationHash:fork.creationHash,forkHash:digest(fork)};
  journal.save('controller-artifact',artifact);
  journal.save('compiler-input',standardInput);
  journal.save('rehearsal',fork);
  journal.save('source',source);
  frozenV3Source(journal);
  return {address,planId:digest(source),summary,deployGas:String(deployGas),estimatedGasCostETH:formatEther(estimated),
    maximumCostETH:formatEther(budget),adminBalanceETH:formatEther(balance),topUpETH:formatEther(BigInt(source.funding.topUpWei))};
}

function loadPlan(planId) {
  const {artifact,source} = frozenV3Source(journal);
  assert.equal(planId,digest(source),'Use the original V3 plan ID');
  assert.equal(source.address,getContractAddress({from:admin,nonce:BigInt(source.nonce)}).toLowerCase());
  assert.equal(source.maximumFeeWei,budget.toString());
  assert.equal(source.creationHash,keccak256(deploymentData(artifact)));
  assert.equal(source.forkHash,digest(journal.record('rehearsal')));
  return {artifact,source};
}

async function requireClosedV3(client, source, artifact) {
  const block=await getBlock(client);
  const expected = {owner:admin,pendingOwner:zeroAddress,collection,predecessor:v2,allocationOperator:allocator,
    originalPoolHash:poolHash,remaining:0n,initialCount:0n,allocatedCount:0n,PRICE:price,saleOpen:false,
    discountsPaused:true,pricingRevision:1n};
  const values = await client.multicall({allowFailure:false,blockNumber:block.number,contracts:
    Object.keys(expected).map(functionName=>({address:source.address,abi:artifact.abi,functionName}))});
  assert.deepEqual(values.map(value=>typeof value==='string'?value.toLowerCase():value),Object.values(expected));
  assert.equal(keccak256(await client.getCode({address:source.address,blockNumber:block.number})),source.runtimeKeccak256);
  await sameBlock(client,block);
}

async function deployController(client,source,artifact) {
  const check = async step=>{
    assert.equal(step.nonce,source.nonce);
    assert.ok(!await client.getCode({address:source.address}));
    const stock = await snapshotV2(client,await getBlock(client),{history:false});
    assert.ok(stock.summary.remaining>0);
    assert.ok(await client.getBalance({address:admin})>=budget,'Resolve the top-up before deployment');
  };
  const proof=await executeV3({client,journal,directory,name:'deploy',to:null,data:deploymentData(artifact),check});
  const deployed = await verifyV3SourceDeployment(client,journal,frozenV3Source(journal));
  assert.equal(deployed.runtimeKeccak256,source.runtimeKeccak256);
  await requireClosedV3(client,source,artifact);
  return {address:source.address,proof};
}

export async function storefront() {
  const response=await fetch('https://api.mons.shop/ethereum/dmx-sale/mainnet/config',
    {headers:{Origin:'https://mons.shop'},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
  assert.ok(response.ok,'Storefront configuration unavailable');
  const value=await response.json();
  assert.equal(value.chainId,1);
  assert.equal(value.collectionAddress,collection);
  assert.equal(value.storefrontVisible,true);
  assert.equal(value.priceWei,price.toString());
  return value;
}

async function verifyStage(client,source,artifact) {
  const proof=await verifyMainnetAttempt(client,readAttempts('deploy',journal),true);
  assert.ok(proof,'Waiting for finalized V3 deployment');
  requireV3SourceVerification(journal,proof,source.runtimeKeccak256);
  const [settings,shop] = await Promise.all([withDmxMainnetMaintenance(binding=>binding.v3Readiness()),
    storefront(),requireClosedV3(client,source,artifact)]);
  assert.deepEqual(settings,{controllerAddress:source.address,version:'3',deploymentBlock:proof.block,
    deploymentBlockHash:proof.blockHash,stripeEnabled:false,stripeUnitAmountCents:DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS});
  assert.ok(shop.saleOpen && shop.controllerAddress===v2 && !shop.stripeCheckout?.enabled);
}

function checkAllocation(snapshot,drain) {
  assert.equal(drain.unresolved,0);
  assert.equal(drain.controller,v2);
  assert.equal(snapshot.allocatedIdsHash,drain.allocatedIdsHash);
  assert.equal(snapshot.allocatedCount,drain.allocatedCount);
}

export function admission(db, target) {
  const [state]=db.query('SELECT paused, revision FROM dmx_mainnet_checkout_admission WHERE singleton=1');
  assert.ok([0,1].includes(state?.paused) && Number.isSafeInteger(state.revision) && state.revision>0);
  if (target===undefined || target===state.paused) return state;
  assert.ok(target===0 || target===1);
  const [updated]=db.query(`UPDATE dmx_mainnet_checkout_admission SET paused=${target},revision=revision+1
    WHERE singleton=1 AND revision=${state.revision} RETURNING paused,revision`);
  assert.equal(updated?.paused,target,'Checkout admission changed concurrently');
  return updated;
}

async function checkoutControl(client,source,artifact,action) {
  const db=createD1MaintenanceRunner('ops');
  const [settings,shop]=await Promise.all([withDmxMainnetMaintenance(b=>b.v3Readiness()),storefront()]);
  assert.equal(settings.stripeUnitAmountCents,DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS);
  assert.equal(shop.controllerAddress,settings.controllerAddress);
  assert.ok(shop.saleOpen);
  if (action==='pause') {
    assert.equal(settings.controllerAddress,v2);
    assert.equal(settings.version,'2');
    const proof=await verifyMainnetAttempt(client,readAttempts('deploy',journal),true);
    assert.ok(proof,'Waiting for deployment finality');
    requireV3SourceVerification(journal,proof,source.runtimeKeccak256);
    await requireClosedV3(client,source,artifact);
    const fees=await mainnetFeeQuote(client);
    const left=budget-BigInt(proof.feeWei)-fundingLimit;
    assert.ok(5_000_000n*(BigInt(fees.baseFeePerGas)+BigInt(fees.maxPriorityFeePerGas))<=left,'Wait for gas headroom');
  } else {
    if (settings.controllerAddress===v2) {
      assert.ok(!journal.has('nominate-signed'),'Reconcile nomination before restoring checkout');
    } else {
      assert.equal(settings.controllerAddress,source.address);
      assert.equal(shop.v3,true);
      assert.ok(await verifyMainnetAttempt(client,readAttempts('switch',journal)));
    }
    const readiness=await withDmxMainnetMaintenance(b=>b.stagedCheckoutReadiness());
    assert.equal(readiness.ready,true,'Checkout readiness check failed');
  }
  const updated=admission(db,action==='pause'?1:0);
  journal.save('admission-'+updated.revision,{...updated,controller:settings.controllerAddress});
  return updated;
}

async function switchController(client,source,artifact) {
  const to=source.address;
  const db=createD1MaintenanceRunner('ops');
  let latestCheck;
  const requireDrain=async()=>{
    const state=admission(db);
    assert.equal(state.paused,1);
    if (latestCheck && latestCheck.revision===state.revision && Date.now()-latestCheck.observedAtMs<45000) return latestCheck;
    await verifyStage(client,source,artifact);
    const [drain,live]=await Promise.all([checkV2Drain({client}),snapshotV2(client,await getBlock(client))]);
    checkAllocation(live.summary,drain);
    const initial=journal.record('drain-cycle-'+state.revision+'-'+drain.allocatedIdsHash);
    assert.ok(drain.observedAtMs-initial.observedAtMs>=300000,'Repeat the drain check after the scheduler interval');
    checkAllocation(live.summary,initial);
    assert.deepEqual(admission(db),state);
    journal.save('before-'+drain.observedAtMs,{drain,summary:live.summary});
    latestCheck={...drain,revision:state.revision};
    return latestCheck;
  };
  const nomination=await executeV3({client,journal,directory,name:'nominate',to:v2,
    data:calldata(artifact.abi,'transferCollectionOwnership',[to]),check:async step=>{
      assert.equal(step.nonce,source.nonce+1);
      const drained=await requireDrain();
      const [quote,left,balance] = await Promise.all([mainnetFeeQuote(client),availableBudget(client,journal,'nominate'),
        client.getBalance({address:admin}), requireClosedV3(client,source,artifact)]);
      const earlier=await verifyMainnetAttempt(client,readAttempts('deploy',journal),true);
      const funding=journal.has('fund-unneeded')?0n:BigInt((await verifyMainnetAttempt(client,readAttempts('fund',journal),true)).feeWei);
      const room=budget-BigInt(earlier.feeWei)-funding-left;
      const projected=4_400_000n*(BigInt(quote.baseFeePerGas)+BigInt(quote.maxPriorityFeePerGas));
      assert.ok(projected*11n/10n<=room && balance>=room+left,'Insufficient fee headroom to start the pause');
      const {summary}=await snapshotV2(client,await getBlock(client),{history:false});
      checkAllocation(summary,drained);
    }});
  let snapshot;
  if (!journal.has('switch-signed')) {
    const block=await client.getBlock({blockNumber:BigInt(nomination.block)});
    assert.equal(block.hash,nomination.blockHash);
    const {summary}=await snapshotV2(client,block,{nominated:to});
    checkAllocation(summary,journal.record('drained-'+summary.allocatedIdsHash));
    journal.save('import-'+nomination.blockHash,summary);
    snapshot=summary;
  } else snapshot=journal.record('import-'+nomination.blockHash);
  const proof=await executeV3({client,journal,directory,name:'switch',to,
    data:openingData(artifact,snapshot.freeHash),check:async step=>{
      assert.equal(step.nonce,source.nonce+2);
      await sameBlock(client,{number:BigInt(snapshot.block),hash:snapshot.blockHash});
      await requireClosedV3(client,source,artifact);
    }});
  return {nomination,proof,stockAtHandoff:snapshot.remaining};
}

export async function runV3(action,arg,client=mainnetProvider()) {
  privateDirectory(directory,root,action==='prepare'?'create':'existing');
  assert.equal(await client.getChainId(),1);
  if (action==='prepare') return prepare(client,arg);
  const {source,artifact}=loadPlan(arg);
  if (action==='fund') {
    if (!journal.has('fund-signed')) {
      validateRehearsal(journal.record('rehearsal'),artifact);
      const settings = await withDmxMainnetMaintenance(binding=>binding.v3Readiness());
      assert.ok(settings.version==='2' && settings.controllerAddress===v2 && settings.stripeEnabled);
    }
    return fundV3(client,journal,directory,source);
  }
  if (action==='deploy') return deployController(client,source,artifact);
  if (action==='pause' || action==='resume') return checkoutControl(client,source,artifact,action);
  if (action==='drain' || action==='stage') {
    const proof=await verifyMainnetAttempt(client,readAttempts('deploy',journal),true);
    assert.ok(proof,'Wait for deployment finality');
    requireV3SourceVerification(journal,proof,source.runtimeKeccak256);
    const db=createD1MaintenanceRunner('ops');
    const state=admission(db);
    assert.equal(state.paused,1);
    const drained=await checkV2Drain({client});
    assert.deepEqual(admission(db),state);
    const cycle='drain-cycle-'+state.revision+'-'+drained.allocatedIdsHash;
    const key='drained-'+drained.allocatedIdsHash;
    if (!journal.has(cycle)) journal.save(cycle,drained);
    if (!journal.has(key)) journal.save(key,drained);
    if (action==='stage') {
      await requireClosedV3(client,source,artifact);
      const [entry]=db.query(`SELECT visible FROM dmx_mainnet_storefront WHERE controller_address='${source.address}'`);
      assert.equal(entry?.visible,1,'Stage V3 storefront visibility first');
      const path=resolve(root,'cloud/workers/api/vars.json');
      const text=readFileSync(path,'utf8');
      const vars=JSON.parse(text);
      assert.equal(vars.ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS,collection);
      assert.ok([v2,source.address].includes(vars.ETHEREUM_DMX_MAINNET_SALE_ADDRESS));
      assert.equal(vars.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED,'true');
      assert.equal(vars.ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS,String(DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS));
      const bindings={ETHEREUM_DMX_MAINNET_SALE_ADDRESS:source.address,ETHEREUM_DMX_MAINNET_SALE_VERSION:'3',
        ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK:String(proof.block),ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH:proof.blockHash};
      journal.save('bindings',bindings);
      assert.equal(readFileSync(path,'utf8'),text);
      writeFileSync(path,JSON.stringify({...vars,...bindings},null,2)+'\n');
    }
    return drained;
  }
  if (action==='switch') return switchController(client,source,artifact);
  throw new Error('Expected prepare, fund, deploy, pause, drain, stage, switch or resume');
}

if(import.meta.main) {
  const [action,arg,...extra]=process.argv.slice(2);
  assert.equal(extra.length,0);
  await withMetadataLock(lockPath,()=>runV3(action,arg)).then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(error=>{console.error(safeMainnetFailure(error),error.stack?.split('\n').find(l=>l.includes('v3-release.mjs:')));process.exitCode=1;});
}
