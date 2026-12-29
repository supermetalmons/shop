import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { mixedAllocationHash, type MixedAllocationDefinition } from '../../shared/ethereum/revealMixedAllocation.ts';
import { decodeRevealCatalogPackage, revealCatalogPackageHash } from '../../shared/ethereum/revealCatalogPackage.ts';
import type { StageMixedReleaseReceipt, StageMixedReleaseRequest } from '../../shared/ethereum/mixedAllocationMaintenance.ts';
import { withEthereumRevealMaintenance } from '../shared/ethereumRevealMaintenance.ts';
import { readPreparedMixedRelease, type PreparedMixedRelease } from './mixedAllocation.ts';
import { preflightMixedMedia } from './mixedMedia.ts';
import { checkSharedCatalogInput } from './mixedReleaseEvidenceArchive.ts';
import { buildMixedReleasePackage } from './mixedReleasePackage.ts';
import { privateHatchPath } from './privateHatchPath.ts';

type Candidate = { bundle: string; definition: MixedAllocationDefinition; definitionSha256: string };
type Reviewed = Candidate & { packageSha256: string };

const packagePath = (bundle: string) => privateHatchPath(join(bundle, 'catalog-package.json'));

export async function readFrozenMixedPackage(bundle: string, release: PreparedMixedRelease, packageSha256: string) {
  const path = packagePath(bundle);
  const stat = await lstat(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Expected a private catalog package file.');
  const bytes = await readFile(path);
  const value: unknown = JSON.parse(bytes.toString('utf8'));
  const decoded = decodeRevealCatalogPackage(value, packageSha256);
  const { pkg } = decoded;
  if (!bytes.equals(Buffer.from(JSON.stringify(pkg, null, 2) + '\n'))) throw new Error('Frozen catalog package bytes changed.');
  if (mixedAllocationHash(pkg.definition) !== mixedAllocationHash(release.definition) ||
    mixedAllocationHash(release.ownerSupplement) !== pkg.definition.ownerSupplementSha256) {
    throw new Error('Frozen package definition or owner supplement changed.');
  }
  return decoded;
}

async function readRelease(candidate: Candidate, prepared?: PreparedMixedRelease) {
  const release = prepared ?? await readPreparedMixedRelease(privateHatchPath(candidate.bundle));
  if (mixedAllocationHash(candidate.definition) !== candidate.definitionSha256 ||
    mixedAllocationHash(release.definition) !== candidate.definitionSha256) throw new Error('The reviewed release definition changed.');
  return release;
}

export async function prepareMixedPackage(candidate: Candidate & { packageSha256?: string }, releases: string | null = join(import.meta.dirname, '../../releases')) {
  const release = await readRelease(candidate);
  if (releases !== null) await checkSharedCatalogInput(releases, release);
  if (candidate.packageSha256 !== undefined) {
    await readFrozenMixedPackage(candidate.bundle, release, candidate.packageSha256);
    return { packageSha256: candidate.packageSha256 };
  }
  const pkg = buildMixedReleasePackage(release);
  writeJsonOnce(packagePath(candidate.bundle), pkg);
  return { packageSha256: revealCatalogPackageHash(pkg) };
}

export async function preflightFrozenMixedMedia(candidate: Reviewed, request: typeof fetch = fetch, templateJson?: string,
  prepared?: PreparedMixedRelease) {
  const release = await readRelease(candidate, prepared);
  const { pkg, artists, ownerBlocks } = await readFrozenMixedPackage(candidate.bundle, release, candidate.packageSha256);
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
