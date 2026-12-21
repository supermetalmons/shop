import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeCall, decodeReturn, decodeEventLogs } from '../../shared/ethereum/abi.ts';
import { deliveryDigest, ethereumReceiptIdsHash, recoverEthereumAddress } from '../../shared/ethereum/crypto.ts';
import { RECEIPT_COLLECTION, RECEIPT_CONFIRMATIONS, ZERO_ADDRESS, receiptSha256, validateReceiptProof,
  type ReceiptAuthorization, type ReceiptChainProof, type ReceiptChainSnapshot, type ReceiptPlan,
  type ReceiptQuote, type ReceiptSignedTransaction, type ReceiptChainVerification } from './model.ts';
import { operationPaths, readReceiptJson, readReceiptPlan, receiptEvidenceExists, saveReceiptJson } from './files.ts';
import { createReceiptRpc, receiptInteger, type ReceiptRpc } from './rpc.ts';
import { decodeReceiptTransaction, type ReceiptSigner } from './signers.ts';

const REDEEM = 'redeemForDelivery(uint256[],(uint256,address,uint256,uint256,bytes32,uint256),bytes)';
const TYPES = ['uint256[]', '(uint256,address,uint256,uint256,bytes32,uint256)', 'bytes'];
export type ReceiptChainDependencies = {
  rpc?: ReceiptRpc; signer?: ReceiptSigner; now?: () => number;
  decodeTransaction?: typeof decodeReceiptTransaction; requireFinalized?: boolean; writeObservation?: boolean;
  readSnapshot?: typeof readReceiptChainSnapshot;
  preflightMetadata?: (directory: string) => Promise<void>;
};
export function receiptTransactionHash(raw: string): string {
  assert.match(raw, /^0x(?:[a-f0-9]{2})+$/i, 'Invalid signed transaction encoding');
  return `0x${Buffer.from(keccak_256(Buffer.from(raw.slice(2), 'hex'))).toString('hex')}`;
}
export function createReceiptOrderId(): number { return 2 ** 32 + randomInt(2 ** 32); }
const call = async (rpc: ReceiptRpc, signature: string, inputs: string[], values: unknown[], outputs: string[], block: unknown) =>
  decodeReturn(outputs, await rpc('eth_call', [{ to: RECEIPT_COLLECTION.contractAddress, data: encodeCall(signature, inputs, values) }, block]));
