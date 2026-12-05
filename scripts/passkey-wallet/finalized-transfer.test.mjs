import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeEventTopics, encodeFunctionData, parseAbiItem, toHex, zeroAddress } from 'viem';
import { passkeySafeAbi, passkeySafeTransfer } from '../../shared/passkeySafe.ts';
import { encodeTarotClaimTo } from '../../shared/ethereum/tarot.ts';
import { finalizedNfcTransfer, finalizedReceiptProof, observeSubmittedTransfer, verifiedTransferReceipt } from './finalized-transfer.mjs';

const holder = '0x' + '11'.repeat(20);
const recipient = '0x' + '22'.repeat(20);
const scope = { firstBlock: 10, collection: '0x' + '33'.repeat(20), token: 6, receipt: 1000005, holder, recipient };
const hash = (block) => '0x' + block.toString(16).padStart(64, '0');
const event = parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)');
const claimed = parseAbiItem('event TarotClaimed(address indexed wallet,uint256 indexed tokenId,uint256 indexed receiptTokenId)');

const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const {transfer, args} = passkeySafeTransfer(holder, scope.collection, scope.token, recipient, '0', id);
const success = parseAbiItem('event ExecutionSuccess(bytes32 indexed txHash,uint256 payment)');
scope.approvals = [{id, nonce:'0', digest:transfer.hash}];
const proof = { mintTx:hash(32n), transferTx:hash(34n), safeTxHash:transfer.hash };

function fixture(finalized, orphaned = false, executed = transfer.hash) {
  const logs = [
    [6n, zeroAddress, holder, 12n],
    [1000005n, zeroAddress, holder, 12n],
    [6n, holder, recipient, 14n]
  ].map(([tokenId, from, to, blockNumber]) => ({
    address: scope.collection, data:'0x',
    args: { tokenId, from, to },
    topics: encodeEventTopics({ abi: [event], args: { tokenId, from, to } }),
    transactionHash: hash(blockNumber + 20n),
    blockHash: hash(blockNumber),
    blockNumber
  }));
  return {
    getTransaction: async ({hash:txHash}) => txHash === proof.mintTx ?
      {hash:txHash, blockNumber:12n, blockHash:hash(12n), to:scope.collection, value:0n,
        input:encodeTarotClaimTo(holder, scope.token, 12345, '0x' + '11'.repeat(65))} :
      {hash:txHash, blockHash:hash(14n), to:holder,
        input:encodeFunctionData({abi:passkeySafeAbi, functionName:'execTransaction', args:[...args, '0x1234']})},
    getBlock: async ({ blockTag, blockNumber }) => {
      const number = blockTag === 'finalized' ? finalized : blockNumber;
      return { number, hash: orphaned && number === 14n ? hash(999n) : hash(number) };
    },
    getLogs: async ({ fromBlock, toBlock }) => {
      assert.ok(toBlock <= finalized && toBlock - fromBlock < 1000n);
      return logs.filter((log) => log.blockNumber >= fromBlock && log.blockNumber <= toBlock);
    },
    request: async ({ method, params }) => {
      assert.equal(method, 'eth_getTransactionReceipt');
      const matches = logs.filter((item) => item.transactionHash === params[0]);
      if (!matches.length) return null;
      const [log] = matches;
      return {
        status: '0x1',
        transactionHash: log.transactionHash,
        blockHash: log.blockHash,
        blockNumber: log.blockNumber,
        logs: log.blockNumber === 12n ? [...matches, {...log, topics:encodeEventTopics({abi:[claimed],
          args:{wallet:holder, tokenId:6n, receiptTokenId:1000005n}})}] : !executed ? matches : [...matches, {
          address:holder, topics:encodeEventTopics({abi:[success],args:{txHash:executed}}), data:toHex(0n,{size:32}),
          blockHash:log.blockHash, transactionHash:log.transactionHash
        }]
      };
    },
    readContract: async ({ blockNumber, args }) => {
      assert.equal(blockNumber, 14n);
      return args[0] === 6n ? recipient : holder;
    }
  };
}

