import type { Ethereum111kConfig } from './config.ts';
import { ethereumItemDisplayIdMaximum, type EthereumItemKind, type EthereumMetadata } from './protocol.ts';

type MetadataScope = Pick<Ethereum111kConfig, 'chainId' | 'contractAddress' | 'metadataBaseUri' | 'deploymentId'>;

const publications = [
  { chainId: 1, deploymentId: 'mainnet-v1', contractAddress: '0x08cded8258730bda384ff198001e47a1b50f7f9d',
    metadataBaseUri: 'https://cdn.mons.shop/111k/' },
  { chainId: 11155111, deploymentId: 'v17', contractAddress: '0xaca342968965ddb20badb1943b99ee6523658619',
    metadataBaseUri: 'https://cdn.mons.shop/111k-sepolia/v17/' },
] as const;

const media = 'https://cdn.lil.org/nft/111k/';
const relicNames = [
  'back_crucifix', 'bloody margiela shoe', 'Card NFT 2 Booster Box', 'clogs_vase', 'cross room', 'drif alien corpse',
  'drifella armature', 'Drifella soft sculpture figure painting', 'Drifella Lower Dimension game case',
  'Drilady crucifix scarecrow soft sculpture', 'family portrait', 'glazed porcelain drifella tile', 'hanged man',
  'opened', 'reflection', 'reflections with crucifix', 'stanczyk hat', 'The Night Parade of 111,111 Demons',
];

export function fixedEthereumMetadata(scope: MetadataScope, kind: EthereumItemKind, displayId: number): EthereumMetadata | undefined {
  if (kind !== 'crate' && kind !== 'warehouse' && kind !== 'relic') return;
  if (!Number.isSafeInteger(displayId) || displayId < 1 || displayId > ethereumItemDisplayIdMaximum(kind)) return;
  if (!publications.some(p => p.deploymentId === scope.deploymentId && p.chainId === scope.chainId &&
    p.contractAddress === scope.contractAddress && p.metadataBaseUri === scope.metadataBaseUri)) return;

  const mainnet = scope.chainId === 1;
  const attributes = [{ trait_type: 'type', value: kind }];
  if (kind === 'relic') return {
    name: relicNames[displayId - 1], description: mainnet ? 'a sealed relic of 111 crates containing 2220 nfts' : '',
    image: `${media}relics/${displayId}.png`, attributes,
  };
  if (kind === 'warehouse') return {
    name: `Warehouse #${displayId}`, description: mainnet ? 'a sealed warehouse of 11 crates containing 220 nfts' : '',
    image: `${media}warehouse.webp`, attributes, aspectRatio: { width: 3, height: 2 },
  };
  const rare = mainnet && displayId === 5555;
  return {
    name: `Crate #${displayId}`, description: mainnet ? `a sealed crate pack of ${rare ? 31 : 20} nfts` : '',
    image: media + (rare ? 'rare_crate.png' : 'crate.webp'), attributes,
    aspectRatio: rare ? { width: 2, height: 3 } : { width: 4, height: 3 },
  };
}
