import { readEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { EthereumApiError } from './ethereumError.js';
import type { EthereumCollectionReadContext } from './ethereumRuntime.js';
import { raceWithSignal } from './boundedRequest.js';

export const INVENTORY_PAGE_SIZE = 30;
export const INVENTORY_CONTINUATION_PAGES = 3;
export const INVENTORY_MERGE_WINDOW_MS = 5_000;
export const ETHEREUM_CATALOG_SNAPSHOT_PAGE_SIZE = INVENTORY_PAGE_SIZE * INVENTORY_CONTINUATION_PAGES;
const LEGACY_SNAPSHOT_PAGE_SIZE = 16;

export type EthereumRevealCatalogSnapshot = {
  deploymentId: string | null;
  catalogRevision: number;
  artworks: Array<{ tokenId: string; metadataJson: string; metadataRevision: number }>;
};

export type EthereumRevealCatalogPage = EthereumRevealCatalogSnapshot & { nextOffset?: number };
type ReadNext = (tokenIds: string[]) => Promise<EthereumRevealCatalogPage>;
export type EthereumCatalogRead = EthereumRevealCatalogPage & { readNext?: ReadNext };

export class InventoryCatalogSession {
  continuation?: { deployment: EthereumRevealDeployment; readNext: ReadNext & Partial<Disposable> };

  [Symbol.dispose]() {
    this.continuation?.readNext[Symbol.dispose]?.();
    this.continuation = undefined;
  }
}

export function hasStablePublicCatalog(deployment: EthereumRevealDeployment): boolean {
  return deployment.state === 'active' && deployment.catalogUpdateId == null;
}

export async function ethereumCatalogSnapshot(context: EthereumCollectionReadContext, tokenIds: string[] = [],
  session?: InventoryCatalogSession): Promise<EthereumRevealCatalogSnapshot> {
  context.signal.throwIfAborted();
  const address = context.config.contractAddress;
  const deployment = session?.continuation?.deployment ?? context.publicDeployment ?? (address ? await raceWithSignal(readEthereumRevealDeployment(context.env.OPS_DB,
    { chainId: context.config.chainId, contractAddress: address }), context.signal) : null);
  if (deployment?.retiredAtMs != null) throw new EthereumApiError('unavailable', 'This artwork collection is retired.');
  if (!deployment) return { deploymentId: null, catalogRevision: 0, artworks: [] };
  if (!context.env.ETHEREUM_REVEAL) {
    if (deployment.catalogRevision || deployment.catalogUpdateId) throw new EthereumApiError('unavailable', 'Artwork metadata is temporarily unavailable.');
    return { deploymentId: deployment.deploymentId, catalogRevision: 0, artworks: [] };
  }
  if (!tokenIds.length && context.publicDeployment && hasStablePublicCatalog(deployment)) {
    return { deploymentId: deployment.deploymentId, catalogRevision: deployment.catalogRevision ?? 0, artworks: [] };
  }
  const name = `${deployment.chainId}:${deployment.contractAddress}`;
  const namespace = context.env.ETHEREUM_REVEAL;
  let object: ReturnType<typeof namespace.getByName> | undefined;
  let resume = session?.continuation?.readNext;
  let pageSize = ETHEREUM_CATALOG_SNAPSHOT_PAGE_SIZE;
  for (;;) {
    let snapshot: EthereumRevealCatalogSnapshot | undefined;
    let offset = 0;
    for (;;) {
      context.signal.throwIfAborted();
      const ids = tokenIds.slice(offset, offset + pageSize);
      let page: EthereumCatalogRead;
      try {
        if (resume) {
          page = await raceWithSignal(resume(ids), context.signal);
          resume = undefined;
        } else {
          object ??= namespace.getByName(name);
          const open = !!session && !session.continuation && !offset && pageSize !== LEGACY_SNAPSHOT_PAGE_SIZE;
          page = await raceWithSignal(object.catalogSnapshot(deployment, ids, open), context.signal);
          if (open && session && page.readNext) {
            session.continuation = { deployment, readNext: page.readNext };
          }
        }
      } catch (error) {
        if (resume || ids.length <= LEGACY_SNAPSHOT_PAGE_SIZE || !(error instanceof Error) ||
          error.message !== 'Invalid catalog snapshot token IDs.') throw error;
        pageSize = LEGACY_SNAPSHOT_PAGE_SIZE;
        object = undefined;
        continue;
      }
      if (page.deploymentId !== deployment.deploymentId) throw new EthereumApiError('unavailable', 'The artwork collection changed.');
      if (snapshot && page.catalogRevision !== snapshot.catalogRevision) break;
      if (page.nextOffset !== undefined &&
        (!Number.isSafeInteger(page.nextOffset) || page.nextOffset < 1 || page.nextOffset >= ids.length)) {
        throw new EthereumApiError('unavailable', 'Invalid artwork catalog pagination.');
      }
      offset += page.nextOffset ?? ids.length;
      if (!snapshot && offset === tokenIds.length && !page.readNext) return page;
      snapshot ??= { deploymentId: page.deploymentId, catalogRevision: page.catalogRevision, artworks: [] };
      snapshot.artworks.push(...page.artworks);
      if (offset >= tokenIds.length) return snapshot;
    }
  }
}

export async function requireEthereumCatalogSnapshot(context: EthereumCollectionReadContext, captured: EthereumRevealCatalogSnapshot): Promise<void> {
  context.signal.throwIfAborted();
  const address = context.config.contractAddress;
  const current = address ? await raceWithSignal(readEthereumRevealDeployment(context.env.OPS_DB,
    { chainId: context.config.chainId, contractAddress: address }), context.signal) : null;
  if ((current?.deploymentId ?? null) !== captured.deploymentId || current?.retiredAtMs != null) {
    throw new EthereumApiError('unavailable', 'The artwork collection changed. Try again shortly.');
  }
}
