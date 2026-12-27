import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodeAbi, ETHEREUM_EVENT_TOPICS, type EthereumLog } from '../../../../shared/ethereum/abi.ts';
import { deliveryDigest, ethereumReceiptIdsHash, ethereumSignerAddress, signDigest } from '../../../../shared/ethereum/crypto.ts';
import { RECEIPT_COLLECTION, ZERO_ADDRESS, receiptSha256, type ReceiptAuthorization, type ReceiptChainSnapshot, type ReceiptPlan,
  type ReceiptChainProof, type ReceiptSignedTransaction } from '../../../../scripts/ethereum-receipts/model.ts';
import { ensureReceiptDirectory, operationPaths, saveReceiptJson, readReceiptJson } from '../../../../scripts/ethereum-receipts/files.ts';
import { requireReceiptBefore, receiptRedemptionData, validateReceiptAuthorization, validateReceiptRedemptionEvents,
  verifyReceiptChain, broadcastReceiptRedemption, receiptTransactionHash, signReceiptRedemption,
  validateReceiptSignedTransaction } from '../../../../scripts/ethereum-receipts/chain.ts';
import { createReceiptRpc } from '../../../../scripts/ethereum-receipts/rpc.ts';
import type { ReceiptTransactionRequest } from '../../../../scripts/ethereum-receipts/signers.ts';

