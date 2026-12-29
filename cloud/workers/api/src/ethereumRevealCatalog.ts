import { ethereumCrateFromTokenId, ethereumItemDisplayIdMaximum } from '../../../../shared/ethereum/protocol.js';
import { computeRevealCatalogDescriptor, revealCatalogMedia, type RevealAssetCatalog } from '../../../../shared/ethereum/revealAssetCatalog.js';
import type { EthereumArtworkAttribute, EthereumArtworkCategory, EthereumRevealedArtwork, EthereumRevealObservation } from '../../../../shared/ethereum/reveal.js';
import { getCurrentRevealCatalog, getRevealCatalog, getRevealCatalogDescriptor } from '../../../../shared/ethereum/revealCatalogRegistry.js';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { getOwnerHatchingGrail } from '../../../../shared/ethereum/ownerHatchingCatalog.js';
import { getMainnet111kArtists, type Mainnet111kArtistLookup, isMainnet111kArtistDeployment, withMainnet111kArtistTraits } from '../../../../shared/ethereum/mainnet111kArtists.js';
import { lookupRevealCollectionBlock, type RevealCollectionBlockLookup } from '../../../../shared/ethereum/revealCollectionBlocks.js';
import { bundledRevealOrigin, revealCollectionBlocks } from './ethereumRevealCollectionBlocks.js';

export function revealCategoryCounts(catalog: { categories: Record<'eggs' | 'paintings' | 'videos' | '3d' | 'animated', { count: number }> }) { return {
  egg: catalog.categories.eggs.count,
  painting: catalog.categories.paintings.count,
  video: catalog.categories.videos.count,
  '3d': catalog.categories['3d'].count,
  animated: catalog.categories.animated.count,
} as const; }

export function revealDeploymentCatalog(deployment: Pick<EthereumRevealDeployment, 'catalogVersion' | 'effectiveCatalogVersion' | 'effectiveCatalogSha256'>): RevealAssetCatalog {
  const catalog = getRevealCatalog(deployment.effectiveCatalogVersion ?? deployment.catalogVersion, deployment.effectiveCatalogSha256 ?? undefined);
  if (!catalog) throw new Error('Reveal catalog is not supported.');
  return catalog;
}

export function isSupportedRevealDeployment(deployment: EthereumRevealDeployment): boolean {
  if (deployment.originManifestSha256 || deployment.originCollectionBlocksSha256) {
    const origin = bundledRevealOrigin(deployment.catalogVersion);
    if (!origin || origin.manifestSha256 !== deployment.originManifestSha256 ||
      origin.collectionBlocksSha256 !== deployment.originCollectionBlocksSha256) return false;
  }
  if (deployment.effectivePackageSha256) {
    return Boolean(deployment.effectiveCatalogVersion && deployment.effectiveCatalogSha256 && deployment.catalogRevision &&
      getRevealCatalogDescriptor(deployment.catalogVersion));
  }
  return Boolean(getRevealCatalog(deployment.effectiveCatalogVersion ?? deployment.catalogVersion, deployment.effectiveCatalogSha256 ?? undefined));
}
export const REVEAL_ARTWORK_COUNT = ethereumItemDisplayIdMaximum('artwork');
export const REVEAL_CATEGORIES = ['egg', 'painting', 'video', '3d', 'animated'] as const;
const collectionBlockLookups = new WeakMap<RevealAssetCatalog, RevealCollectionBlockLookup | null>();

export function revealCrateSize(crateTokenId: string): number {
  const crate = ethereumCrateFromTokenId(crateTokenId);
  if (!crate) throw new Error('Invalid reveal crate token.');
  return crate.artworkCount;
}

function revealAssetMedia(category: EthereumArtworkCategory, assetId: number, selected: RevealAssetCatalog, ownerHatching = false, allocatedEgg = false) {
  const grail = ownerHatching ? getOwnerHatchingGrail(category, assetId) : undefined;
  if (grail) return { image: grail.image, animation_url: grail.animation_url, aspectRatio: grail.aspectRatio };
  if ((ownerHatching || allocatedEgg) && category === 'egg' && Number.isSafeInteger(assetId) && assetId > selected.categories.eggs.count &&
    assetId <= selected.importSettings.availableEggs) {
    return { image: `${selected.categories.eggs.baseUrl ?? selected.baseUrl}eggs/${assetId}.png`,
      aspectRatio: { width: selected.importSettings.eggAspectRatio[0], height: selected.importSettings.eggAspectRatio[1] } };
  }
  return revealCatalogMedia(selected, category, assetId);
}

