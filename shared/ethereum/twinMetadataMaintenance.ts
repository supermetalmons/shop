import { mixedAllocationHash } from './revealMixedAllocation.ts';
import type { TwinRole } from './twinMetadataTrait.ts';

export type TwinMetadataCohortRow = { tokenId: string; paintingId: number; role: TwinRole; beforeSha256: string; etag: string };
export type TwinMetadataMaintenanceRequest = {
  action: 'inspect' | 'verify';
  deploymentId: string;
  operationId: string;
  expectedRevision: number;
  cohortSha256: string;
  after?: number;
};
export type TwinMetadataMaintenanceResult = {
  operationId: string; cohortSha256: string; phase: 'complete';
  total: number; good: number; evil: number; groups: number; published: number;
  registryRevision: number; catalogRevision: number; checked: number; next: number | null;
};

const TWIN_METADATA_OPERATION = 'mainnet-revealed-twins-20261119';
export function twinMetadataCohortHash(rows: readonly TwinMetadataCohortRow[]): string {
  return mixedAllocationHash(rows.map(row => [row.tokenId, row.paintingId, row.role, row.beforeSha256, row.etag]));
}

export function parseTwinMetadataRequest(value: unknown): TwinMetadataMaintenanceRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid twin metadata request.');
  const r = value as Record<string, unknown>;
  if (Object.keys(r).some(key => !['action','deploymentId','operationId','expectedRevision','cohortSha256','after'].includes(key)) ||
    (r.action !== 'inspect' && r.action !== 'verify') || r.deploymentId !== 'mainnet-v1' || r.operationId !== TWIN_METADATA_OPERATION ||
    !Number.isSafeInteger(r.expectedRevision) || Number(r.expectedRevision) < 1 || typeof r.cohortSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(r.cohortSha256) ||
    ('after' in r && (r.action !== 'verify' || !Number.isSafeInteger(r.after) || Number(r.after) < 0))) throw new Error('Invalid twin metadata scope or arguments.');
  return r as TwinMetadataMaintenanceRequest;
}