test('resumed acceptance verifies canonical receipts and historical owners after finality', async () => {
  assert.equal(await finalizedNfcTransfer(fixture(13n), scope), null);
  await assert.rejects(finalizedNfcTransfer(fixture(16n, true), scope), /logs and receipts disagree/);
  assert.deepEqual(await finalizedNfcTransfer(fixture(16n), scope), proof);
});

test('reported transaction hashes prove the same ownership and Safe execution without a log scan', async () => {
  const rpc = fixture(20n);
  rpc.getLogs = assert.fail;
  assert.deepEqual(await finalizedReceiptProof(rpc, {...scope, ...proof}), proof);
  assert.equal(await finalizedReceiptProof(fixture(13n), {...scope, ...proof}), null);
  await assert.rejects(finalizedReceiptProof(rpc, {...scope, ...proof, firstBlock: 13}), /precedes this acceptance run/);
  rpc.readContract = async () => holder;
  await assert.rejects(finalizedReceiptProof(rpc, {...scope, ...proof}));
});

test('a long scan respects provider range limits and resumes from its last finalized page', async () => {
  const scan = {};
  const pages = [];
  const rpc = fixture(13n);
  const readLogs = rpc.getLogs;
  rpc.getLogs = async (query) => {
    if (query.toBlock - query.fromBlock >= 2n) throw new Error('maximum block range exceeded');
    pages.push(query.fromBlock);
    return readLogs(query);
  };
  assert.equal(await finalizedNfcTransfer(rpc, { ...scope, firstBlock: 0 }, scan), null);
  assert.equal(scan.nextBlock, 14n);
  const later = fixture(60_000n);
  const readLater = later.getLogs;
  later.getLogs = async (query) => {
    assert.ok(query.fromBlock >= 14n);
    assert.ok(query.toBlock - query.fromBlock < 2n);
    return readLater(query);
  };
  assert.ok(pages.length >= 7);
  assert.deepEqual(await finalizedNfcTransfer(later, scope, scan), proof);
});

test('completed evidence checks the recorded receipts without scanning or consulting present ownership', async () => {
  const rpc = fixture(60_000n);
  rpc.getLogs = rpc.readContract = () => assert.fail('A completed run must verify the saved transaction hashes');
  const saved = { ...scope, approvals:undefined, ...proof, verified:true, transferProofVersion:2, operationId:id, safeNonce:'0', digestVersion:2 };
  assert.equal((await verifiedTransferReceipt(rpc, saved)).transactionHash, saved.transferTx);
  await assert.rejects(verifiedTransferReceipt(rpc, {...saved,safeNonce:'1'}), /digest differs/);
  assert.equal(await verifiedTransferReceipt(rpc, { ...saved, transferTx: hash(77n) }), null);
  await assert.rejects(verifiedTransferReceipt(rpc, { ...saved, receipt: 1000006 }), /did not issue the pair/);
});

test('a status timeout after submission falls back to finalized evidence for the same approval', async () => {
  const failedStatus = async () => { throw new DOMException('Timed out', 'TimeoutError'); };
  const input = {mintTx:proof.mintTx, operationId:id, status:failedStatus};
  assert.deepEqual(await observeSubmittedTransfer(fixture(16n), scope, input), proof);
  assert.equal(await observeSubmittedTransfer(fixture(13n), scope, input), null);
  const rpc = fixture(16n);
  rpc.getLogs = assert.fail;
  const status = async () => ({httpStatus:200, body:{operationId:id, state:'confirmed', transactionHash:proof.transferTx}});
  assert.deepEqual(await observeSubmittedTransfer(rpc, scope, {...input, status}), proof);
});

test('a batch mint of the same pair is not NFC acceptance evidence', async () => {
  const rpc = fixture(20n);
  const read = rpc.getTransaction;
  const mintTo = parseAbiItem('function mintTo(address,uint256[])');
  rpc.getTransaction = async request => ({...await read(request),
    input:encodeFunctionData({abi:[mintTo], args:[holder,[6n]]})});
  await assert.rejects(verifiedTransferReceipt(rpc, {...scope,...proof}), /claimTo/);
});

