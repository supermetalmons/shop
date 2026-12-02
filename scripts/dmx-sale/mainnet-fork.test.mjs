import assert from 'node:assert/strict';
import test from 'node:test';
import {encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseAbi, serializeTransaction} from 'viem';
import deployments from '../../releases/dmx-mainnet-v1/deployments.json' with {type:'json'};
import credentials from '../../releases/dmx-mainnet-v1/credential-binding.json' with {type:'json'};
import reserve from '../../releases/dmx-mainnet-claim-revocation-v1/disabled-ids.json' with {type:'json'};
import {forkReadsOnly, validateForkPlan} from './mainnet-fork.mjs';

function fixture({gas = 500000n, maxFeePerGas = 10n, maxPriorityFeePerGas = 2n} = {}) {
  const {admin, contractAddress: collection, deploymentBlock} = deployments.collection;
  const nonce = 9;
  const controller = getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase();
  const abi = parseAbi(['constructor(address collection,address admin,uint256[] ids)', 'function acceptCollectionOwnership()', 'function transferOwnership(address)']);
  const artifact = {abi, bytecode:{object:'0x6000'}};
  const init = encodeDeployData({abi, bytecode: artifact.bytecode.object, args:[collection, admin, reserve.map(BigInt)]});
  const steps = [['deployController', null, init], ['nominateController', collection, encodeFunctionData({abi, functionName:'transferOwnership',args:[controller]})],
    ['acceptCollectionOwnership', controller, encodeFunctionData({abi,functionName:'acceptCollectionOwnership'})]];
  const transactions = steps.map(([step,to,data],index) => {
    const unsignedTransaction = serializeTransaction({chainId:1,type:'eip1559',nonce:nonce+index,to:to??undefined,data,
      gas,maxFeePerGas,maxPriorityFeePerGas,value:0n,accessList:[]});
    return {step,from:admin,to,nonce:nonce+index,chainId:1,transactionType:'0x2',valueWei:'0',data,gasLimit:String(gas),
      maxFeePerGasWei:String(maxFeePerGas),maxPriorityFeePerGasWei:String(maxPriorityFeePerGas),accessList:[],unsignedTransaction,signingDigest:keccak256(unsignedTransaction),calldataKeccak256:keccak256(data)};
  });
  const plan = {version:1,chainId:1,from:admin,predictedController:controller,nonces:[9,10,11],transactions};
  const block = {number:deploymentBlock+1000,hash:'0x'+'bb'.repeat(32)};
  const evidence = {version:1,status:'unsigned-preparation',chainId:1,collection,admin,controller,
    reserveSha256:'9a04d07878275e4ec296f994876748c0e0cf3b7f82f5d83e78789ec7bc70f5e5',adminLatestNonce:9,adminPendingNonce:9,
    finalized:{block},build:{initcodeKeccak256:keccak256(init)},
    preparation: transactions.map(({step,nonce,gasLimit}) => ({step,nonce,gasLimit,maximumFeeWei:String(gas * maxFeePerGas)})),
    fees: {maxFeePerGasWei:String(maxFeePerGas),maxPriorityFeePerGasWei:String(maxPriorityFeePerGas),
      aggregateGasLimit:String(3n * gas),aggregateMaximumFeeWei:String(3n * gas * maxFeePerGas)}};
  const reconciliation = {chainId:1,collection,reserveSha256:evidence.reserveSha256,trustedCredentialSetSha256:credentials.credentialSetSha256,
    d1:{chainId:1,collectionKey:credentials.collectionKey,status:'bound',batchMatchesPinnedCredentialSet:true,distinctBoundIds:777,
      reservedRevoked:499,nonreservedActive:278,revokedSetEqualsReserve:true},d1StableAcrossChainReads:true,
    finalized:{...block,counts:{reservedUnissued:499,reservedReceiptsUnissued:499},latestRevocationPastAuthorizationLifetime:true}};
  return {evidence,plan,reconciliation,artifact};
}

test('the mainnet fork accepts only the frozen reservation and the three unsigned handoff transactions', () => {
  const f = fixture();
  const verify = () => validateForkPlan(f.evidence, f.plan, f.reconciliation, f.artifact);
  assert.equal(verify().controller, f.plan.predictedController);
  for (const [object, key, bad] of [[f.plan,'chainId',11155111],[f.evidence,'controller',f.evidence.admin],
    [f.plan.transactions[2],'data','0x'],[f.plan.transactions[1],'nonce',99],[f.plan.transactions[0],'signingDigest',f.evidence.finalized.block.hash],
    [f.artifact.bytecode,'object','0x6001'],[f.reconciliation.d1,'reservedRevoked',498],[f.reconciliation.d1,'status','staged'],
    [f.reconciliation.finalized,'hash','0x'+'ef'.repeat(32)],[f.reconciliation.finalized.counts,'reservedReceiptsUnissued',498]]) {
    const original=object[key];
    object[key]=bad;
    assert.throws(verify);
    object[key]=original;
  }
});

test('the fork rejects a transaction from another internally consistent gas or fee quote', () => {
  const original = fixture();
  for (const update of [{gas: 520000n}, {maxFeePerGas: 11n}, {maxPriorityFeePerGas: 3n}]) {
    const revised = fixture(update);
    assert.doesNotThrow(() => validateForkPlan(revised.evidence, revised.plan, revised.reconciliation, revised.artifact));
    original.plan.transactions[1] = revised.plan.transactions[1];
    assert.throws(() => validateForkPlan(original.evidence, original.plan, original.reconciliation, original.artifact));
  }
});

test('the fork verifies the frozen step order and the individual and aggregate gas budgets', () => {
  const {evidence,plan,reconciliation,artifact} = fixture();
  const check = () => validateForkPlan(evidence, plan, reconciliation, artifact);
  const step = evidence.preparation[1];
  for (const [record, key, value] of [[step, 'step', evidence.preparation[2].step], [step, 'nonce', 0],
    [step, 'maximumFeeWei', '4999999'], [evidence.fees, 'aggregateGasLimit', '1500001'],
    [evidence.fees, 'aggregateMaximumFeeWei', '15000001']]) {
    const previous = record[key];
    record[key] = value;
    assert.throws(check);
    record[key] = previous;
  }
  evidence.preparation.push(step);
  assert.throws(check);
});

test('the fork proxy rejects mutation, signing and mixed batches upstream', () => {
  const request = method => ({jsonrpc:'2.0',id:1,method,params:[]});
  assert.equal(forkReadsOnly(request('eth_getStorageAt')),true);
  assert.equal(forkReadsOnly([request('eth_chainId'),request('eth_getBlockByNumber')]),true);
  for (const method of ['eth_sendTransaction','eth_sendRawTransaction','eth_signTransaction','eth_sign','anvil_reset',
    'anvil_impersonateAccount','anvil_setBalance','wallet_sendCalls','personal_unlockAccount']) {
    assert.equal(forkReadsOnly([request('eth_chainId'),request(method)]),false);
  }
  assert.equal(forkReadsOnly([]),false);
});
