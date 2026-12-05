import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isAddress, zeroAddress } from 'viem';
import { sepolia } from 'viem/chains';
import { writeDurableFile } from '../shared/durableFile.ts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { privateDirectory } from '../tarot/claimLinks.ts';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard.ts';
import { tarotReceiptTokenId } from '../../shared/ethereum/tarot.ts';
import { passkeySafeTransfer } from '../../shared/passkeySafe.ts';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const operationId = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

const approvalMs = 5 * 60_000;
const retentionMs = 30 * 24 * 60 * 60_000;
const txHash = /^0x[\da-f]{64}$/i;

export function acceptanceApproval(scope, prepared) {
  const {challengeId, nonce, options} = prepared;
  const chainId = scope.chainId ?? sepolia.id;
  assert.ok(operationId.test(challengeId) && typeof nonce === 'string' && prepared.digestVersion === 2 && prepared.reviewVersion === 2 &&
    prepared.wallet?.chainId === chainId && prepared.wallet.address.toLowerCase() === scope.holder &&
    prepared.collection.toLowerCase() === scope.collection.toLowerCase() && prepared.tokenId === scope.token &&
    prepared.recipient.toLowerCase() === scope.recipient.toLowerCase(), 'Prepared transfer differs from the approved operation');
  const {transfer} = passkeySafeTransfer(scope.holder, scope.collection, scope.token, scope.recipient, nonce, challengeId,chainId);
  const challenge = Buffer.from(transfer.hash.slice(2), 'hex').toString('base64url');
  assert.ok(options?.challenge === challenge && options.rpId === 'mons.shop' && options.userVerification === 'required',
    'Prepared challenge does not authorize the reviewed Safe transaction');
  return {id:challengeId, nonce, digest:transfer.hash, challenge};
}

export function checkAcceptanceSubmission(body, holder, credentialId, approval, chainId = sepolia.id) {
  assert.ok(approval && (body.chainId ?? sepolia.id) === chainId && body.challengeId === approval.id && body.expectedWallet?.toLowerCase() === holder &&
    body.response?.id === credentialId, 'Submitted transfer does not match its reviewed preparation or credential');
  const data = JSON.parse(Buffer.from(body.response.response.clientDataJSON, 'base64url').toString('utf8'));
  assert.ok(data.type === 'webauthn.get' && data.origin === 'https://mons.shop' && data.challenge === approval.challenge,
    'Submitted assertion does not authorize the reviewed Safe transfer');
}

export async function waitForAcceptanceSubmission(page, submission, confirm, timeoutMs = approvalMs) {
  const stop = Promise.withResolvers();
  const closed = () => stop.reject(new Error('Acceptance page closed before transfer submission. Resume the saved run.'));
  const timer = setTimeout(() => stop.reject(new Error('Timed out waiting for transfer submission. Resume the saved run.')), timeoutMs);
  page.on('close', closed);
  page.on('crash', closed);
  try {
    if (page.isClosed()) throw new Error('Acceptance page is closed');
    await Promise.race([stop.promise, Promise.all([submission, confirm()])]);
  } finally {
    clearTimeout(timer);
    page.off('close', closed);
    page.off('crash', closed);
  }
}

export async function observeAdmittedMint(status, { collection, tokenId, holder, chainId = sepolia.id }, refresh, pollMs = 12_000) {
  const id = status.backendClaim?.requestId;
  assert.ok(operationId.test(id), 'Missing admitted mint request ID');
  const deadline = Date.now() + 1_800_000;
  for (;;) {
    assert.ok(status.config?.chainId === chainId && status.config.contractAddress === collection.toLowerCase() &&
      status.tokenId === tokenId, 'Mint status belongs to another collection or card');
    const claim = status.backendClaim;
    assert.ok(claim?.requestId === id && claim.recipient.toLowerCase() === holder, 'Admitted mint belongs to another request or wallet');
    if (claim.state === 'confirmed' && status.claimed && txHash.test(claim.transactionHash)) return claim.transactionHash;
    assert.ok(['submitting', 'pending', 'recovery-required', 'confirmed'].includes(claim.state), 'The admitted mint failed');
    assert.ok(Date.now() < deadline, 'Timed out observing the admitted mint. Resume this run to check it again.');
    await delay(pollMs);
    status = await refresh(id);
  }
}

