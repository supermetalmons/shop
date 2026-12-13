import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {decodeFunctionResult, keccak256, parseEventLogs, toHex, zeroAddress} from 'viem';
import {generatePrivateKey} from 'viem/accounts';
import {startAnvil} from '../../cloud/workers/api/runtime-test/anvil.ts';
import {dmxDiscountLeaf} from '../../shared/ethereum/dmxDiscounts.ts';
import {ethereumSignerAddress, signDigest} from '../../shared/ethereum/crypto.ts';
import {tarotClaimDigest, dmxRedemptionDigest} from '../../shared/ethereum/tarotCrypto.ts';
import {dmxRedemptionReceiptTokenId, encodeDmxRedeem} from '../../shared/ethereum/dmx.ts';
import {redemptionReadOnlyProxy} from '../dmx-redemption/fork.mjs';
import {matchingRuntime} from '../../onchain/ethereum/scripts/pre111k-deployment.mjs';
import {buildInput, root, transactionGasCap} from './controller-build.mjs';
import {admin, collection, mainnetProvider, reservedIds, sameBlock, safeMainnetFailure} from './mainnet-state.mjs';
import {localForkRpc} from './mainnet-v2-fork.mjs';
import {v2, price, allocator, nftAbi, calldata, deploymentData, openingData, snapshotV2} from './v3-inventory.mjs';

