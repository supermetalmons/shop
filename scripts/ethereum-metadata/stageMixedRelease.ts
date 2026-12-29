import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { mixedAllocationHash, type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { validateRevealAssetCatalog } from '../../shared/ethereum/revealAssetCatalog.ts';
import { decodeRevealCatalogPackage, requireRevealCatalogHistory, revealCatalogPackageHash } from '../../shared/ethereum/revealCatalogPackage.ts';
import { selectRevealCollectionBlocks } from '../../shared/ethereum/revealCollectionBlocks.ts';
import type { StageMixedReleaseReceipt, StageMixedReleaseRequest } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import { withEthereumRevealMaintenance } from '../shared/ethereumRevealMaintenance.ts';
import type { PreparedMixedRelease } from './mixedAllocation.ts';
import { buildMixedReleasePackage } from './mixedReleasePackage.ts';
import { mixedCatalogChanges } from './mixedCatalogChanges.ts';
import { readMixedPredecessor, type activeMixedPredecessor } from './mixedReleasePredecessor.ts';
import { privateHatchPath } from './privateHatchPath.ts';

type Candidate = { bundle: string; definition: MixedAllocationDefinition; definitionSha256: string };
type Reviewed = Candidate & { packageSha256: string };

const packagePath = (bundle: string) => privateHatchPath(join(bundle, 'catalog-package.json'));

async function readPackageFile(bundle: string, packageSha256: string) {
  const path = packagePath(bundle);
  const stat = await lstat(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Expected a private catalog package file.');
  const bytes = await readFile(path);
  const value: unknown = JSON.parse(bytes.toString('utf8'));
  const decoded = decodeRevealCatalogPackage(value, packageSha256);
  const { pkg } = decoded;
  if (!bytes.equals(Buffer.from(JSON.stringify(pkg, null, 2) + '\n'))) throw new Error('Frozen catalog package bytes changed.');
  return decoded;
}

export async function previewMixedPackage(candidate: Reviewed) {
  const { definition, bundle, packageSha256 } = candidate;
  const { pkg, targetCatalog, blocks, artists } = await readPackageFile(bundle, packageSha256);
  if (mixedAllocationHash(pkg.definition) !== candidate.definitionSha256) throw new Error('Frozen package definition changed.');
  const predecessor: unknown = JSON.parse(await readFile(join(bundle, 'predecessor.json'), 'utf8'));
  validateRevealAssetCatalog(predecessor, definition.predecessor);
  return mixedCatalogChanges(predecessor, targetCatalog, blocks, pkg.definition.chainId === 1 ? artists : undefined);
}

export async function checkPromotionPredecessor(candidate: Reviewed, active: Awaited<ReturnType<typeof activeMixedPredecessor>>) {
  const { bundle, definition, packageSha256 } = candidate;
  const previous = readMixedPredecessor(bundle, definition, active.blocks);
  const blocks = selectRevealCollectionBlocks(active.blocks, definition.predecessor);
  if (!blocks || previous && previous.row.catalogRevision !== active.row.catalogRevision) {
    throw new Error('The active catalog revision changed after review.');
  }
  const decoded = await readPackageFile(bundle, packageSha256);
  requireRevealCatalogHistory({ blocks, artists: active.artists }, decoded);
}

export async function readFrozenMixedPackage(bundle: string, release: PreparedMixedRelease, packageSha256: string) {
  const decoded = await readPackageFile(bundle, packageSha256);
  const { pkg } = decoded;
  if (mixedAllocationHash(pkg.definition) !== mixedAllocationHash(release.definition) ||
    mixedAllocationHash(release.ownerSupplement) !== pkg.definition.ownerSupplementSha256) {
    throw new Error('Frozen package definition or owner supplement changed.');
  }
  return decoded;
}

async function readRelease(candidate: Candidate, prepared?: PreparedMixedRelease) {
  const { readPreparedMixedRelease } = await import('./mixedAllocation.ts');
  const release = prepared ?? await readPreparedMixedRelease(privateHatchPath(candidate.bundle));
  if (mixedAllocationHash(candidate.definition) !== candidate.definitionSha256 ||
    mixedAllocationHash(release.definition) !== candidate.definitionSha256) throw new Error('The reviewed release definition changed.');
  return release;
}

export async function prepareMixedPackage(candidate: Candidate & { packageSha256?: string }, releases: string | null = join(import.meta.dirname, '../../releases')) {
  const release = await readRelease(candidate);
  const pkg = candidate.packageSha256 === undefined ? buildMixedReleasePackage(release)
    : (await readFrozenMixedPackage(candidate.bundle, release, candidate.packageSha256)).pkg;
  if (releases !== null) {
    const { checkSharedCatalogInput } = await import('./mixedReleaseEvidenceArchive.ts');
    await checkSharedCatalogInput(releases, release, () => JSON.stringify(pkg.collectionBlocks, null, 2) + '\n');
  }
  if (candidate.packageSha256 === undefined) writeJsonOnce(packagePath(candidate.bundle), pkg);
  return { packageSha256: candidate.packageSha256 ?? revealCatalogPackageHash(pkg) };
}

export async function checkPendingMixedInput(candidate: Reviewed, releases: string) {
  const { checkSharedCatalogInput } = await import('./mixedReleaseEvidenceArchive.ts');
  const { bundle, definition, packageSha256 } = candidate;
  const originalSource = await readFile(join(bundle, 'original-input.json'), 'utf8');
  await checkSharedCatalogInput(releases, { definition, originalSource }, async () => {
    const { pkg } = await readPackageFile(bundle, packageSha256);
    return JSON.stringify(pkg.collectionBlocks, null, 2) + '\n';
  });
}

export async function preflightFrozenMixedMedia(candidate: Reviewed, request: typeof fetch = fetch, templateJson?: string,
  prepared?: PreparedMixedRelease) {
  const release = await readRelease(candidate, prepared);
  const { pkg, artists, ownerBlocks } = await readFrozenMixedPackage(candidate.bundle, release, candidate.packageSha256);
  const { preflightMixedMedia } = await import('./mixedMedia.ts');
  return preflightMixedMedia(pkg.definition, release.targetCatalog, request, templateJson, pkg.collectionBlocks, release.predecessor, artists, ownerBlocks);
}

async function upload(request: StageMixedReleaseRequest) {
  return withEthereumRevealMaintenance(async transport => {
    if (!transport.stageMixedRelease) throw new Error('Catalog package support is unavailable.');
    return transport.stageMixedRelease(request);
  });
}

export async function stageMixedRelease(candidate: Reviewed & { expectedRevision: number },
  send: (request: StageMixedReleaseRequest) => Promise<StageMixedReleaseReceipt> = upload) {
  const release = await readRelease(candidate);
  const { packageSha256 } = candidate;
  const { pkg } = await readFrozenMixedPackage(candidate.bundle, release, packageSha256);
  const { deploymentId, batchId } = pkg.definition;
  const identity = { deploymentId, batchId, expectedRevision: candidate.expectedRevision,
    definitionSha256: candidate.definitionSha256, packageSha256 };
  const result = await send({ ...identity, pkg });
  if (!result || Object.entries(identity).some(([key, value]) => result[key as keyof StageMixedReleaseReceipt] !== value)) {
    throw new Error('Unexpected catalog package receipt.');
  }
  return { packageSha256 };
}