type RevealArtworkInput = {
  templateJson: string; tokenId: string; crateTokenId: string; category: EthereumArtworkCategory;
  assetId: number; observation: EthereumRevealObservation;
  catalog?: RevealAssetCatalog;
  deployment?: Pick<EthereumRevealDeployment, 'chainId' | 'dropId'>;
  ownerHatching?: boolean;
  allocatedEgg?: boolean;
  artists?: Mainnet111kArtistLookup;
};

function buildArtwork(input: RevealArtworkInput, includeCollectionBlock: boolean, preparedBlocks?: RevealCollectionBlockLookup): {
  artwork: EthereumRevealedArtwork; metadataJson: string; placeholderJson: string; collectionBlock: string | null;
} {
  const template = JSON.parse(input.templateJson.replaceAll('{{tokenId}}', input.tokenId).replaceAll('{{displayId}}', input.tokenId)) as {
    name: string; description?: string; image: string; attributes?: EthereumArtworkAttribute[];
  };
  const selected = input.catalog ?? getCurrentRevealCatalog();
  const media = revealAssetMedia(input.category, input.assetId, selected, input.ownerHatching, input.allocatedEgg);
  const name = input.category === 'egg' ? `Egg #${input.assetId}` : template.name;
  const description = input.category === 'egg' ? 'a unrevealed gan egg. what will hatch from it?' : template.description;
  let attributes = [...(template.attributes || []).filter(attribute => attribute.trait_type !== 'type'),
    { trait_type: 'type', value: input.category }];
  let collectionBlock = null;
  if (includeCollectionBlock && input.category !== 'egg') {
    const grail = input.ownerHatching ? getOwnerHatchingGrail(input.category, input.assetId) : undefined;
    let blocks = preparedBlocks ?? collectionBlockLookups.get(selected);
    if (blocks === undefined) {
      blocks = revealCollectionBlocks(computeRevealCatalogDescriptor(selected));
      collectionBlockLookups.set(selected, blocks);
    }
    collectionBlock = grail?.collectionBlock ?? lookupRevealCollectionBlock(blocks, input.category, input.assetId);
    if (!collectionBlock) throw new Error('Reveal collection block is unavailable.');
    const lookup = input.artists?.get ?? getMainnet111kArtists;
    attributes = input.deployment && isMainnet111kArtistDeployment(input.deployment)
      ? withMainnet111kArtistTraits(attributes, collectionBlock, lookup(collectionBlock, input.category, input.assetId))
      : [{ trait_type: 'collection block', value: collectionBlock }, ...attributes.filter(attribute => attribute.trait_type !== 'collection block')];
  }
  const metadata = { ...template, name, description, ...media, attributes, category: input.category, revealStatus: 'revealed' as const };
  return {
    collectionBlock,
    artwork: { tokenId: input.tokenId, crateTokenId: input.crateTokenId, category: input.category,
      name, ...(description !== undefined ? { description } : {}),
      ...media, attributes, observation: input.observation },
    metadataJson: `${JSON.stringify(metadata, null, 2)}\n`,
    placeholderJson: `${JSON.stringify(template, null, 2)}\n`,
  };
}

export function buildRevealedArtwork(input: RevealArtworkInput) {
  return buildArtwork(input, false);
}

export function buildNewRevealedArtwork(input: RevealArtworkInput, preparedBlocks?: RevealCollectionBlockLookup) {
  return buildArtwork(input, true, preparedBlocks);
}

export function revealRandomInteger(maximum: number): number {
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 0x1_0000_0000) throw new Error('Invalid random range.');
  const ceiling = Math.floor(0x1_0000_0000 / maximum) * maximum;
  const bytes = new Uint32Array(1);
  do { crypto.getRandomValues(bytes); } while (bytes[0] >= ceiling);
  return bytes[0] % maximum;
}
