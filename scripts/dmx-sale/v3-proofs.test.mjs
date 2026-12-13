import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {encodeAbiParameters,keccak256,toHex} from 'viem';
import {dmxDiscountLeaf,validDmxDiscountQuote} from '../../shared/ethereum/dmxDiscounts.ts';
import {dmxOffers} from '../../cloud/workers/api/src/dmxDiscountOffers.ts';
import {buildProofs,storeProofs} from './v3-proofs.mjs';

test('stage and verify immutable V3 tier lists, serve the best eligible offer and preserve shared usage', async t=>{
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync(new URL('../../cloud/workers/api/ops-migrations/0038_dmx_discount_proofs.sql',import.meta.url),'utf8'));
  const operator = {query:sql=>db.prepare(sql).all()};
  const worker = {prepare:sql=>({bind:(...values)=>({first:async()=>db.prepare(sql).get(...values)})})};
  const controller = toHex(9000,{size:20});
  const wallets = Array.from({length:101},(_,i)=>toHex(10+i,{size:20}));
  const wallet = wallets[5];
  assert.equal(dmxDiscountLeaf(1,controller,1,wallet),keccak256(keccak256(encodeAbiParameters(
    ['uint256','address','uint256','address'].map(type=>({type})),[1n,controller,1n,wallet]))));
  const a = buildProofs(controller,0,[...wallets,wallet]);
  const b = buildProofs(controller,1,[wallet]);
  assert.equal(a.addresses.length,101);
  assert.deepEqual(buildProofs(controller,0,wallets.reverse()),a);
  assert.throws(()=>buildProofs(controller,8,wallets));
  assert.throws(()=>buildProofs(controller,0,['invalid']));
  for(const dataset of [a,b]) {
    assert.throws(()=>storeProofs(operator,dataset));
    storeProofs(operator,dataset,true);
    storeProofs(operator,dataset,true);
  }
  const tiers = [[a.root,75n,10n,true,2n],[b.root,50n,3n,true,2n],...Array(6).fill(['',0n,0n,false,0n])];
  const quote = {chainId:1,wallet,controllerAddress:controller,priceWei:'100',blockNumber:1,blockHash:toHex(1,{size:32}),
    revision:'9',allowance:4,used:1,remaining:25};
  const offers = await dmxOffers(worker,quote,10,tiers);
  assert.deepEqual(offers.map(o=>[o.tierId,o.maxQuantity]),[[1,1],[0,3]]);
  const validate = proposals=>validDmxDiscountQuote({...quote,offers:proposals},quote,wallet);
  assert.equal(validDmxDiscountQuote({...quote,offers,blockHash:'0x01'},quote,wallet),false);
  assert.ok(validate(offers));
  assert.ok(!validate(offers.toReversed()));
  assert.ok(!validate([{...offers[0],tierId:0}]));
  assert.ok(!validate([{...offers[0],maxQuantity:4}]));
  assert.deepEqual(await dmxOffers(worker,{...quote,used:5},10,tiers),[]);
  assert.deepEqual(await dmxOffers(worker,{...quote,wallet:toHex(9999,{size:20})},10,tiers),[]);
  db.exec('DELETE FROM dmx_discount_proofs WHERE tier_id=0');
  await assert.rejects(dmxOffers(worker,quote,10,tiers),/verify/);
});
