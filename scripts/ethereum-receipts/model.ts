import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ethereumReceiptTokenId } from '../../shared/ethereum/protocol.ts';

export const RECEIPT_COLLECTION = Object.freeze({
  chainId: 1 as const, deploymentId: 'mainnet-v1' as const,
  contractAddress: '0x08cded8258730bda384ff198001e47a1b50f7f9d',
  metadataBaseUri: 'https://cdn.mons.shop/111k/',
  runtimeHash: '0xb41332e14958d030ba932e7cff8704e89f0027dc83407129a697131f1c88fc5e',
});
export const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
export const RECEIPT_CONFIRMATIONS = 3;
export const RECEIPT_OBSERVATION_MS = 305_000;

export type ReceiptCollectionScope = {
  chainId: 1; deploymentId: 'mainnet-v1'; contractAddress: string; metadataBaseUri: string;
  registryRevision: number; catalogRevision: number;
};
export type ReceiptImage = {
  tokenId: string; receiptTokenId: string; assetId: number; metadataUrl: string; metadataSha256: string;
  sourceUrl: string; sourceSha256: string; sourcePath?: string; imageUrl: string; outputPath: string;
  outputSha256: string; width: 2000; height: 2000;
  placement: { left: number; top: number; width: number; height: number };
};
export type ReceiptChainSnapshot = {
  blockNumber: number; blockHash: string; timestamp: number; baseFeeWei: string; quoteSigner: string;
  redemptionsPaused: boolean; deliveryConfig: string[]; orderUsed: boolean; holderCode: string;
  nonce: number; pendingNonce: number; etherBalanceWei: string;
  tokens: { tokenId: string; kind: number; displayId: string; owner: string }[];
};
export type ReceiptPlan = {
  version: 1; preparedAt: string; scope: ReceiptCollectionScope; holder: string;
  tokenIds: string[]; receiptIds: string[]; orderId: number; configId: 1; feeWei: '0';
  maximumFeeWei: string; imageManifestSha256: string; images: ReceiptImage[];
  metadataJournalSha256: string; before: ReceiptChainSnapshot; planSha256: string;
};
export type ReceiptChainProof = {
  version: 1; status: 'confirmed'; planSha256: string; chainId: 1; contractAddress: string; holder: string;
  tokenIds: string[]; receiptIds: string[]; transactionHash: string; orderId: number; feeWei: '0'; configId: 1;
  receiptBlockNumber: number; receiptBlockHash: string; tokenURIs: string[]; gasCostWei: string;
};
export type ReceiptChainObservation = {
  checkedAt: string; blockNumber: number; blockHash: string; confirmations: number;
  currentOwners: { tokenId: string; owner: string }[]; finalized: boolean;
  finalizedBlockNumber?: number; finalizedBlockHash?: string;
};
export type ReceiptChainVerification = { proof: ReceiptChainProof; observation: ReceiptChainObservation };
export type ReceiptPrepareInput = {
  directory: string; network: 'mainnet'; deploymentId: 'mainnet-v1'; holder: string;
  tokenIds: string[]; renderManifestPath: string; maximumFeeWei: string;
};
export type ReceiptQuote = { orderId: number; wallet: string; fee: '0'; deadline: number; receiptIdsHash: string; configId: 1 };
export type ReceiptAuthorization = {
  version: 1; planSha256: string; quote: ReceiptQuote; digest: string; signature: string; data: string; signedAt: string;
  renewedFrom?: { digest: string; deadline: number };
};
export type ReceiptSignedTransaction = ReceiptAuthorization & {
  nonce: number; gasEstimate: string; gasLimit: string; maxFeePerGas: string; maxPriorityFeePerGas: string;
  maximumFeeWei: string; raw: string; hash: string;
};