export function acceptanceOperations(directory, { collection, token, holder, recipient, chainId = sepolia.id }, recover) {
  const scope = { chainId, collection: collection.toLowerCase(), token, holder: holder.toLowerCase(), recipient: recipient.toLowerCase() };
  const path = directory && join(directory, 'transfer-operations.json');
  const existing = path && existsSync(path);
  const saved = existing ? readJson(path) : { scope, records: recover?.(scope) ?? [] };
  assert.deepEqual(saved.scope, scope, 'Transfer operations belong to another acceptance run');
  assert.ok(Array.isArray(saved.records) && saved.records.every(row => row && typeof row.id === 'string' && operationId.test(row.id) &&
    Number.isSafeInteger(row.deadlineMs) && row.deadlineMs > 0 && Number.isSafeInteger(row.deadlineMs + retentionMs)) &&
    new Set(saved.records.map(row => row.id)).size === saved.records.length, 'Invalid transfer operation records');
  let enriched = false;
  if (existing && recover && saved.records.some(row => row.digest === undefined)) {
    const prior = new Map(recover(scope).map(row => [row.id, row]));
    for (const row of saved.records) {
      const match = prior.get(row.id);
      if (row.digest === undefined && match?.digest) {
        Object.assign(row, {nonce:match.nonce, digest:match.digest, digestVersion:match.digestVersion});
        enriched = true;
      }
    }
  }
  for (const row of saved.records) {
    if (row.digest !== undefined || row.nonce !== undefined) {
      assert.ok(row.digestVersion === undefined || row.digestVersion === 1 || row.digestVersion === 2, 'Unknown Safe digest version');
      const tag = row.digestVersion === 1 ? undefined : row.id;
      assert.equal(row.digest, passkeySafeTransfer(scope.holder, scope.collection, token, scope.recipient, row.nonce, tag,chainId).transfer.hash,
        'Saved approval does not match the authorized Safe transfer');
    }
  }
  const save = (records, mode) => {
    if (path) writeDurableFile({ filePath: path, source: JSON.stringify({scope, records}) + '\n', mode, verificationMessage: 'Could not save transfer operation' });
  };
  if (!existing) save(saved.records, 'create');
  else if (enriched) save(saved.records, 'replace');
  return {
    records: saved.records,
    record(id, approval) {
      assert.ok(typeof id === 'string' && operationId.test(id), 'Invalid transfer operation ID');
      if (approval) assert.ok(approval.id === id &&
        approval.digest === passkeySafeTransfer(scope.holder, scope.collection, token, scope.recipient, approval.nonce, id,chainId).transfer.hash,
        'Cannot record an approval for a different transfer');
      const prior = saved.records.find(row => row.id === id);
      if (prior) { assert.equal(prior.digest, approval?.digest, 'Conflicting approval for one operation'); return; }
      const record = { id, deadlineMs: Date.now() + approvalMs, ...(approval ? {nonce:approval.nonce, digest:approval.digest} : {}) };
      save([...saved.records, record], 'replace');
      saved.records.push(record);
    }
  };
}

export async function recordedTransferState(records, status, scanFinalized, now = Date.now()) {
  let pending = false;
  let confirmed = false;
  let pruned = false;
  for (const {id, deadlineMs} of records) {
    const { httpStatus, body } = await status(id);
    if (httpStatus === 404 && body?.ok === false && body.error?.code === 'not-found' && body.error.details?.kind === 'passkey-transfer-not-found' &&
      Object.keys(body.error.details).length === 1) {
      assert.ok(now >= deadlineMs + retentionMs, 'A recent transfer operation is unexpectedly missing; check its journal before retrying');
      pruned = true;
      continue;
    }
    assert.equal(httpStatus, 200, 'Could not verify the saved transfer status; resume this run to retry');
    assert.equal(body?.operationId, id, 'Transfer status belongs to another operation');
    assert.ok(body.transactionHash === null || (typeof body.transactionHash === 'string' && txHash.test(body.transactionHash)), 'Invalid transfer transaction hash');
    if (body.state === 'prepared') assert.equal(body.transactionHash, null, 'Prepared transfer already has a transaction hash');
    if (body.state === 'confirmed') {
      assert.ok(body.transactionHash, 'Confirmed transfer has no transaction hash');
      confirmed = true;
    } else if (body.state === 'failed') {
      if (body.safeNonceConsumed !== true && !(body.transactionHash === null && body.privateApprovalClosed === true)) pending = true;
    } else {
      assert.ok(['prepared', 'pending', 'recovery-required'].includes(body.state), 'Unknown transfer status');
      pending = true;
    }
  }
  if (confirmed || ((pending || pruned) && scanFinalized && await scanFinalized())) return 'confirmed';
  if (pending) return 'pending';
  if (pruned) assert.ok(scanFinalized, 'A pruned operation requires a finalized scan');
  return 'ready';
}