export async function readReceiptChainSnapshot(holder: string, tokenIds: string[], receiptIds: string[], orderId: number,
  rpc: ReceiptRpc = createReceiptRpc()): Promise<ReceiptChainSnapshot> {
  assert.equal(await rpc('eth_chainId'), '0x1', 'RPC is not Ethereum mainnet');
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const at = { blockHash: block.hash, requireCanonical: true };
  const entries = await Promise.all([
    rpc('eth_getCode', [RECEIPT_COLLECTION.contractAddress, at]), rpc('eth_getCode', [holder, at]),
    call(rpc, 'quoteSigner()', [], [], ['address'], at), call(rpc, 'redemptionsPaused()', [], [], ['bool'], at),
    call(rpc, 'deliveryConfigs(uint256)', ['uint256'], [1], ['address', 'address', 'uint16', 'uint256', 'uint256', 'uint256'], at),
    call(rpc, 'usedDeliveryOrders(uint256)', ['uint256'], [orderId], ['bool'], at),
    call(rpc, 'getTokenInfos(uint256[])', ['uint256[]'], [[...tokenIds, ...receiptIds]], ['(uint8,uint256,address)[]'], at),
    call(rpc, 'baseURI()', [], [], ['string'], at), rpc('eth_getTransactionCount', [holder, 'latest']),
    rpc('eth_getTransactionCount', [holder, 'pending']), rpc('eth_getBalance', [holder, 'pending']),
  ]);
  assert.equal(receiptTransactionHash(entries[0]), RECEIPT_COLLECTION.runtimeHash, 'Unexpected collection runtime');
  assert.equal(entries[7][0], RECEIPT_COLLECTION.metadataBaseUri, 'Unexpected metadata namespace');
  assert.equal((await rpc('eth_getBlockByNumber', [block.number, false])).hash, block.hash, 'Chain snapshot reorganized');
  const all = [...tokenIds, ...receiptIds];
  const infos = entries[6][0] as [bigint, bigint, string][];
  assert.equal(infos.length, all.length, 'Incomplete token information');
  return { blockNumber: receiptInteger(block.number), blockHash: block.hash, timestamp: receiptInteger(block.timestamp),
    baseFeeWei: BigInt(block.baseFeePerGas).toString(), holderCode: entries[1], quoteSigner: entries[2][0] as string,
    redemptionsPaused: entries[3][0] as boolean, deliveryConfig: entries[4].map(String), orderUsed: entries[5][0] as boolean,
    tokens: infos.map(([kind, displayId, owner], index) => ({ tokenId: all[index], kind: Number(kind), displayId: String(displayId), owner })),
    nonce: receiptInteger(entries[8]), pendingNonce: receiptInteger(entries[9]), etherBalanceWei: BigInt(entries[10]).toString() };
}
export function requireReceiptBefore(state: ReceiptChainSnapshot, input: Pick<ReceiptPlan, 'holder' | 'tokenIds' | 'receiptIds'>,
  frozen?: ReceiptChainSnapshot): void {
  assert.equal(state.holderCode, '0x', 'Only EOA holders are supported');
  assert.equal(state.redemptionsPaused, false, 'Onchain redemptions are paused');
  assert.equal(state.orderUsed, false, 'Operator order is already consumed');
  assert.match(state.quoteSigner, /^0x[0-9a-f]{40}$/);
  assert.notEqual(state.quoteSigner, ZERO_ADDRESS);
  assert.equal(state.nonce, state.pendingNonce, 'Holder has a pending transaction');
  const [first, second, share] = state.deliveryConfig;
  assert.notEqual(first, ZERO_ADDRESS, 'Delivery config 1 is not registered');
  assert.notEqual(first, RECEIPT_COLLECTION.contractAddress);
  assert.notEqual(first, second);
  assert.ok(second === ZERO_ADDRESS ? share === '0' : BigInt(share) > 0n && BigInt(share) < 10000n, 'Invalid delivery config');
  if (frozen) {
    assert.equal(state.nonce, frozen.nonce, 'Holder nonce changed');
    assert.equal(state.quoteSigner, frozen.quoteSigner, 'Authorization signer changed');
    assert.deepEqual(state.deliveryConfig.slice(0, 3), frozen.deliveryConfig.slice(0, 3), 'Delivery routing changed');
  }
  assert.deepEqual(state.tokens, [
    ...input.tokenIds.map(tokenId => ({ tokenId, kind: 1, displayId: tokenId, owner: input.holder })),
    ...input.receiptIds.map(tokenId => ({ tokenId, kind: 0, displayId: '0', owner: ZERO_ADDRESS })),
  ], 'Original ownership or receipt existence changed');
}
function quoteFor(plan: ReceiptPlan, deadline: number): ReceiptQuote {
  return { orderId: plan.orderId, wallet: plan.holder, fee: '0', deadline,
    receiptIdsHash: ethereumReceiptIdsHash(plan.receiptIds), configId: 1 };
}
export function receiptRedemptionData(plan: Pick<ReceiptPlan, 'tokenIds'>, quote: ReceiptQuote, signature: string): string {
  return encodeCall(REDEEM, TYPES, [plan.tokenIds,
    [quote.orderId, quote.wallet, quote.fee, quote.deadline, quote.receiptIdsHash, quote.configId], signature]);
}
export function validateReceiptAuthorization(record: ReceiptAuthorization, plan: ReceiptPlan): void {
  assert.equal(record.version, 1);
  assert.equal(record.planSha256, plan.planSha256);
  assert.ok(Number.isSafeInteger(record.quote.deadline) && record.quote.deadline > 0);
  assert.ok(isDeepStrictEqual(record.quote, quoteFor(plan, record.quote.deadline)), 'Authorization quote differs from the frozen operation');
  const digest = deliveryDigest({ ...record.quote, chainId: 1, contractAddress: plan.scope.contractAddress, tokenIds: plan.tokenIds });
  assert.equal(record.digest, digest, 'Authorization digest changed');
  assert.match(record.signature, /^0x[a-f0-9]{128}(?:1b|1c)$/i, 'Invalid canonical authorization signature');
  assert.equal(recoverEthereumAddress(digest, record.signature), plan.before.quoteSigner, 'Wrong authorization signer');
  assert.ok(record.data === receiptRedemptionData(plan, record.quote, record.signature), 'Authorization calldata changed');
  if (record.renewedFrom) {
    assert.match(record.renewedFrom.digest, /^0x[a-f0-9]{64}$/i, 'Invalid previous authorization digest');
    assert.ok(Number.isSafeInteger(record.renewedFrom.deadline) && record.renewedFrom.deadline > 0 &&
      record.renewedFrom.deadline < record.quote.deadline, 'Invalid previous authorization deadline');
  }
}
export function validateReceiptSignedTransaction(record: ReceiptSignedTransaction, plan: ReceiptPlan,
  decoder = decodeReceiptTransaction): void {
  validateReceiptAuthorization(record, plan);
  const tx = decoder(record.raw);
  assert.equal(BigInt(tx.type), 2n);
  assert.equal(BigInt(tx.chainId), 1n);
  assert.equal((tx.signer ?? tx.from).toLowerCase(), plan.holder);
  assert.equal(tx.to.toLowerCase(), plan.scope.contractAddress);
  assert.ok(tx.input === record.data, 'Signed transaction calldata does not match the frozen redemption');
  assert.equal(BigInt(tx.value), 0n);
  assert.equal(BigInt(tx.nonce), BigInt(plan.before.nonce));
  assert.equal(record.nonce, plan.before.nonce);
  for (const [field, key] of [['gas', 'gasLimit'], ['maxFeePerGas', 'maxFeePerGas'], ['maxPriorityFeePerGas', 'maxPriorityFeePerGas']] as const) {
    assert.equal(BigInt(tx[field]), BigInt(record[key]));
  }
  assert.ok(isDeepStrictEqual(tx.accessList ?? [], []), 'Signed transaction has an unexpected access list');
  assert.ok(BigInt(record.gasLimit) > 0n && BigInt(record.gasLimit) <= 5_000_000n, 'Invalid gas limit');
  assert.ok(BigInt(record.maxPriorityFeePerGas) >= 0n && BigInt(record.maxPriorityFeePerGas) <= BigInt(record.maxFeePerGas));
  assert.equal(BigInt(record.maximumFeeWei), BigInt(record.gasLimit) * BigInt(record.maxFeePerGas));
  assert.ok(BigInt(record.maximumFeeWei) <= BigInt(plan.maximumFeeWei), 'Maximum gas fee exceeded');
  assert.equal(receiptTransactionHash(record.raw), record.hash);
}
async function requireMetadataJournal(directory: string, plan: ReceiptPlan): Promise<void> {
  const journal = await readReceiptJson<Record<string, unknown>>(operationPaths(directory).metadataJournal);
  assert.ok(journal, 'Prepare and freeze receipt metadata before signing');
  const { journalSha256, ...body } = journal;
  assert.equal(journalSha256, plan.metadataJournalSha256, 'Metadata journal changed');
  assert.equal(receiptSha256(JSON.stringify(body)), journalSha256, 'Metadata journal checksum mismatch');
}
export async function signReceiptRedemption(directory: string, dependencies: ReceiptChainDependencies = {},
  options: { renewAuthorization?: boolean } = {}) {
  const plan = await readReceiptPlan(directory), paths = operationPaths(directory);
  if (options.renewAuthorization) {
    for (const path of [paths.transaction, paths.submission, paths.proof]) {
      assert.ok(!await receiptEvidenceExists(path), 'Authorization renewal requires no signed transaction, submission, or proof; reconcile this operation');
    }
  }
  const saved = await readReceiptJson<ReceiptSignedTransaction>(paths.transaction);
  if (saved) {
    validateReceiptSignedTransaction(saved, plan, dependencies.decodeTransaction);
    return { status: 'signed-existing', transactionHash: saved.hash };
  }
  assert.ok(!await readReceiptJson(paths.proof), 'Operation already completed');
  assert.ok(dependencies.preflightMetadata, 'Signing requires a live prepared-metadata preflight');
  await dependencies.preflightMetadata(directory);
  const rpc = dependencies.rpc ?? createReceiptRpc(), now = dependencies.now ?? Date.now;
  const state = await (dependencies.readSnapshot ?? readReceiptChainSnapshot)(plan.holder, plan.tokenIds, plan.receiptIds, plan.orderId, rpc);
  requireReceiptBefore(state, plan, plan.before);
  await requireMetadataJournal(directory, plan);
  assert.ok(dependencies.signer, 'Provide local signer profiles for signing');
  let authorization = await readReceiptJson<ReceiptAuthorization>(paths.authorization);
  if (authorization) validateReceiptAuthorization(authorization, plan);
  if (options.renewAuthorization) {
    assert.ok(authorization, 'There is no saved authorization to renew');
    assert.ok(authorization.quote.deadline < Math.min(state.timestamp, Math.floor(now() / 1000)),
      'Authorization must expire onchain and locally before renewal');
  }
  if (!authorization || options.renewAuthorization) {
    const previous = authorization;
    const deadline = Math.min(state.timestamp, Math.floor(now() / 1000)) + 600;
    assert.ok(deadline - Math.max(state.timestamp, Math.floor(now() / 1000)) >= 120, 'Chain time is stale');
    const quote = quoteFor(plan, deadline);
    const digest = deliveryDigest({ ...quote, chainId: 1, contractAddress: plan.scope.contractAddress, tokenIds: plan.tokenIds });
    assert.equal(await dependencies.signer.address(state.quoteSigner), state.quoteSigner);
    const signature = await dependencies.signer.signDigest(state.quoteSigner, digest);
    authorization = { version: 1, planSha256: plan.planSha256, quote, digest, signature,
      data: receiptRedemptionData(plan, quote, signature), signedAt: new Date(now()).toISOString(),
      ...(previous ? { renewedFrom: { digest: previous.digest, deadline: previous.quote.deadline } } : {}) };
    validateReceiptAuthorization(authorization, plan);
    await saveReceiptJson(paths.authorization, authorization, !previous);
  }
  validateReceiptAuthorization(authorization, plan);
  assert.ok(authorization.quote.deadline - Math.max(state.timestamp, Math.floor(now() / 1000)) >= 120,
    'Authorization expired or needs reviewed renewal; use sign --renew-authorization after expiry if no transaction was signed or submitted');
  const request = { from: plan.holder, to: plan.scope.contractAddress, data: authorization.data, value: '0x0' };
  assert.equal(await rpc('eth_call', [request, 'pending']), '0x', 'Redemption simulation failed');
  const gasEstimate = BigInt(await rpc('eth_estimateGas', [request]));
  const gasLimit = gasEstimate * 125n / 100n + 5000n;
  const suggested = BigInt(await rpc('eth_maxPriorityFeePerGas'));
  const priority = suggested > 10000000n ? suggested : 10000000n;
  const maxFee = BigInt(state.baseFeeWei) * 2n + priority;
  const maximumFeeWei = gasLimit * maxFee;
  assert.ok(maximumFeeWei <= BigInt(plan.maximumFeeWei), 'Gas cost exceeds the frozen budget');
  assert.ok(BigInt(state.etherBalanceWei) >= maximumFeeWei, 'Insufficient ETH for gas');
  assert.ok(gasLimit <= 5_000_000n, 'Gas limit exceeds the operator bound');
  assert.equal(await dependencies.signer.address(plan.holder), plan.holder);
  const transaction = { to: plan.scope.contractAddress, data: authorization.data, nonce: plan.before.nonce,
    gasLimit: gasLimit.toString(), maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: priority.toString() };
  const raw = await dependencies.signer.signTransaction(plan.holder, transaction);
  const record: ReceiptSignedTransaction = { ...authorization, ...transaction, gasEstimate: gasEstimate.toString(),
    maximumFeeWei: maximumFeeWei.toString(), raw, hash: receiptTransactionHash(raw) };
  validateReceiptSignedTransaction(record, plan, dependencies.decodeTransaction);
  await saveReceiptJson(paths.transaction, record, true);
  return { status: 'signed', transactionHash: record.hash, nonce: record.nonce, maximumFeeWei: record.maximumFeeWei,
    authorizationDeadline: authorization.quote.deadline };
}
export async function broadcastReceiptRedemption(directory: string, dependencies: ReceiptChainDependencies = {}) {
  const plan = await readReceiptPlan(directory), paths = operationPaths(directory);
  const record = await readReceiptJson<ReceiptSignedTransaction>(paths.transaction);
  assert.ok(record, 'Sign and journal the redemption before broadcasting');
  validateReceiptSignedTransaction(record, plan, dependencies.decodeTransaction);
  const rpc = dependencies.rpc ?? createReceiptRpc(), now = dependencies.now ?? Date.now;
  assert.equal(await rpc('eth_chainId'), '0x1');
  if (await rpc('eth_getTransactionByHash', [record.hash])) return { status: 'broadcast-existing', transactionHash: record.hash };
  assert.ok(dependencies.preflightMetadata, 'Broadcast requires a live prepared-metadata preflight');
  await dependencies.preflightMetadata(directory);
  const state = await (dependencies.readSnapshot ?? readReceiptChainSnapshot)(plan.holder, plan.tokenIds, plan.receiptIds, plan.orderId, rpc);
  requireReceiptBefore(state, plan, plan.before);
  await requireMetadataJournal(directory, plan);
  const remaining = record.quote.deadline - Math.max(state.timestamp, Math.floor(now() / 1000));
  assert.ok(remaining >= 90 && remaining <= 600, 'Authorization has insufficient remaining lifetime; reconcile before renewal');
  assert.ok(BigInt(state.baseFeeWei) + BigInt(record.maxPriorityFeePerGas) <= BigInt(record.maxFeePerGas), 'Frozen fee cap is stale');
  assert.ok(BigInt(state.etherBalanceWei) >= BigInt(record.maximumFeeWei), 'Insufficient ETH for gas');
  const request = { from: plan.holder, to: plan.scope.contractAddress, data: record.data, value: '0x0' };
  assert.equal(await rpc('eth_call', [request, 'pending']), '0x', 'Redemption simulation failed');
  assert.ok(BigInt(await rpc('eth_estimateGas', [request])) <= BigInt(record.gasLimit), 'Gas estimate increased');
  await saveReceiptJson(paths.submission, { transactionHash: record.hash, attemptedAt: new Date(now()).toISOString() });
  assert.equal(receiptInteger(await rpc('eth_getTransactionCount', [plan.holder, 'pending'])), record.nonce, 'Holder nonce changed');
  assert.equal(await rpc('eth_chainId'), '0x1');
  assert.equal(await rpc('eth_sendRawTransaction', [record.raw]), record.hash, 'RPC transaction hash mismatch');
  await saveReceiptJson(paths.submission, { transactionHash: record.hash, acceptedAt: new Date(now()).toISOString() });
  return { status: 'broadcast', transactionHash: record.hash };
}
export function validateReceiptRedemptionEvents(plan: Pick<ReceiptPlan, 'holder' | 'tokenIds' | 'receiptIds' | 'orderId' | 'configId'>,
  logs: Parameters<typeof decodeEventLogs>[0], contractAddress: string = RECEIPT_COLLECTION.contractAddress): void {
  const events = decodeEventLogs(logs, contractAddress).map(({ log: _log, ...event }) => event);
  assert.deepEqual(events, [
    ...plan.tokenIds.map(tokenId => ({ name: 'Transfer', from: plan.holder, to: ZERO_ADDRESS, tokenId })),
    ...plan.receiptIds.map(tokenId => ({ name: 'Transfer', from: ZERO_ADDRESS, to: plan.holder, tokenId })),
    { name: 'DeliveryRedeemed', orderId: plan.orderId, wallet: plan.holder, fee: '0', tokenIds: plan.tokenIds, receiptIds: plan.receiptIds, configId: plan.configId },
  ], 'Receipt redemption events do not match the frozen selection');
}
function validateOnchainCalldata(plan: ReceiptPlan, transaction: any): void {
  assert.equal(transaction.input.slice(0, 10), encodeCall(REDEEM, [], []));
  const [ids, tuple, signature] = decodeReturn(TYPES, `0x${transaction.input.slice(10)}`) as [bigint[], [bigint, string, bigint, bigint, string, bigint], string];
  assert.deepEqual(ids.map(String), plan.tokenIds);
  const quote = { orderId: Number(tuple[0]), wallet: tuple[1], fee: String(tuple[2]), deadline: Number(tuple[3]), receiptIdsHash: tuple[4], configId: Number(tuple[5]) } as ReceiptQuote;
  validateReceiptAuthorization({ version: 1, planSha256: plan.planSha256, quote, signature, data: transaction.input,
    digest: deliveryDigest({ ...quote, chainId: 1, contractAddress: plan.scope.contractAddress, tokenIds: plan.tokenIds }), signedAt: '' }, plan);
}
export async function verifyReceiptChain(directory: string, dependencies: ReceiptChainDependencies = {}): Promise<ReceiptChainVerification> {
  const plan = await readReceiptPlan(directory), paths = operationPaths(directory);
  const existing = await readReceiptJson<ReceiptChainProof>(paths.proof);
  if (existing) validateReceiptProof(existing, plan);
  const signed = existing ? null : await readReceiptJson<ReceiptSignedTransaction>(paths.transaction);
  if (signed) validateReceiptSignedTransaction(signed, plan, dependencies.decodeTransaction);
  const hash = existing?.transactionHash ?? signed?.hash;
  assert.ok(hash, 'No signed or confirmed redemption is available');
  const rpc = dependencies.rpc ?? createReceiptRpc();
  assert.equal(await rpc('eth_chainId'), '0x1');
  const receipt = await rpc('eth_getTransactionReceipt', [hash]);
  assert.ok(receipt, 'Redemption is awaiting its receipt');
  assert.equal(receipt.status, '0x1', 'Redemption reverted; reconcile the saved operation');
  assert.equal(receipt.from.toLowerCase(), plan.holder);
  assert.equal(receipt.to.toLowerCase(), plan.scope.contractAddress);
  assert.equal(receipt.transactionHash, hash);
  assert.equal((await rpc('eth_getBlockByNumber', [receipt.blockNumber, false])).hash, receipt.blockHash, 'Redemption receipt is not canonical');
  const transaction = await rpc('eth_getTransactionByHash', [hash]);
  assert.equal(transaction.blockHash, receipt.blockHash);
  assert.equal(transaction.from.toLowerCase(), plan.holder);
  assert.equal(transaction.to.toLowerCase(), plan.scope.contractAddress);
  assert.equal(receiptInteger(transaction.nonce), plan.before.nonce);
  assert.equal(BigInt(transaction.value), 0n);
  validateOnchainCalldata(plan, transaction);
  validateReceiptRedemptionEvents(plan, receipt.logs, plan.scope.contractAddress);
  const after = await (dependencies.readSnapshot ?? readReceiptChainSnapshot)(plan.holder, plan.tokenIds, plan.receiptIds, plan.orderId, rpc);
  const receiptBlockNumber = receiptInteger(receipt.blockNumber);
  const confirmations = after.blockNumber - receiptBlockNumber + 1;
  assert.ok(confirmations >= RECEIPT_CONFIRMATIONS, 'Redemption needs three canonical confirmations');
  assert.equal(after.orderUsed, true);
  assert.deepEqual(after.tokens.slice(0, plan.tokenIds.length), plan.tokenIds.map(tokenId => ({ tokenId, kind: 0, displayId: '0', owner: ZERO_ADDRESS })));
  const currentOwners = after.tokens.slice(plan.tokenIds.length).map((token, index) => {
    assert.equal(token.kind, 4);
    assert.equal(token.displayId, plan.tokenIds[index]);
    assert.notEqual(token.owner, ZERO_ADDRESS);
    return { tokenId: token.tokenId, owner: token.owner };
  });
  const at = { blockHash: after.blockHash, requireCanonical: true };
  const tokenURIs: string[] = [];
  for (let offset = 0; offset < plan.tokenIds.length; offset += 30) {
    const ids = plan.tokenIds.slice(offset, offset + 30);
    tokenURIs.push(...(await call(rpc, 'previewTokenURIs(uint8[],uint256[])', ['uint8[]', 'uint256[]'],
      [ids.map(() => 4), ids], ['string[]'], at))[0] as string[]);
  }
  const proof: ReceiptChainProof = { version: 1, status: 'confirmed', planSha256: plan.planSha256, chainId: 1,
    contractAddress: plan.scope.contractAddress, holder: plan.holder, tokenIds: plan.tokenIds, receiptIds: plan.receiptIds,
    transactionHash: hash, orderId: plan.orderId, feeWei: '0', configId: 1, receiptBlockNumber,
    receiptBlockHash: receipt.blockHash, tokenURIs, gasCostWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString() };
  validateReceiptProof(proof, plan);
  if (existing) assert.deepEqual(proof, existing, 'Confirmed redemption proof changed');
  const finalizedBlock = dependencies.requireFinalized ? await rpc('eth_getBlockByNumber', ['finalized', false]) : null;
  if (dependencies.requireFinalized) assert.ok(finalizedBlock && receiptInteger(finalizedBlock.number) >= receiptBlockNumber, 'Redemption is not finalized');
  assert.equal((await rpc('eth_getBlockByNumber', [receipt.blockNumber, false])).hash, receipt.blockHash, 'Redemption reorganized during verification');
  assert.equal((await rpc('eth_getBlockByNumber', [`0x${after.blockNumber.toString(16)}`, false])).hash, after.blockHash, 'Observation reorganized');
  if (!existing) await saveReceiptJson(paths.proof, proof, true);
  const observation = { checkedAt: new Date((dependencies.now ?? Date.now)()).toISOString(), blockNumber: after.blockNumber,
    blockHash: after.blockHash, confirmations, currentOwners, finalized: Boolean(finalizedBlock),
    ...(finalizedBlock ? { finalizedBlockNumber: receiptInteger(finalizedBlock.number), finalizedBlockHash: finalizedBlock.hash } : {}) };
  if (dependencies.writeObservation !== false) await saveReceiptJson(paths.observation, observation);
  return { proof, observation };
}
