import { validateStagedRevealMetadata, fetchRevealAttributePayload } from '../../cloud/workers/api/src/ethereumRevealAttributes.ts';
import { buildNewRevealedArtwork, REVEAL_ARTWORK_COUNT } from '../../cloud/workers/api/src/ethereumRevealCatalog.ts';
import { bundledCollectionBlocks, revealCollectionBlocks } from '../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import { selectRevealCollectionBlocks, type RevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import { checkRevealMedia } from '../../shared/ethereum/revealMediaPreflight.ts';
import artworkTemplate from './templates/artwork.json';
import ownerSupplement from '../../shared/ethereum/ownerHatchingCatalog.json';
import { getOwnerHatchingGrail, validateOwnerHatchingCatalog } from '../../shared/ethereum/ownerHatchingCatalog.ts';
import { isMainnet111kArtistDeployment, mainnet111kArtists } from '../../shared/ethereum/mainnet111kArtists.ts';
import { revealCatalogMedia, type RevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { getRevealCatalog } from '../../shared/ethereum/revealCatalogRegistry.ts';
import { revealCatalogPackageHash } from '../../shared/ethereum/revealCatalogPackage.ts';
import { mixedAllocationHash, type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { buildMixedReleasePackage } from './mixedReleasePackage.ts';
import { mixedMediaFormat } from './mixedCatalogChanges.ts';

const CONTENT_TYPES: Record<string, readonly string[]> = {
  html: ['text/html'], jpeg: ['image/jpeg'],
  png: ['image/png'], webp: ['image/webp'], gif: ['image/gif'], mp4: ['video/mp4'], glb: ['model/gltf-binary', 'application/octet-stream'],
};

function paintingAlternateIds(catalog: RevealAssetCatalog): readonly number[] {
  const paintings = catalog.categories.paintings;
  if (!paintings.variants?.alt) return [];
  return paintings.variants.alt.assetIds ?? Array.from({ length: paintings.count }, (_, index) => index + 1);
}

export function requireInstalledMixedPackage(definition: MixedAllocationDefinition, targetCatalog: RevealAssetCatalog, packageSha256: string) {
  const predecessor = getRevealCatalog(definition.predecessor.catalogVersion, definition.predecessor.manifestSha256);
  validateOwnerHatchingCatalog(ownerSupplement);
  if (!predecessor || revealCatalogPackageHash(buildMixedReleasePackage({
    definition, targetCatalog, predecessor, ownerSupplement, collectionBlocks: bundledCollectionBlocks,
  })) !== packageSha256) throw new Error('Installed catalog package differs from approval. Resume with run --bundle and the frozen package.');
}

export async function preflightMixedMedia(definition: MixedAllocationDefinition, catalog: RevealAssetCatalog,
  fetchSource: typeof fetch = fetch, templateJson = JSON.stringify(artworkTemplate), preparedBlocks?: RevealCollectionBlocks,
  predecessor = getRevealCatalog(definition.predecessor.catalogVersion, definition.predecessor.manifestSha256),
  artists = mainnet111kArtists, ownerBlocks?: readonly { collectionBlock: string }[]) {
  if (!predecessor) throw new Error('Mixed release predecessor catalog is unavailable.');
  const previousAlternates = new Set(paintingAlternateIds(predecessor));
  const blocks = preparedBlocks ? selectRevealCollectionBlocks(preparedBlocks, definition.target) : revealCollectionBlocks(definition.target);
  if (definition.groups.length && !blocks) throw new Error('Mixed release collection blocks are unavailable.');
  const deployment = { chainId: definition.version === 1 ? 1 : definition.chainId, dropId: '111k' };
  const includeArtists = isMainnet111kArtistDeployment(deployment);
  if (includeArtists) artists.requireCoverage(blocks, ownerBlocks);
  let mediaObjects = 0;
  let traitSources = 0;
  async function checkMedia(url: string, format = mixedMediaFormat(url)) {
    try {
      await checkRevealMedia(url, CONTENT_TYPES[format] ?? [], fetchSource);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : 'Media check failed.'} ${url}`, { cause: error });
    }
    mediaObjects++;
  }
  function* checks() {
    for (const group of definition.groups) {
      for (let id = group.firstId; id <= group.lastId; id++) {
        const supplemental = definition.version === 1 && group.category === 'animated';
        const media = supplemental ? getOwnerHatchingGrail(group.category, id) : revealCatalogMedia(catalog, group.category, id, group.collectionBlock);
        if (!media) throw new Error('Missing mixed release media.');
        yield () => checkMedia(media.image, mixedMediaFormat(media.image, group.category, group.collectionBlock));
        if (media.animation_url) yield () => checkMedia(media.animation_url!);
        yield async () => {
          const traits = await fetchRevealAttributePayload(group.category, id, AbortSignal.timeout(15_000), fetchSource, catalog, supplemental);
          const base = buildNewRevealedArtwork({
            templateJson, tokenId: String(REVEAL_ARTWORK_COUNT), crateTokenId: '116666', category: group.category, assetId: id,
            catalog, deployment, artists, ownerHatching: supplemental,
            observation: { transactionHash: '0x' + '0'.repeat(64), blockHash: '0x' + '0'.repeat(64), blockNumber: 0 },
          }, blocks ?? undefined);
          if (base.collectionBlock !== group.collectionBlock) throw new Error('Mixed release collection-block-mismatch.');
          validateStagedRevealMetadata(base, traits, includeArtists);
          traitSources++;
        };
      }
    }
    const alternate = catalog.categories.paintings.variants?.alt;
    if (!alternate) return;
    for (const id of paintingAlternateIds(catalog)) {
      if (previousAlternates.has(id)) continue;
      const url = (catalog.categories.paintings.baseUrl ?? catalog.baseUrl) + alternate.pathTemplate.replace('{id}', String(id));
      yield () => checkMedia(url);
    }
  }
  const iterator = checks();
  for (;;) {
    const page = [];
    while (page.length < 8) {
      const next = iterator.next();
      if (next.done) break;
      page.push(next.value);
    }
    if (!page.length) return { mediaObjects, traitSources, checkedAt: new Date().toISOString(), definitionSha256: mixedAllocationHash(definition) };
    await Promise.all(page.map(check => check()));
  }
}
