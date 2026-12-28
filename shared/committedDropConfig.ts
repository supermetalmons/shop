import bs58 from 'bs58';
import type { DecodedBoxMinterConfigData } from './boxMinterConfigCodec.ts';
import { boxMinterMetadataBaseMatchesDrop } from './deploymentCore.ts';
import type { DeploymentDropProjectionCore } from './deploymentProjection.ts';
import type { DropConfigRole } from './dropConfigRoles.ts';

export type CommittedDropConfig = Pick<DeploymentDropProjectionCore,
  'collectionMint' | 'itemsPerBox' | 'maxSupply' | 'discountMintsPerWallet' |
  'metadataBase' | 'metadataBaseAliases' | 'treasury' | 'paymentRouting' | 'operationsConfig'>;

type ConfigMismatch = {
  field: keyof CommittedDropConfig;
  message: string;
  details?: { recipientIndex: number } | { configured: string; onchain: string };
};

function paymentRoutingMismatch(
  routing: DecodedBoxMinterConfigData['paymentRouting'],
  expected: CommittedDropConfig['paymentRouting'],
): ConfigMismatch | null {
  const mismatch: ConfigMismatch = { field: 'paymentRouting', message: 'On-chain payment routing does not match deployment config' };
  if (!expected) return routing?.schema === 'legacy' ? null : mismatch;
  if (
    routing?.schema !== 'split-payments-v1' ||
    bs58.encode(routing.deliveryPaymentReceiver) !== expected.deliveryPaymentReceiver ||
    routing.mintProceeds.length !== expected.mintProceeds.length
  ) return mismatch;
  for (const [recipientIndex, recipient] of expected.mintProceeds.entries()) {
    const actual = routing.mintProceeds[recipientIndex];
    if (!actual || bs58.encode(actual.address) !== recipient.address || actual.percentage !== recipient.percentage) {
      return { ...mismatch, details: { recipientIndex } };
    }
  }
  return null;
}

export function committedDropConfigMismatch(
  decoded: DecodedBoxMinterConfigData,
  expected: CommittedDropConfig,
  role: DropConfigRole = 'mint',
): ConfigMismatch | null {
  const operations = expected.operationsConfig;
  const itemsPerBox = operations && role === 'mint' ? 0 : expected.itemsPerBox;
  const maxSupply = operations && role === 'operations' ? operations.maxSupply : expected.maxSupply;
  if (decoded.itemsPerBox !== itemsPerBox) {
    return { field: 'itemsPerBox', message: 'On-chain itemsPerBox does not match deployment config' };
  }
  if (decoded.maxSupply !== maxSupply) {
    return { field: 'maxSupply', message: 'On-chain maxSupply does not match deployment config' };
  }
  if (operations && role === 'operations' && (decoded.started || decoded.minted !== 0)) {
    return { field: 'operationsConfig', message: 'On-chain operations config must have minting disabled and no mints' };
  }
  if (decoded.discountMintsPerWallet !== expected.discountMintsPerWallet) {
    return { field: 'discountMintsPerWallet', message: 'On-chain discount limit does not match deployment config' };
  }
  if (!boxMinterMetadataBaseMatchesDrop(decoded.uriBase, expected.metadataBase, expected.metadataBaseAliases)) {
    return { field: 'metadataBase', message: 'On-chain metadata base does not match deployment config' };
  }
  if (bs58.encode(decoded.treasury) !== expected.treasury) {
    return { field: 'treasury', message: 'On-chain treasury does not match deployment config' };
  }
  const routingMismatch = paymentRoutingMismatch(decoded.paymentRouting, expected.paymentRouting);
  if (routingMismatch) return routingMismatch;
  const onchain = bs58.encode(decoded.coreCollection);
  if (onchain !== expected.collectionMint) {
    return {
      field: 'collectionMint',
      message: 'COLLECTION_MINT does not match on-chain config',
      details: { configured: expected.collectionMint, onchain },
    };
  }
  return null;
}

export function matchesCommittedDropConfig(
  decoded: DecodedBoxMinterConfigData,
  expected: CommittedDropConfig,
  role: DropConfigRole = 'mint',
): boolean {
  return committedDropConfigMismatch(decoded, expected, role) === null;
}
