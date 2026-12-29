import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import type { MixedReleasePredecessor } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import { sameRevealCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { validateRevealCollectionBlocks, type RevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import type { EthereumRevealDeployment } from '../../shared/ethereum/revealDeployment.ts';
import { mixedReleaseBlockHash, type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { withEthereumRevealMaintenance, type EthereumRevealMaintenanceTransport } from '../shared/ethereumRevealMaintenance.ts';

export const mixedPredecessorFile = 'predecessor-support.json';
type Definition = Extract<MixedAllocationDefinition, { version: 2 }>;
type ReadPredecessor = NonNullable<EthereumRevealMaintenanceTransport['mixedReleasePredecessor']>;

function checkedPredecessor(row: MixedReleasePredecessor, definition: MixedAllocationDefinition, blocks: RevealCollectionBlocks) {
  if (definition.version !== 2 || row.deploymentId !== definition.deploymentId || row.chainId !== definition.chainId ||
    row.contractAddress !== definition.contractAddress || !sameRevealCatalog(row, definition.predecessor) ||
    !Number.isSafeInteger(row.expectedRevision) || row.expectedRevision < 1 ||
    !Number.isSafeInteger(row.catalogRevision) || row.catalogRevision < 0 ||
    row.collectionBlocksSha256 !== mixedReleaseBlockHash(blocks, definition.predecessor)) {
    throw new Error('The active deployment, predecessor catalog or collection blocks differ from the prepared release.');
  }
  const artists = createMainnet111kArtists(JSON.parse(row.artistsJson));
  if (row.artistsSha256 !== artists.sha256 || JSON.stringify(artists.mapping) !== row.artistsJson) {
    throw new Error('The predecessor artist mapping differs from its checksum.');
  }
  return { row, artists };
}

export function readMixedPredecessor(directory: string, definition: MixedAllocationDefinition, blocks: RevealCollectionBlocks) {
  const path = join(directory, mixedPredecessorFile);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Expected a private predecessor snapshot.');
  return checkedPredecessor(JSON.parse(readFileSync(path, 'utf8')), definition, blocks);
}

const remotePredecessor: ReadPredecessor = request => withEthereumRevealMaintenance(transport => {
  if (!transport.mixedReleasePredecessor) throw new Error('The Worker cannot read the active catalog predecessor.');
  return transport.mixedReleasePredecessor(request);
});

export async function activeMixedPredecessor(bundle: string, definition: Definition, registry: EthereumRevealDeployment,
  read: ReadPredecessor = remotePredecessor) {
  const { registeredRevealCatalog } = await import('../../shared/ethereum/revealCatalogRegistry.ts');
  if (registry.catalogVersion !== definition.originCatalogVersion || registry.catalogUpdateId != null ||
    registry.catalogUpdateStartedAtMs != null || !sameRevealCatalog(registeredRevealCatalog(registry), definition.predecessor)) {
    throw new Error('Review requires the matching idle predecessor.');
  }
  const blocks: unknown = JSON.parse(readFileSync(join(bundle, 'collection-blocks.json'), 'utf8'));
  validateRevealCollectionBlocks(blocks);
  const row = await read({ deploymentId: definition.deploymentId, expectedRevision: registry.revision });
  if (row.expectedRevision !== registry.revision || row.catalogRevision !== registry.catalogRevision) {
    throw new Error('The predecessor revision changed during review.');
  }
  return { ...checkedPredecessor(row, definition, blocks), blocks };
}