export async function withAcceptanceJournal(root, { chainId, collection, token, recipient }, { verify, execute }) {
  assert.equal(chainId, sepolia.id);
  assert.ok(
    isAddress(collection) && collection.toLowerCase() !== zeroAddress && isTarotTokenId(token),
    'Invalid Sepolia acceptance scope'
  );
  const parent = join(root, '.operations/passkey-safe-sepolia', 'acceptance-' + token);
  privateDirectory(parent, root);
  return withMetadataLock(join(parent, 'operation.lock'), async () => {
    const scoped = join(parent, chainId + '-' + collection.toLowerCase());
    const legacyPath = join(parent, 'transactions.json');
    const legacyProof = join(parent, 'verified.json');
    const legacyTransactions = existsSync(legacyPath) ? readJson(legacyPath) : null;
    const completed = existsSync(legacyProof) ? readJson(legacyProof) : null;
    const legacy = legacyTransactions ?? completed;
    assert.ok(legacy || !existsSync(join(parent, 'authenticator.aes.json')), 'Missing collection identity for the legacy acceptance credential');
    for (const record of [legacyTransactions, completed].filter(Boolean)) {
      assert.ok(isAddress(record.collection) && (record.tokenId ?? record.token) === token &&
        (record.chainId === undefined || record.chainId === chainId), 'Invalid legacy acceptance scope');
      assert.equal(record.collection.toLowerCase(), legacy.collection.toLowerCase(), 'Contradictory legacy acceptance journals');
    }
    const matching = legacy?.collection.toLowerCase() === collection.toLowerCase();
    assert.ok(!matching || !existsSync(scoped), 'Two journals exist for this acceptance scope');
    const directory = matching ? parent : scoped;
    privateDirectory(directory, root);
    const file = join(directory, 'verified.json');
    if (!existsSync(file)) return execute(directory);
    const saved = readJson(file);
    assert.ok(
      saved.verified === true &&
        saved.chainId === chainId &&
        saved.collection.toLowerCase() === collection.toLowerCase() &&
        saved.token === token &&
        saved.receipt === tarotReceiptTokenId(token) &&
        saved.recipient.toLowerCase() === recipient.toLowerCase() &&
        isAddress(saved.holder) &&
        saved.holder.toLowerCase() !== zeroAddress,
      'Completed acceptance record has the wrong scope'
    );
    return verify(saved);
  });
}

export function acceptanceScan(directory, { firstBlock, collection, token, holder, recipient, chainId = sepolia.id }) {
  if (!directory) return {};
  const filePath = join(directory, 'finalized-scan.json');
  const scope = { chainId, firstBlock, collection: collection.toLowerCase(), token, holder: holder.toLowerCase(), recipient: recipient.toLowerCase() };
  const scan = {};
  if (existsSync(filePath)) {
    const saved = readJson(filePath);
    assert.deepEqual(saved.scope, scope, 'Finalized scan cursor belongs to another acceptance run');
    const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
    assert.ok(saved.version === 1 && Number.isSafeInteger(saved.nextBlock) && saved.nextBlock >= firstBlock &&
      Number.isSafeInteger(saved.checkpoint) && saved.checkpoint >= saved.nextBlock - 1 && hash(saved.checkpointHash) &&
      Number.isInteger(saved.span) && saved.span >= 1 && saved.span <= 1000 &&
      (saved.mintTx === undefined || hash(saved.mintTx)) && (saved.transferTx === undefined || (hash(saved.transferTx) && saved.mintTx)),
      'Invalid finalized scan cursor');
    Object.assign(scan, { nextBlock: BigInt(saved.nextBlock), span: BigInt(saved.span), mintTx: saved.mintTx, transferTx: saved.transferTx,
      resumeCheckpoint: { number: BigInt(saved.checkpoint), hash: saved.checkpointHash } });
  }
  scan.save = checkpoint => {
    const record = { version: 1, scope, nextBlock: Number(scan.nextBlock), span: Number(scan.span),
      checkpoint: Number(checkpoint.number), checkpointHash: checkpoint.hash, mintTx: scan.mintTx, transferTx: scan.transferTx };
    writeDurableFile({ filePath, source: JSON.stringify(record) + '\n', mode: 'replace', verificationMessage: 'Could not save the finalized scan cursor' });
  };
  scan.clear = () => rmSync(filePath, { force: true });
  return scan;
}