const privateKey = `0x${'11'.repeat(32)}`, holder = `0x${'22'.repeat(20)}`, receiver = `0x${'33'.repeat(20)}`;
const ids = ['1', '3'], receipts = ['1000001', '1000003'];
const blockHash = `0x${'aa'.repeat(32)}`, receiptBlockHash = `0x${'bb'.repeat(32)}`, txHash = `0x${'cc'.repeat(32)}`;
function fixture() {
  const before: ReceiptChainSnapshot = { blockNumber: 100, blockHash, timestamp: 1000, baseFeeWei: '10',
    quoteSigner: ethereumSignerAddress(privateKey), redemptionsPaused: false, holderCode: '0x', deliveryConfig: [holder, ZERO_ADDRESS, '0', '0', '0', '0'],
    orderUsed: false, nonce: 4, pendingNonce: 4, etherBalanceWei: '1000000000000000000',
    tokens: [...ids.map(tokenId => ({ tokenId, kind: 1, displayId: tokenId, owner: holder })),
      ...receipts.map(tokenId => ({ tokenId, kind: 0, displayId: '0', owner: ZERO_ADDRESS }))] };
  const metadata = { version: 1 };
  const metadataJournalSha256 = receiptSha256(JSON.stringify(metadata));
  const body = { version: 1 as const, preparedAt: new Date(1000000).toISOString(), scope: { ...RECEIPT_COLLECTION, registryRevision: 1, catalogRevision: 0 },
    holder, tokenIds: ids, receiptIds: receipts, orderId: 2 ** 32 + 10, configId: 1 as const, feeWei: '0' as const,
    maximumFeeWei: '100000000000000', imageManifestSha256: '1'.repeat(64), metadataJournalSha256,
    images: ids.map((tokenId, index) => ({ tokenId, receiptTokenId: receipts[index] })) as ReceiptPlan['images'], before };
  const plan: ReceiptPlan = { ...body, planSha256: receiptSha256(JSON.stringify(body)) };
  const quote = { orderId: plan.orderId, wallet: holder, fee: '0' as const, deadline: 1500,
    receiptIdsHash: ethereumReceiptIdsHash(receipts), configId: 1 as const };
  const digest = deliveryDigest({ ...quote, chainId: 1, contractAddress: plan.scope.contractAddress, tokenIds: ids });
  const signature = signDigest(privateKey, digest);
  const authorization: ReceiptAuthorization = { version: 1, planSha256: plan.planSha256, quote, digest, signature,
    data: receiptRedemptionData(plan, quote, signature), signedAt: new Date(1000000).toISOString() };
  const topic = (value: string | number) => encodeAbi([typeof value === 'number' ? 'uint256' : 'address'], [value]);
  const logs: EthereumLog[] = [
    ...ids.map(tokenId => ({ address: plan.scope.contractAddress, topics: [ETHEREUM_EVENT_TOPICS.Transfer, topic(holder), topic(ZERO_ADDRESS), topic(Number(tokenId))], data: '0x' })),
    ...receipts.map(tokenId => ({ address: plan.scope.contractAddress, topics: [ETHEREUM_EVENT_TOPICS.Transfer, topic(ZERO_ADDRESS), topic(holder), topic(Number(tokenId))], data: '0x' })),
    { address: plan.scope.contractAddress, topics: [ETHEREUM_EVENT_TOPICS.DeliveryRedeemed, topic(plan.orderId), topic(holder)],
      data: encodeAbi(['uint256', 'uint256[]', 'uint256[]', 'uint256'], [0, ids, receipts, 1]) },
  ];
  return { plan, authorization, logs, metadata: { ...metadata, journalSha256: metadataJournalSha256 } };
}
test('authorization and redemption events reject changed pairings and foreign signer', () => {
  const { plan, authorization, logs } = fixture();
  validateReceiptAuthorization(authorization, plan);
  validateReceiptRedemptionEvents(plan, logs);
  assert.throws(() => validateReceiptAuthorization({ ...authorization, quote: { ...authorization.quote, fee: '1' as '0' } }, plan));
  assert.throws(() => validateReceiptAuthorization({ ...authorization, signature: signDigest(`0x${'44'.repeat(32)}`, authorization.digest) }, plan));
  assert.throws(() => validateReceiptAuthorization({ ...authorization, data: `${authorization.data}00` }, plan), error =>
    error instanceof Error && !error.message.includes(authorization.signature.slice(2)) && /calldata changed/.test(error.message));
  assert.throws(() => validateReceiptRedemptionEvents({ ...plan, receiptIds: [...plan.receiptIds].reverse() }, logs));
  assert.throws(() => requireReceiptBefore({ ...plan.before, nonce: 5, pendingNonce: 5 }, plan, plan.before), /nonce changed/);
  assert.throws(() => requireReceiptBefore({ ...plan.before, redemptionsPaused: true }, plan), /paused/);
  requireReceiptBefore(plan.before, plan);
});
test('read retries are bounded, oversized bodies abort, and transaction sends never retry', async () => {
  let requests = 0;
  const rpc = createReceiptRpc({ fetch: async () => ++requests < 3 ? new Response('', { status: 503 }) : Response.json({ result: '0x1' }), sleep: async () => {} });
  assert.equal(await rpc('eth_chainId'), '0x1'); assert.equal(requests, 3);
  requests = 0;
  const sender = createReceiptRpc({ fetch: async () => { requests++; throw Error('ambiguous'); }, sleep: async () => {} });
  await assert.rejects(sender('eth_sendRawTransaction', ['0x01']), /reconcile/); assert.equal(requests, 1);
  const oversized = createReceiptRpc({ fetch: async () => new Response('x'.repeat(2 * 1024 * 1024 + 1)), sleep: async () => {} });
  await assert.rejects(oversized('eth_chainId'), /too-large/);
});
test('confirmed proof verifies after receipts transfer and private journals are pruned', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-proof-')));
  try {
    await ensureReceiptDirectory(directory);
    const { plan, authorization, logs } = fixture(), paths = operationPaths(directory);
    await saveReceiptJson(paths.plan, plan, true);
    const proof: ReceiptChainProof = { version: 1, status: 'confirmed', planSha256: plan.planSha256, chainId: 1,
      contractAddress: plan.scope.contractAddress, holder, tokenIds: ids, receiptIds: receipts, transactionHash: txHash,
      orderId: plan.orderId, feeWei: '0', configId: 1, receiptBlockNumber: 101, receiptBlockHash,
      tokenURIs: receipts.map(id => `${plan.scope.metadataBaseUri}${id}.json`), gasCostWei: '100' };
    await saveReceiptJson(paths.proof, proof, true);
    const proofBytes = await readFile(paths.proof, 'utf8');
    const after = { ...plan.before, blockNumber: 105, orderUsed: true, tokens: [
      ...ids.map(tokenId => ({ tokenId, kind: 0, displayId: '0', owner: ZERO_ADDRESS })),
      ...receipts.map((tokenId, i) => ({ tokenId, kind: 4, displayId: ids[i], owner: receiver })),
    ] };
    const rpc = async (method: string, params: unknown[] = []) => {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getTransactionReceipt') return { status: '0x1', from: holder, to: plan.scope.contractAddress,
        transactionHash: txHash, blockNumber: '0x65', blockHash: receiptBlockHash, gasUsed: '0xa', effectiveGasPrice: '0xa', logs };
      if (method === 'eth_getTransactionByHash') return { from: holder, to: plan.scope.contractAddress, value: '0x0', nonce: '0x4',
        blockHash: receiptBlockHash, input: authorization.data };
      if (method === 'eth_getBlockByNumber') return params[0] === 'finalized' ? { number: '0x68', hash: blockHash }
        : { hash: params[0] === '0x65' ? receiptBlockHash : blockHash };
      if (method === 'eth_call') return encodeAbi(['string[]'], [proof.tokenURIs]);
      throw Error(method);
    };
    const checked = await verifyReceiptChain(directory, { rpc, readSnapshot: async () => after, requireFinalized: true, writeObservation: false });
    assert.ok(checked.observation.finalized);
    assert.ok(checked.observation.currentOwners.every(item => item.owner === receiver));
    assert.equal(await readFile(paths.proof, 'utf8'), proofBytes);
    await assert.rejects(readFile(paths.observation), { code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('uncertain broadcast resumes the saved hash without a second send', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-broadcast-')));
  try {
    await ensureReceiptDirectory(directory);
    const { plan, authorization, metadata } = fixture(), paths = operationPaths(directory);
    const raw = '0x0102', hash = receiptTransactionHash(raw);
    const record: ReceiptSignedTransaction = { ...authorization, nonce: 4, gasEstimate: '50000', gasLimit: '70000', maxFeePerGas: '100',
      maxPriorityFeePerGas: '10', maximumFeeWei: '7000000', raw, hash };
    await saveReceiptJson(paths.plan, plan, true); await saveReceiptJson(paths.transaction, record, true);
    await saveReceiptJson(paths.metadataJournal, metadata, true);
    const decoder = () => ({ type: '0x2', chainId: '0x1', from: holder, to: plan.scope.contractAddress, value: '0x0', nonce: '0x4',
      gas: '0x11170', maxFeePerGas: '0x64', maxPriorityFeePerGas: '0xa', input: authorization.data, accessList: [] });
    assert.throws(() => validateReceiptSignedTransaction(record, plan, () => ({ ...decoder(), input: `${authorization.data}00` })), error =>
      error instanceof Error && /calldata/.test(error.message) && !error.message.includes(authorization.signature.slice(2)) &&
      !error.message.includes(authorization.data) && !error.message.includes(raw));
    let accepted = false, sends = 0;
    const rpc = async (method: string) => {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getTransactionByHash') return accepted ? { hash } : null;
      if (method === 'eth_call') return '0x';
      if (method === 'eth_estimateGas') return '0xc350';
      if (method === 'eth_getTransactionCount') return '0x4';
      if (method === 'eth_sendRawTransaction') { sends++; accepted = true; throw Error('uncertain response'); }
      throw Error(method);
    };
    const dependencies = { rpc, readSnapshot: async () => plan.before, now: () => 1000000, decodeTransaction: decoder, preflightMetadata: async () => {} };
    await assert.rejects(broadcastReceiptRedemption(directory, { ...dependencies, preflightMetadata: async () => { throw Error('Receipt PNG changed'); } }), /PNG changed/);
    assert.equal(sends, 0);
    await assert.rejects(broadcastReceiptRedemption(directory, { ...dependencies, now: () => 2000000 }), /lifetime/);
    await assert.rejects(broadcastReceiptRedemption(directory, { ...dependencies,
      readSnapshot: async () => ({ ...plan.before, nonce: 5, pendingNonce: 5 }) }), /nonce changed/);
    assert.equal(sends, 0);
    await assert.rejects(broadcastReceiptRedemption(directory, dependencies), /uncertain/);
    const result = await broadcastReceiptRedemption(directory, dependencies);
    assert.equal(result.status, 'broadcast-existing'); assert.equal(sends, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('stale metadata prevents signatures and malformed private JSON does not leak its contents', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-private-')));
  try {
    await ensureReceiptDirectory(directory);
    const { plan, authorization } = fixture(), paths = operationPaths(directory);
    await saveReceiptJson(paths.plan, plan, true);
    let signatures = 0;
    const signer = { address: async (address: string) => address, signDigest: async () => { signatures++; return ''; }, signTransaction: async () => { signatures++; return ''; } };
    await assert.rejects(signReceiptRedemption(directory, { signer, preflightMetadata: async () => { throw Error('Registry revision changed'); } }), /Registry revision changed/);
    assert.equal(signatures, 0);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(paths.authorization, `{"signature":"${authorization.signature}`, { mode: 0o600 });
    await assert.rejects(readReceiptJson(paths.authorization), error => error instanceof Error &&
      /Invalid receipt evidence JSON/.test(error.message) && !error.message.includes(authorization.signature));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('expired authorization-only signing renews explicitly and resumes an interrupted renewal', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-renewal-')));
  try {
    await ensureReceiptDirectory(directory);
    const { plan, metadata } = fixture(), paths = operationPaths(directory);
    await saveReceiptJson(paths.plan, plan, true);
    await saveReceiptJson(paths.metadataJournal, metadata, true);
    const planBytes = await readFile(paths.plan, 'utf8');
    let now = 1000000, authorizations = 0, transactions = 0, failSimulation = true;
    let transaction: ReceiptTransactionRequest | undefined;
    const dependencies = {
      now: () => now, preflightMetadata: async () => {},
      readSnapshot: async () => ({ ...plan.before, timestamp: Math.floor(now / 1000) }),
      rpc: async (method: string) => {
        if (method === 'eth_call') { if (failSimulation) throw Error('Transient simulation transport failure'); return '0x'; }
        if (method === 'eth_estimateGas') return '0xc350';
        if (method === 'eth_maxPriorityFeePerGas') return '0xa';
        throw Error(method);
      },
      signer: {
        address: async (address: string) => address,
        signDigest: async (_address: string, digest: string) => { authorizations++; return signDigest(privateKey, digest); },
        signTransaction: async (_address: string, request: ReceiptTransactionRequest) => {
          transactions++; transaction = request; return '0x0102';
        },
      },
      decodeTransaction: () => ({ type: '0x2', chainId: '0x1', from: holder, to: transaction!.to, value: '0x0',
        nonce: transaction!.nonce, gas: transaction!.gasLimit, maxFeePerGas: transaction!.maxFeePerGas,
        maxPriorityFeePerGas: transaction!.maxPriorityFeePerGas, input: transaction!.data, accessList: [] }),
    };
    const renewal = { renewAuthorization: true };
    await assert.rejects(signReceiptRedemption(directory, dependencies, renewal), /no saved authorization/);
    await assert.rejects(signReceiptRedemption(directory, dependencies), /Transient simulation/);
    const original = (await readReceiptJson<ReceiptAuthorization>(paths.authorization))!;
    assert.equal(authorizations, 1); assert.equal(transactions, 0);
    await assert.rejects(signReceiptRedemption(directory, dependencies, renewal), /must expire/);
    now += 601000;
    await assert.rejects(signReceiptRedemption(directory, dependencies), /--renew-authorization/);
    await assert.rejects(signReceiptRedemption(directory, { ...dependencies,
      readSnapshot: async () => ({ ...plan.before, timestamp: 1601, nonce: 5, pendingNonce: 5 }) }, renewal), /nonce changed/);
    await assert.rejects(signReceiptRedemption(directory, { ...dependencies,
      readSnapshot: async () => ({ ...plan.before, timestamp: 1601, orderUsed: true }) }, renewal), /already consumed/);
    await assert.rejects(signReceiptRedemption(directory, { ...dependencies,
      preflightMetadata: async () => { throw Error('Metadata changed'); } }, renewal), /Metadata changed/);
    for (const path of [paths.transaction, paths.submission, paths.proof]) {
      await saveReceiptJson(path, null, true);
      await assert.rejects(signReceiptRedemption(directory, dependencies, renewal), /requires no signed transaction/);
      await rm(path);
    }
    assert.equal(authorizations, 1);
    assert.deepEqual(await readReceiptJson(paths.authorization), original);
    await assert.rejects(signReceiptRedemption(directory, dependencies, renewal), /Transient simulation/);
    const replacement = (await readReceiptJson<ReceiptAuthorization>(paths.authorization))!;
    assert.equal(authorizations, 2); assert.equal(transactions, 0);
    assert.deepEqual(replacement.renewedFrom, { digest: original.digest, deadline: original.quote.deadline });
    assert.equal(replacement.quote.orderId, original.quote.orderId);
    assert.equal(replacement.planSha256, plan.planSha256);
    assert.ok(replacement.quote.deadline > original.quote.deadline);
    failSimulation = false;
    const result = await signReceiptRedemption(directory, dependencies);
    assert.equal(result.status, 'signed'); assert.equal(result.nonce, plan.before.nonce);
    assert.equal(authorizations, 2); assert.equal(transactions, 1);
    assert.equal(await readFile(paths.plan, 'utf8'), planBytes);
    await assert.rejects(signReceiptRedemption(directory, dependencies, renewal), /requires no signed transaction/);
    assert.equal((await signReceiptRedemption(directory, dependencies)).status, 'signed-existing');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
