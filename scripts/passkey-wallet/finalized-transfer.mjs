import assert from 'node:assert/strict';
import { decodeFunctionData, encodeEventTopics, encodeFunctionData, parseAbi, parseAbiItem, toHex, zeroAddress } from 'viem';
import { passkeySafeAbi, passkeySafeTransfer } from '../../shared/passkeySafe.ts';
import { isTarotClaimToInput } from '../../shared/ethereum/tarot.ts';
import { raceWithSignal } from '../../cloud/workers/api/src/boundedRequest.ts';
import { canonicalAttempt } from '../dmx-sale/releaseRecovery.mjs';

const transferEvent = parseAbiItem('event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)');
const claimedEvent = parseAbiItem('event TarotClaimed(address indexed wallet,uint256 indexed tokenId,uint256 indexed receiptTokenId)');
const ownerAbi = parseAbi(['function ownerOf(uint256) view returns (address)']);
const [successTopic] = encodeEventTopics({ abi: parseAbi(['event ExecutionSuccess(bytes32 indexed txHash,uint256 payment)']), eventName:'ExecutionSuccess' });

function hasCollectionEvent(receipt, collection, topics) {
  return receipt.logs.some(
    (log) =>
      !log.removed && log.data === '0x' &&
      log.address.toLowerCase() === collection.toLowerCase() &&
      log.blockHash === receipt.blockHash &&
      log.transactionHash === receipt.transactionHash &&
      log.topics.length === topics.length &&
      topics.every((topic, i) => log.topics[i].toLowerCase() === topic)
  );
}

function hasTransfer(receipt, collection, token, from, to) {
  return hasCollectionEvent(receipt, collection, encodeEventTopics({
    abi:[transferEvent], eventName:'Transfer', args:{from, to, tokenId:BigInt(token)}
  }));
}

async function matchingSafeExecution(client, scope, receipt) {
  const events = receipt.logs.filter(log => !log.removed && log.address.toLowerCase() === scope.holder.toLowerCase() &&
    log.transactionHash === receipt.transactionHash && log.blockHash === receipt.blockHash && log.topics.length === 2 &&
    log.topics[0] === successTopic && log.data === toHex(0n, {size:32}));
  const known = (scope.approvals ?? []).map(record => record.digest).filter(Boolean);
  if (scope.verified && scope.transferProofVersion === 2) {
    assert.ok(scope.digestVersion === 1 || scope.digestVersion === 2 && typeof scope.operationId === 'string', 'Missing frozen Safe operation');
    const tag = scope.digestVersion === 1 ? undefined : scope.operationId;
    const {transfer} = passkeySafeTransfer(scope.holder, scope.collection, scope.token, scope.recipient, scope.safeNonce, tag,scope.chainId);
    assert.equal(transfer.hash, scope.safeTxHash, 'Recorded Safe digest differs from the frozen transfer');
    known.push(transfer.hash);
  }
  const match = events.find(log => known.includes(log.topics[1]));
  if (match) return match.topics[1];
  const legacy = scope.legacyProof || scope.verified === true && scope.transferProofVersion === undefined;
  if (!legacy || events.length !== 1 || scope.safeTxHash && scope.safeTxHash !== events[0].topics[1] ||
    scope.approvals?.length && scope.approvals.every(record => record.digest)) return null;
  const tx = await client.getTransaction({hash:receipt.transactionHash});
  if (tx.to?.toLowerCase() !== scope.holder.toLowerCase() || tx.blockHash !== receipt.blockHash || tx.hash !== receipt.transactionHash) return null;
  const {args:base} = passkeySafeTransfer(scope.holder, scope.collection, scope.token, scope.recipient, '0',undefined,scope.chainId);
  let call;
  try { call = decodeFunctionData({abi:passkeySafeAbi, data:tx.input}); } catch { return null; }
  if (call.functionName !== 'execTransaction') return null;
  const data = call.args[2];
  if (data === base[2] && scope.approvals?.length) return null;
  if (data !== base[2]) {
    if (!data.startsWith(base[2]) || data.length !== base[2].length + 64) return null;
    if (scope.approvals?.length && !scope.approvals.some(row => !row.digest &&
      passkeySafeTransfer(scope.holder, scope.collection, scope.token, scope.recipient, '0', row.id,scope.chainId).args[2] === data)) return null;
  }
  const expected = encodeFunctionData({abi:passkeySafeAbi, functionName:'execTransaction',
    args:[base[0], base[1], data, ...base.slice(3), call.args[9]]});
  return tx.input === expected ? events[0].topics[1] : null;
}

