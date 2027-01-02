import { PublicKey, type Commitment, type Connection } from '@solana/web3.js';
import type { ReceiptPoolDeployment } from '../../shared/deploymentRegistry.ts';
import type { SolanaCluster } from './newDropConfig.ts';
import type { ReceiptPoolSpec } from './receiptPoolConfig.ts';
import { bubblegumTreeConfigPda, verifyReceiptPoolAccounts } from './receiptTree.ts';
import { readFinalizedAccounts } from './solanaAttempt.ts';
import { retryRpcRead } from './solanaRpcRead.ts';

export function receiptPoolDeploymentFromSpec(args: {
  spec: ReceiptPoolSpec;
  solanaCluster: SolanaCluster;
  collectionMint: PublicKey;
  receiptsMerkleTree: PublicKey;
}): ReceiptPoolDeployment {
  return {
    solanaCluster: args.solanaCluster,
    receiptPoolId: args.spec.receiptPoolId,
    collectionMint: args.collectionMint.toBase58(),
    receiptsMerkleTree: args.receiptsMerkleTree.toBase58(),
    authority: args.spec.authority,
    collectionMetadataUri: args.spec.collectionMetadataUri,
    collectionName: args.spec.collectionName,
    collectionSymbol: args.spec.collectionSymbol,
    royaltiesBasisPoints: args.spec.royaltiesBasisPoints,
    royaltiesRecipient: args.spec.royaltiesRecipient,
    receiptsTreeMaxDepth: args.spec.receiptsTree.maxDepth,
    receiptsTreeMaxBufferSize: args.spec.receiptsTree.maxBufferSize,
    receiptsTreeCanopyDepth: args.spec.receiptsTree.canopyDepth,
  };
}

export function assertReceiptPoolDeploymentMatchesSpec(args: {
  deployment: ReceiptPoolDeployment;
  spec: ReceiptPoolSpec;
  solanaCluster: SolanaCluster;
}): void {
  const expected = receiptPoolDeploymentFromSpec({
    spec: args.spec,
    solanaCluster: args.solanaCluster,
    collectionMint: new PublicKey(args.deployment.collectionMint),
    receiptsMerkleTree: new PublicKey(args.deployment.receiptsMerkleTree),
  });
  for (const key of Object.keys(expected) as Array<keyof ReceiptPoolDeployment>) {
    if (args.deployment[key] !== expected[key]) {
      throw new Error(
        `Receipt pool deployment ${key} mismatch: expected ${String(expected[key])}, got ${String(args.deployment[key])}`,
      );
    }
  }
}

export function receiptPoolAccountKeys(deployment: ReceiptPoolDeployment) {
  const tree = new PublicKey(deployment.receiptsMerkleTree);
  return [new PublicKey(deployment.collectionMint), tree, bubblegumTreeConfigPda(tree)];
}

export async function validateReceiptPoolDeployment(args: {
  connection: Connection;
  deployment: ReceiptPoolDeployment;
  spec: ReceiptPoolSpec;
  solanaCluster: SolanaCluster;
  commitment?: Commitment;
  minContextSlot?: number;
}) {
  assertReceiptPoolDeploymentMatchesSpec(args);
  const { deployment, connection, commitment = 'confirmed' } = args;
  const keys = receiptPoolAccountKeys(deployment);
  const accounts = await retryRpcRead('getMultipleAccountsInfo(receipt pool)', async () =>
    commitment === 'finalized' ? (await readFinalizedAccounts(connection, keys, args.minContextSlot ?? 0)).accounts
      : connection.getMultipleAccountsInfo(keys, { commitment }));
  return verifyReceiptPoolAccounts(deployment, accounts);
}