export function receiptSha256(value: string | Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }
export function requireReceiptAddress(value: unknown): string {
  assert.ok(typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && value.toLowerCase() !== ZERO_ADDRESS, 'Invalid Ethereum address');
  return value.toLowerCase();
}
export function parseReceiptTokenIds(value: string | readonly string[]): string[] {
  const values = typeof value === 'string' ? value.split(',') : [...value];
  assert.ok(values.length >= 1 && values.length <= 50, 'Select between 1 and 50 artworks');
  assert.ok(values.every(id => /^[1-9]\d{0,5}$/.test(id) && Number(id) <= 111111), 'Only original 111K artwork IDs are supported');
  assert.equal(new Set(values).size, values.length, 'Choose distinct artwork IDs');
  return values.sort((a, b) => Number(a) - Number(b));
}
export function receiptTokenIds(tokenIds: readonly string[]): string[] {
  return tokenIds.map(id => ethereumReceiptTokenId('artwork', Number(id)));
}
export function requireReceiptScope(scope: ReceiptCollectionScope): void {
  for (const key of ['chainId', 'deploymentId', 'contractAddress', 'metadataBaseUri'] as const) {
    assert.equal(scope[key], RECEIPT_COLLECTION[key], 'Unsupported 111K mainnet collection');
  }
  assert.ok(Number.isSafeInteger(scope.registryRevision) && scope.registryRevision >= 1, 'Invalid registry revision');
  assert.ok(Number.isSafeInteger(scope.catalogRevision) && scope.catalogRevision >= 0, 'Invalid catalog revision');
}
export function validateReceiptPlan(plan: ReceiptPlan): ReceiptPlan {
  assert.equal(plan.version, 1);
  requireReceiptScope(plan.scope);
  assert.equal(requireReceiptAddress(plan.holder), plan.holder);
  assert.deepEqual(parseReceiptTokenIds(plan.tokenIds), plan.tokenIds);
  assert.deepEqual(receiptTokenIds(plan.tokenIds), plan.receiptIds);
  assert.ok(Number.isSafeInteger(plan.orderId) && plan.orderId >= 2 ** 32 && plan.orderId < 2 ** 33, 'Invalid operator order ID');
  assert.equal(plan.configId, 1);
  assert.equal(plan.feeWei, '0');
  assert.ok(/^[1-9]\d{0,17}$/.test(plan.maximumFeeWei), 'Invalid maximum gas fee');
  assert.ok(Number.isFinite(Date.parse(plan.preparedAt)));
  assert.match(plan.imageManifestSha256, /^[a-f0-9]{64}$/);
  assert.match(plan.metadataJournalSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan.images.map(image => image.tokenId), plan.tokenIds);
  assert.deepEqual(plan.images.map(image => image.receiptTokenId), plan.receiptIds);
  const { planSha256, ...body } = plan;
  assert.equal(receiptSha256(JSON.stringify(body)), planSha256, 'Receipt operation plan changed');
  return plan;
}
export function validateReceiptProof(proof: ReceiptChainProof, plan: ReceiptPlan): ReceiptChainProof {
  assert.equal(proof.version, 1);
  assert.equal(proof.status, 'confirmed');
  assert.equal(proof.planSha256, plan.planSha256);
  assert.equal(proof.chainId, plan.scope.chainId);
  assert.equal(proof.contractAddress, plan.scope.contractAddress);
  assert.equal(proof.holder, plan.holder);
  assert.deepEqual(proof.tokenIds, plan.tokenIds);
  assert.deepEqual(proof.receiptIds, plan.receiptIds);
  assert.equal(proof.orderId, plan.orderId);
  assert.equal(proof.feeWei, '0');
  assert.equal(proof.configId, plan.configId);
  assert.match(proof.transactionHash, /^0x[a-f0-9]{64}$/);
  assert.match(proof.receiptBlockHash, /^0x[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(proof.receiptBlockNumber) && proof.receiptBlockNumber > 0);
  assert.deepEqual(proof.tokenURIs, plan.receiptIds.map(id => `${plan.scope.metadataBaseUri}${id}.json`));
  assert.ok(/^\d+$/.test(proof.gasCostWei));
  return proof;
}