export async function verifiedTransferReceipt(client, scope) {
  const {collection, token, receipt, holder, recipient, mintTx, transferTx} = scope;
  assert.ok(
    [mintTx, transferTx].every((hash) => /^0x[0-9a-f]{64}$/i.test(hash)) && mintTx !== transferTx,
    'Invalid acceptance transaction hashes'
  );
  const checkpoint = await client.getBlock({ blockTag: 'finalized' });
  const [mint, sent] = await Promise.all(
    [mintTx, transferTx].map((hash) => canonicalAttempt(client, [{ hash }], checkpoint.number))
  );
  if (!mint || !sent) return null;
  assert.ok(mint.receipt.status === '0x1' && sent.receipt.status === '0x1', 'Acceptance transaction reverted');
  const tx = await client.getTransaction({hash:mintTx});
  assert.ok(tx.hash === mintTx && tx.blockHash === mint.receipt.blockHash && tx.blockNumber === BigInt(mint.receipt.blockNumber) &&
    tx.to?.toLowerCase() === collection.toLowerCase() && tx.value === 0n && isTarotClaimToInput(tx.input, holder, token),
    'Recorded mint is not the approved NFC claimTo call');
  assert.ok(
    hasTransfer(mint.receipt, collection, token, zeroAddress, holder) &&
      hasTransfer(mint.receipt, collection, receipt, zeroAddress, holder) &&
      hasCollectionEvent(mint.receipt, collection, encodeEventTopics({abi:[claimedEvent], eventName:'TarotClaimed',
        args:{wallet:holder, tokenId:BigInt(token), receiptTokenId:BigInt(receipt)}})),
    'Recorded mint did not issue the pair to this holder'
  );
  assert.ok(
    hasTransfer(sent.receipt, collection, token, holder, recipient),
    'Recorded transfer did not send this card to the recipient'
  );
  const blockNumber = BigInt(sent.receipt.blockNumber);
  if (scope.firstBlock !== undefined) assert.ok(BigInt(mint.receipt.blockNumber) >= BigInt(scope.firstBlock), 'Mint precedes this acceptance run');
  assert.ok(BigInt(mint.receipt.blockNumber) <= blockNumber, 'Transfer precedes the recorded mint');
  const safeTxHash = await matchingSafeExecution(client, scope, sent.receipt);
  return safeTxHash ? {...sent.receipt, safeTxHash} : null;
}

export async function finalizedReceiptProof(client, scope) {
  const sent = await verifiedTransferReceipt(client, scope);
  if (!sent) return null;
  const blockNumber = BigInt(sent.blockNumber);
  const owner = id => client.readContract({ address: scope.collection, abi: ownerAbi, functionName: 'ownerOf', args: [BigInt(id)], blockNumber });
  const [card, receipt] = await Promise.all([owner(scope.token), owner(scope.receipt)]);
  assert.equal((await client.getBlock({ blockNumber })).hash, sent.blockHash, 'Finalized transfer block changed; check the RPC before resuming');
  assert.equal(card.toLowerCase(), scope.recipient.toLowerCase());
  assert.equal(receipt.toLowerCase(), scope.holder.toLowerCase());
  return { mintTx: scope.mintTx, transferTx: scope.transferTx, safeTxHash: sent.safeTxHash };
}

function rangeLimited(error) {
  for (let e = error; e; e = e.cause) {
    if (
      e.code === -32005 ||
      /block range|range (?:is )?too (?:large|wide)|too many (?:blocks|results)|limit.*blocks|limited to.*blocks/i.test(
        e.message ?? ''
      )
    )
      return true;
  }
  return false;
}

