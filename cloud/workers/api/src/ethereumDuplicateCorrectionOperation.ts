import { readEthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.js';
import { requireDuplicateCorrectionScope, type DuplicateCorrectionDefinition,
  type DuplicateCorrectionRequest, type DuplicateCorrectionResult } from '../../../../shared/ethereum/duplicateCorrection.js';
import type { DuplicateCorrectionLedgerResult } from '../../../../shared/ethereum/duplicateCorrectionLedger.js';

type Journal = Pick<DuplicateCorrectionRequest, 'expectedRevision' | 'sourceCatalogRevision' | 'definitionSha256'>;
type Host = {
  storage: Pick<DurableObjectStorage, 'get'>;
  db: D1Database;
  ledger(): DuplicateCorrectionLedgerResult;
};

export async function runDuplicateCorrection(host: Host, definition: DuplicateCorrectionDefinition, request: DuplicateCorrectionRequest): Promise<DuplicateCorrectionResult> {
  const journal = await host.storage.get<Journal>(`duplicate-correction:${request.operationId}`);
  if (!journal || journal.expectedRevision !== request.expectedRevision || journal.sourceCatalogRevision !== request.sourceCatalogRevision ||
    journal.definitionSha256 !== request.definitionSha256) throw new Error('Original duplicate correction journal missing or changed.');
  const row = await readEthereumRevealDeployment(host.db, definition);
  requireDuplicateCorrectionScope(row, definition);
  const target = request.sourceCatalogRevision + 1;
  if (row.revision < request.expectedRevision + 3 || row.catalogUpdateId === definition.operationId ||
    row.catalogRevision! < target || row.catalogRevision === target && (row.effectiveCatalogVersion !== definition.catalogVersion ||
    row.effectiveCatalogSha256 !== definition.manifestSha256)) throw new Error('Duplicate correction registry cutover is incomplete.');
  const ledger = host.ledger();
  if (!ledger.applied || ledger.catalogRevision !== target) throw new Error('Duplicate correction registry and ledger disagree.');
  return { deploymentId: definition.deploymentId, operationId: definition.operationId, definitionSha256: request.definitionSha256,
    expectedRevision: request.expectedRevision, sourceCatalogRevision: request.sourceCatalogRevision,
    registryRevision: row.revision, catalogRevision: row.catalogRevision!, phase: 'complete', ledger };
}
