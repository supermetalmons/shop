import assert from 'node:assert/strict';
import {concat, isAddress, keccak256, zeroAddress} from 'viem';
import {dmxDiscountLeaf, validDmxProof} from '../../shared/ethereum/dmxDiscounts.ts';

export function buildProofs(controller, tierId, wallets) {
  assert.ok(isAddress(controller) && controller !== zeroAddress && controller === controller.toLowerCase());
  assert.ok(Number.isInteger(tierId) && tierId >= 0 && tierId < 8);
  assert.ok(Array.isArray(wallets) && wallets.length > 0);
  const addresses = [...new Set(wallets.map(address => {
    assert.ok(typeof address === 'string' && isAddress(address) && address !== zeroAddress, 'Invalid wallet');
    return address.toLowerCase();
  }))].sort();
  const leaves = addresses.map(addr => dmxDiscountLeaf(1,controller,tierId,addr)).sort();
  const tree = new Array(2 * leaves.length - 1);
  leaves.forEach((leaf,i) => {tree[tree.length-1-i] = leaf;});
  for (let i=leaves.length-2; i>=0; i--) tree[i] = keccak256(concat([tree[2*i+1], tree[2*i+2]].sort()));
  const root = tree[0];
  const shards = Array.from({length:256},()=>({}));
  leaves.forEach((leaf,i) => {
    const proof = [];
    for (let j=tree.length-1-i; j>0; j=Math.floor((j-1)/2)) proof.push(tree[j%2===0 ? j-1 : j+1]);
    assert.ok(validDmxProof(leaf,proof,root));
    shards[parseInt(leaf.slice(2,4),16)][leaf] = proof;
  });
  assert.ok(shards.every(row=>JSON.stringify(row).length<=90000), 'Discount list exceeds shard capacity');
  return {controller,tierId,root,addresses,shards};
}

export function storeProofs(database, dataset, write = false) {
  const {controller,tierId,root,addresses,shards} = dataset;
  assert.deepEqual(dataset,buildProofs(controller,tierId,addresses),'Discount data changed');
  const where = `controller_address='${controller}' AND tier_id=${tierId} AND root='${root}'`;
  if (write) {
    let rows = [];
    const flush = () => {
      database.query(`INSERT INTO dmx_discount_proofs(controller_address,tier_id,root,shard,proofs) VALUES ${rows.join(',')} ON CONFLICT DO NOTHING`);
      rows = [];
    };
    for (const [shard, proofs] of shards.entries()) {
      const value = `('${controller}',${tierId},'${root}',${shard},'${JSON.stringify(proofs)}')`;
      if (rows.length && rows.join(',').length+value.length > 94000) flush();
      rows.push(value);
    }
    if (rows.length) flush();
  }
  for (let start=0;start<256;start+=64) {
    const stored = database.query(`SELECT shard,proofs FROM dmx_discount_proofs WHERE ${where} AND shard BETWEEN ${start} AND ${start+63} ORDER BY shard`);
    assert.ok(stored.length===64 && stored.every(({shard,proofs},i)=>shard===start+i && proofs===JSON.stringify(shards[shard])),
      'Proof dataset missing or changed');
  }
}
