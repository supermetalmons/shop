import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256, toHex, type Hex } from 'viem';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { ethereumHexQuantity } from '../../../../shared/ethereum/protocol.ts';
import { encodeTarotClaimTo, tarotReceiptTokenId } from '../../../../shared/ethereum/tarot.ts';
import { TAROT_CLAIMED_TOPIC } from '../../../../shared/ethereum/tarotCrypto.ts';
import { observePasskeyMint } from '../src/tarotPasskeyMintProof.ts';
import type { MintSearch, TarotClaimAttempt } from '../src/tarotClaimRelayer.ts';
import type { TarotContext } from '../src/tarotClaimSupport.ts';

const contract = '0x'+'11'.repeat(20), holder = '0x'+'22'.repeat(20), sender = '0x'+'33'.repeat(20);
const txHash = '0x'+'aa'.repeat(32);
const blockHash = (n:number) => encodeAbi(['uint256'], [BigInt(n)]);
const token = 17, issuedAt = 211, zero = blockHash(0);
const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function fixture() {
  const state = {finalized:400, receiver:holder, to:contract, batch:[] as number[], input:encodeTarotClaimTo(holder,token,1234,'0x'+'42'.repeat(65)), removed:false, reorg:false};
  const block = (n:number) => ({number:ethereumHexQuantity(n),hash:blockHash(n),timestamp:ethereumHexQuantity(n+1000)});
  const logs = () => {
    const owner = encodeAbi(['address'],[state.receiver]), card = blockHash(token), receipt = blockHash(tarotReceiptTokenId(token));
    const mint = [[TAROT_CLAIMED_TOPIC,owner,card,receipt],[transferTopic,zero,owner,card],[transferTopic,zero,owner,receipt]].map(topics => ({
      address:contract, blockHash:blockHash(issuedAt),blockNumber:ethereumHexQuantity(issuedAt),transactionHash:txHash,topics,data:'0x',removed:state.removed,
    }));
    if (state.batch.length) mint.push({...mint[0],topics:[keccak256(toHex('CardsMinted(address,bytes32,uint256[])')),owner,zero],
      data:encodeAbi(['uint256[]'],[state.batch])});
    return mint;
  };
  const fetcher: typeof fetch = async (_url, init) => {
    const {method,params,id} = JSON.parse(String(init?.body));
    let result;
    if (method==='eth_chainId') result='0xaa36a7';
    else if (method==='eth_getBlockByNumber') result=block(params[0]==='finalized' ? state.finalized : Number(params[0]));
    else if (method==='eth_call') {
      assert.equal(params[0].to,contract);
      assert.equal(params[0].data,encodeCall('claimed(uint256)',['uint256'],[token]));
      const n = Number(params[1].blockHash ?? params[1]);
      result = n<100 ? '0x' : blockHash(n>=issuedAt ? 1 : 0);
    } else if (method==='eth_getCode') result='0x';
    else if (method==='eth_getLogs') {
      assert.deepEqual(params[0],{address:contract, blockHash:blockHash(issuedAt),
        topics:[TAROT_CLAIMED_TOPIC,null,blockHash(token),blockHash(tarotReceiptTokenId(token))]});
      result = [logs()[0]];
    } else if (method==='eth_getTransactionReceipt') {
      assert.equal(params[0],txHash);
      result = {status:'0x1',transactionHash:txHash,blockHash:blockHash(issuedAt),blockNumber:ethereumHexQuantity(issuedAt),
        from:sender,to:state.to,logs:logs()};
    } else if (method==='eth_getTransactionByHash') result={hash:txHash,blockHash:blockHash(state.reorg ? 99 : issuedAt),blockNumber:ethereumHexQuantity(issuedAt),
      chainId:'0xaa36a7',from:sender,to:state.to,value:'0x0',input:state.input};
    else assert.fail('Unexpected mint proof method ' + method);
    return Response.json({jsonrpc:'2.0',id,result});
  };
  const context = {config:{enabled:true,chainId:11155111,contractAddress:contract},env:{ALCHEMY_MI_NOTE_API_KEY:'test'},
    fetch:fetcher,signal:new AbortController().signal,providerLane:'background'} as unknown as TarotContext;
  const attempt = {contractAddress:contract,tokenId:token,recipient:holder,chainId:11155111} as TarotClaimAttempt;
  const check = (cursor:MintSearch={low:0,high:null}) => observePasskeyMint(context,attempt,cursor);
  return {state,check};
}

test('bounded finalized search proves an alternate claimTo for the original card and receipt', async () => {
  const {state,check} = fixture();
  const first = await check();
  assert.equal(first.kind,'search');
  if (first.kind!=='search') assert.fail('expected saved progress');
  assert.deepEqual(await check(first.cursor),{kind:'executed',execution:{transactionHash:txHash,blockNumber:issuedAt,
    blockHash:blockHash(issuedAt),calldataHash:keccak256(state.input as Hex)}});
  state.finalized = issuedAt-1;
  assert.deepEqual(await check(),{kind:'unclaimed',from:issuedAt,timestamp:state.finalized+1000});
});

test('matching NFT events cannot substitute a batch mint, another wallet or inconsistent RPC evidence', async () => {
  const {state,check} = fixture();
  const cursor={low:issuedAt,high:issuedAt};
  const original = state.input;
  state.input=encodeCall('mintTo(address,uint256[])',['address','uint256[]'],[holder,[token]]);
  assert.equal((await check(cursor)).kind,'different');
  state.input=original;
  state.receiver=sender;
  assert.equal((await check(cursor)).kind,'different');
  state.receiver=holder;
  state.removed=true;
  await assert.rejects(check(cursor));
  state.removed=false;
  state.reorg=true;
  await assert.rejects(check(cursor));
});

test('a routed mint grants holder access only, and a routed administrator mint of this card grants neither proof', async () => {
  const {state,check} = fixture();
  state.to=sender;
  state.input='0x1234';
  const cursor={low:issuedAt,high:issuedAt};
  const holderOnly={kind:'holder',mint:{transactionHash:txHash,blockNumber:issuedAt,blockHash:blockHash(issuedAt)}};
  assert.deepEqual(await check(cursor),holderOnly);
  state.batch=[token+1];
  assert.deepEqual(await check(cursor),holderOnly);
  state.batch=[token+1,token];
  assert.deepEqual(await check(cursor),{kind:'different'});
});