export async function observeSubmittedTransfer(client, scope, { mintTx, operationId, status, scan, deadline }) {
  if (mintTx && operationId) {
    const report = await status(operationId).catch(() => null);
    if (report?.httpStatus === 200 && report.body?.operationId === operationId) {
      if (report.body.state === 'confirmed') {
        const proof = await finalizedReceiptProof(client, { ...scope, mintTx, transferTx: report.body.transactionHash });
        if (proof) return proof;
      } else if (['prepared', 'pending'].includes(report.body.state)) {
        const owner = await client.readContract({address:scope.collection, abi:ownerAbi, functionName:'ownerOf', args:[BigInt(scope.token)]});
        if (owner.toLowerCase() === scope.holder.toLowerCase()) return null;
      }
    }
  }
  return finalizedNfcTransfer(client, scope, scan, deadline);
}

export async function finalizedNfcTransfer(client, scope, scan = {}, deadline = Date.now() + 1_500_000) {
  function checkDeadline() {
    if (Date.now() >= deadline) throw new Error('Finalized evidence scan timed out; resume the acceptance run.');
  }
  checkDeadline();
  const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  const read = async (operation) => {
    checkDeadline();
    const result = await raceWithSignal(operation(), signal);
    checkDeadline();
    return result;
  };
  const { firstBlock, collection, token, holder, recipient } = scope;
  const checkpoint = await read(() => client.getBlock({ blockTag: 'finalized' }));
  if (scan.resumeCheckpoint) {
    const saved = scan.resumeCheckpoint;
    assert.ok(checkpoint.number >= saved.number, 'RPC is behind the saved finalized scan checkpoint; retry');
    const canonical = await read(() => client.getBlock({ blockNumber: saved.number }));
    assert.equal(canonical.hash, saved.hash, 'Saved finalized scan checkpoint changed; verify the RPC before resuming');
    delete scan.resumeCheckpoint;
  }
  let fromBlock = scan.nextBlock ?? BigInt(firstBlock);
  let span = scan.span ?? 1_000n;
  while (!scan.transferTx && fromBlock <= checkpoint.number) {
    const last = fromBlock + span - 1n;
    const toBlock = last < checkpoint.number ? last : checkpoint.number;
    let logs;
    try {
      logs = await read(() => client.getLogs({
        address: collection,
        event: transferEvent,
        args: { tokenId: BigInt(token) },
        fromBlock,
        toBlock
      }));
    } catch (error) {
      if (span === 1n || !rangeLimited(error)) throw error;
      span /= 2n;
      continue;
    }
    for (const log of logs) {
      if (log.removed || log.args.tokenId !== BigInt(token)) continue;
      const from = log.args.from.toLowerCase(),
        to = log.args.to.toLowerCase();
      if (from === zeroAddress && to === holder.toLowerCase()) scan.mintTx = log.transactionHash;
      if (scan.mintTx && from === holder.toLowerCase() && to === recipient.toLowerCase()) {
        const candidate = await read(() => canonicalAttempt(client, [{hash:log.transactionHash}], checkpoint.number));
        assert.ok(candidate && candidate.receipt.blockHash === log.blockHash, 'Finalized transfer logs and receipts disagree; retry');
        if (candidate.receipt.status !== '0x1' || !await read(() => matchingSafeExecution(client, scope, candidate.receipt))) continue;
        scan.transferTx = log.transactionHash;
        break;
      }
    }
    fromBlock = toBlock + 1n;
    Object.assign(scan, { nextBlock: fromBlock, span });
    scan.save?.(checkpoint);
  }
  checkDeadline();
  if (!scan.transferTx) return null;
  const proof = await read(() => finalizedReceiptProof(client, { ...scope, mintTx: scan.mintTx, transferTx: scan.transferTx }));
  if (!proof) {
    Object.assign(scan, { nextBlock: BigInt(firstBlock), mintTx: undefined, transferTx: undefined });
    scan.clear?.();
    throw new Error('Finalized transfer logs and receipts disagree. Resume the acceptance run with a consistent RPC.');
  }
  return proof;
}