export async function rehearseV3(provider = mainnetProvider()) {
  const anchor = await provider.getBlock({blockTag:'finalized'});
  const snapshot = await snapshotV2(provider, anchor);
  const {artifact} = buildInput('DMXSaleControllerV3');
  const proxy = await redemptionReadOnlyProxy(provider);
  let anvil;
  try {
    anvil = await startAnvil({chainId:1, hardfork:'osaka', enableTxGasLimit:true, rpcTimeoutMs:180000});
    const rpc = localForkRpc(anvil);
    await rpc('anvil_reset', [{forking:{jsonRpcUrl:proxy.rpcUrl,blockNumber:Number(anchor.number)}}]);
    assert.equal((await rpc('eth_getBlockByNumber',['latest',false])).hash,anchor.hash);
    const buyer = '0x'+'a11ce'.padStart(40,'0');
    const gas = {};
    const send = async (label,from,to,data,value=0n) => {
      const tx = {from,...(to && {to}),data,value:toHex(value)};
      const estimate = BigInt(await rpc('eth_estimateGas',[tx]));
      assert.ok(estimate < transactionGasCap);
      const hash = await rpc('eth_sendTransaction',[{...tx,gas:toHex(transactionGasCap)}]);
      for (let i=0;i<200;i++) {
        const receipt = await rpc('eth_getTransactionReceipt',[hash]);
        if (!receipt) { await delay(25); continue; }
        assert.equal(receipt.status,'0x1',label);
        gas[label] = {estimate:Number(estimate),used:Number(BigInt(receipt.gasUsed))};
        return receipt;
      }
      throw new Error('Missing local receipt');
    };
    const call = (to,name,args=[]) => calldata(to===collection ? nftAbi : artifact.abi,name,args);
    const view = async (to,functionName,args=[]) => decodeFunctionResult({abi:to===collection?nftAbi:artifact.abi,functionName,
      data:await rpc('eth_call',[{to,data:call(to,functionName,args)},'latest'])});
    const expectRevert = (to,from,name,args=[],value=0n) => assert.rejects(
      rpc('eth_call',[{to,from,value:toHex(value),data:call(to,name,args)},'latest']),/revert/i);
    for (const account of [admin,buyer,allocator]) {
      await rpc('anvil_impersonateAccount',[account]);
      await rpc('anvil_setBalance',[account,toHex(100n*10n**18n)]);
    }
    const v3 = (await send('deploy',admin,null,deploymentData(artifact))).contractAddress;
    const runtime = await rpc('eth_getCode',[v3,'latest']);
    assert.ok(matchingRuntime(artifact.deployedBytecode.object,runtime,artifact.deployedBytecode.immutableReferences));
    assert.equal(await view(v3,'saleOpen'),false);
    assert.equal(await view(v3,'remaining'),0n);
    assert.equal(await view(v3,'pricingRevision'),1n);
    assert.equal(await view(v3,'discountsPaused'),true);
    const before = await rpc('eth_getBalance',[v2,'latest']);
    const nominate = () => send('nominate',admin,v2,call(v2,'transferCollectionOwnership',[v3]));
    const checkpoint = await rpc('evm_snapshot');
    await nominate();
    await send('cancel',admin,v2,call(v2,'transferCollectionOwnership',[zeroAddress]));
    await send('resumeV2',admin,v2,call(v2,'setSaleOpen',[true]));
    assert.equal(await view(v2,'saleOpen'),true);
    assert.equal(await rpc('evm_revert',[checkpoint]),true);
    await nominate();
    assert.equal(await view(v2,'saleOpen'),false);
    assert.equal((await view(collection,'pendingOwner')).toLowerCase(),v3);
    await expectRevert(v2,buyer,'buy',[1n],price);
    for(let i=0;i<reservedIds.length;i+=16) {
      await Promise.all(reservedIds.slice(i,i+16).map(id=>view(v2,'allocationOrderOf',[BigInt(id)])));
    }
    await send('switch',admin,v3,openingData(artifact,snapshot.summary.freeHash));
    assert.equal((await view(collection,'owner')).toLowerCase(),v3);
    assert.equal(await view(collection,'pendingOwner'),zeroAddress);
    assert.equal(await view(v3,'initialPoolHash'),snapshot.summary.freeHash);
    assert.equal(await view(v3,'remaining'),BigInt(snapshot.summary.remaining));
    assert.equal(await view(v3,'saleOpen'),true);
    assert.equal(await view(collection,'mintingPaused'),false);
    assert.equal(await view(collection,'redemptionsPaused'),false);
    assert.equal(await view(collection,'quoteSigner'),snapshot.signer);
    assert.equal(await view(collection,'renderer'),snapshot.renderer);
    assert.equal(await rpc('eth_getBalance',[v2,'latest']),before);
    await expectRevert(v2,admin,'setSaleOpen',[true]);
    const configure = (revision,active) => call(v3,'configure',[revision,price,1n,10n,false,[0,1].map(i=>({
      tierId:BigInt(i),root:dmxDiscountLeaf(1,v3,i,buyer),unitPriceWei:price/BigInt(i+2),cap:5n,enabled:active}))]);
    await send('configure',admin,v3,configure(1n,true));
    const purchase = await send('discount',buyer,v3,call(v3,'buyDiscounted',[1n,1n,2n,[]]),price/3n);
    const events = name => parseEventLogs({abi:artifact.abi,logs:purchase.logs,eventName:name});
    const [card] = events('CardsPurchased')[0].args.cardIds;
    assert.equal(events('DiscountApplied')[0].args.revision,2n);
    assert.equal((await view(collection,'ownerOf',[card])).toLowerCase(),buyer);
    assert.equal((await view(collection,'ownerOf',[card+999999n])).toLowerCase(),v3);
    await expectRevert(v3,buyer,'buyDiscounted',[1n,0n,2n,[]],price/2n);
    await send('deactivate',admin,v3,configure(2n,false));
    assert.equal(await view(v3,'discountUsed',[buyer]),1n);
    const quantity = BigInt(Math.min(15,snapshot.summary.remaining-2));
    assert.ok(quantity>0n, 'Use a low-stock rehearsal fixture');
    await send('regular',buyer,v3,call(v3,'buy',[quantity]),quantity*price);
    const order = keccak256(toHex('v3-local-order'));
    const allocated = BigInt(Math.min(15,snapshot.summary.remaining-Number(quantity)-1));
    await send('allocate',allocator,v3,call(v3,'allocatePaidOrder',[order,allocated]));
    const [paid] = await view(v3,'allocatedCards',[order]);
    assert.equal(await view(collection,'issued',[paid]),false);
    assert.equal(await view(v3,'remaining'),BigInt(snapshot.summary.remaining)-1n-quantity-allocated);
    const key = generatePrivateKey();
    await send('localSigner',admin,v3,call(v3,'setQuoteSigner',[ethereumSignerAddress(key)]));
    const deadline = BigInt((await rpc('eth_getBlockByNumber',['latest',false])).timestamp)+590n;
    const legacy = snapshot.inventory.unclaimed[0];
    for (const id of [paid,...(legacy?[BigInt(legacy)]:[])]) {
      const signature = signDigest(key,tarotClaimDigest({chainId:1,contractAddress:collection,tokenId:Number(id),wallet:buyer,deadline}));
      await send(id===paid?'v3Claim':'v2Claim',allocator,collection,call(collection,'claimTo',[buyer,id,deadline,signature]));
      assert.equal((await view(collection,'ownerOf',[id+999999n])).toLowerCase(),buyer);
    }
    const quote = {orderId:BigInt(Date.now()),wallet:buyer,recipient:buyer,fee:0n,deadline,configId:0n};
    const inputs = [card,...(legacy?[BigInt(legacy)]:[])];
    const signature = signDigest(key,dmxRedemptionDigest({...quote,chainId:1,contractAddress:collection,inputCardIds:inputs,outputCardIds:[]}));
    await send('redeem',buyer,collection,encodeDmxRedeem(inputs,[],quote,signature));
    for (const id of inputs) {
      assert.equal(await view(collection,'issued',[id]),true);
      assert.equal((await view(collection,'ownerOf',[dmxRedemptionReceiptTokenId(id)])).toLowerCase(),buyer);
    }
    await send('restoreSigner',admin,v3,call(v3,'setQuoteSigner',[snapshot.signer]));
    await sameBlock(provider,anchor);
    const result = {mode:'local-anvil-dmx-v3',checkedAt:new Date().toISOString(),publicWrites:0,realSigningKeysUsed:false,
      original:snapshot.summary,creationHash:keccak256(deploymentData(artifact)),controller:v3,runtimeHash:keccak256(runtime),
      legacyClaim:!!legacy,gas};
    const dir = resolve(root,'.cache/dmx-sale-v3');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const file = resolve(dir,'rehearsal-'+Date.now()+'.json');
    writeFileSync(file,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
    return {file,...result};
  } finally {try {await anvil?.stop();} finally {proxy.stop();}}
}

if(import.meta.main) rehearseV3().then(console.log).catch(error=>{console.error(safeMainnetFailure(error),error.stack?.split('\n').find(l=>l.includes('v3-fork.mjs:')));process.exitCode=1;});
