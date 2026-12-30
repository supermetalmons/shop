import type { EthereumRevealDeployment } from './revealDeployment.ts';
import type { DuplicateCorrectionLedgerResult } from './duplicateCorrectionLedger.ts';

export type DuplicateCorrectionDefinition = {
  version: 1;
  operationId: string;
  deploymentId: string;
  chainId: number;
  contractAddress: string;
  metadataBaseUri: string;
  deploymentBlock: number;
  originCatalogVersion: string;
  catalogVersion: string;
  manifestSha256: string;
  groups: readonly (readonly number[])[];
  eggCandidates: readonly number[];
};

export type DuplicateCorrectionRequest = {
  action: 'inspect' | 'verify';
  deploymentId: string;
  operationId: string;
  definitionSha256: string;
  expectedRevision: number;
  sourceCatalogRevision: number;
};

export type DuplicateCorrectionResult = Omit<DuplicateCorrectionRequest, 'action'> & {
  registryRevision: number;
  catalogRevision: number;
  phase: 'complete';
  ledger: DuplicateCorrectionLedgerResult;
};

export function parseDuplicateCorrectionRequest(value: unknown, identity: Omit<DuplicateCorrectionRequest, 'action'>): DuplicateCorrectionRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid duplicate correction request.');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 6 || (row.action !== 'inspect' && row.action !== 'verify') ||
    row.deploymentId !== identity.deploymentId || row.operationId !== identity.operationId || row.definitionSha256 !== identity.definitionSha256 ||
    row.expectedRevision !== identity.expectedRevision || row.sourceCatalogRevision !== identity.sourceCatalogRevision) {
    throw new Error('Incorrect duplicate correction request identity, action, or revision.');
  }
  return row as DuplicateCorrectionRequest;
}

export function requireDuplicateCorrectionScope(row: EthereumRevealDeployment | null | undefined, d: DuplicateCorrectionDefinition): asserts row is EthereumRevealDeployment {
  if (d.chainId !== 1 || !row || row.chainId !== 1 || row.deploymentId !== d.deploymentId || row.dropId !== '111k' ||
    row.contractAddress !== d.contractAddress || row.metadataBaseUri !== d.metadataBaseUri || row.deploymentBlock !== d.deploymentBlock ||
    row.catalogVersion !== d.originCatalogVersion || row.state !== 'active' || !row.provisionedAtMs || row.retiredAtMs != null ||
    row.lastError !== null || !Number.isSafeInteger(row.catalogRevision)) throw new Error('Mainnet duplicate correction deployment identity or readiness changed.');
}