test('a timed-out live scan checkpoints completed pages and a new process can finish without signing', async (t) => {
  const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { acceptanceScan } = await import('./acceptance-journal.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'mons-evidence-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const deadline = Date.now() + 10_000;
  const earlier = fixture(18n);
  const logs = earlier.getLogs;
  earlier.getLogs = async (query) => {
    if (query.fromBlock === 13n) t.mock.timers.tick(10_001);
    return logs(query);
  };
  const scan = acceptanceScan(directory, scope);
  scan.span = 3n;
  await assert.rejects(async () => {
    if (!(await finalizedNfcTransfer(earlier, scope, scan, deadline))) assert.fail('A partial scan must not start a transfer');
  }, /scan timed out/);

  const resumed = acceptanceScan(directory, scope);
  assert.equal(resumed.nextBlock, 13n);
  assert.equal(resumed.mintTx, hash(32n));
  assert.throws(() => acceptanceScan(directory, { ...scope, recipient: holder }), /another acceptance run/);
  const fork = fixture(20n);
  const getBlock = fork.getBlock;
  fork.getBlock = async (query) => query.blockNumber === 18n ? {number:18n,hash:hash(999n)} : getBlock(query);
  fork.getLogs = () => assert.fail('A conflicting saved checkpoint must never skip earlier blocks');
  await assert.rejects(finalizedNfcTransfer(fork, scope, resumed), /checkpoint changed/);
  const later = fixture(22n);
  const laterLogs = later.getLogs;
  later.getLogs = (query) => { assert.ok(query.fromBlock >= 13n); return laterLogs(query); };
  assert.deepEqual(await finalizedNfcTransfer(later, scope, resumed), proof);
  resumed.clear();
  assert.equal(existsSync(join(directory,'finalized-scan.json')), false);
});

test('the scan deadline rejects a stalled RPC without waiting for its response', async () => {
  const rpc = fixture(20n);
  const stalled = Promise.withResolvers();
  const keepAlive = setTimeout(() => stalled.resolve([]), 5000);
  rpc.getLogs = () => stalled.promise;
  try {
    await assert.rejects(finalizedNfcTransfer(rpc, scope, {}, Date.now() + 75), /timeout|timed out/i);
  } finally {
    clearTimeout(keepAlive);
    stalled.resolve([]);
  }
});

test('finalized evidence requires the authorized Safe execution, including while a holder transfer log exists', async () => {
  for (const other of [null, hash(789n)]) {
    assert.equal(await finalizedNfcTransfer(fixture(20n, false, other), scope), null);
    assert.equal(await verifiedTransferReceipt(fixture(20n, false, other), {...scope,...proof}), null);
  }
  const legacy = {...scope, approvals:[{id}], legacyProof:true};
  assert.deepEqual(await finalizedNfcTransfer(fixture(20n), legacy), proof);
  assert.equal(await finalizedNfcTransfer(fixture(20n), {...legacy, approvals:[{id:crypto.randomUUID()}]}), null);
  const differentCall = fixture(20n);
  const get = differentCall.getTransaction;
  differentCall.getTransaction = async input => ({...await get(input), to:recipient});
  assert.equal(await finalizedNfcTransfer(differentCall, legacy), null);
  const untagged = passkeySafeTransfer(holder, scope.collection, scope.token, recipient, '0');
  const old = fixture(20n, false, untagged.transfer.hash);
  const input = encodeFunctionData({abi:passkeySafeAbi,functionName:'execTransaction',args:[...untagged.args,'0x1234']});
  const original = old.getTransaction;
  old.getTransaction = async request => request.hash === proof.transferTx ?
    {to:holder,input,hash:request.hash,blockHash:hash(14n)} : original(request);
  const saved = {...scope, verified:true, approvals:undefined, mintTx:proof.mintTx, transferTx:proof.transferTx};
  assert.equal((await verifiedTransferReceipt(old, saved)).transactionHash, saved.transferTx);
});
