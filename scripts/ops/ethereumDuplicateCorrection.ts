import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { duplicateCorrectionIdentity as identity } from '../../shared/ethereum/installedDuplicateCorrection.ts';
import { parseDuplicateCorrectionRequest, type DuplicateCorrectionRequest, type DuplicateCorrectionResult } from '../../shared/ethereum/duplicateCorrection.ts';
import { duplicateCorrectionLedgerSummary } from '../shared/duplicateCorrectionLedgerSummary.ts';
import { withEthereumRevealMaintenance } from '../shared/ethereumRevealMaintenance.ts';

type Transport = (request: DuplicateCorrectionRequest) => Promise<DuplicateCorrectionResult>;
const usage = 'Usage: ethereum:duplicate-correction <status|inspect|verify> --deployment-id mainnet-v1 [--expected-revision N] [--journal FILE]';

export async function duplicateCorrectionMain(args: string[], transport?: Transport) {
  const { values, positionals, tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    'deployment-id': { type: 'string' }, 'expected-revision': { type: 'string' }, journal: { type: 'string' },
  } });
  const specified = tokens.filter(t => t.kind === 'option').map(t => t.name);
  const command = positionals[0], revision = values['expected-revision'];
  if (positionals.length !== 1 || !['status','inspect','verify'].includes(command) || new Set(specified).size !== specified.length ||
    values['deployment-id'] !== identity.deploymentId || values.journal?.trim() === '' ||
    revision !== undefined && revision !== String(identity.expectedRevision)) throw new Error(usage);
  if (values.journal) {
    const journal = JSON.parse(await readFile(values.journal, 'utf8'));
    parseDuplicateCorrectionRequest({ ...journal, action: 'inspect' }, identity);
  }
  const request: DuplicateCorrectionRequest = { ...identity, action: command === 'verify' ? 'verify' : 'inspect' };
  const r = transport ? await transport(request) : await withEthereumRevealMaintenance(service => {
    if (!service.duplicateCorrection) throw new Error('Duplicate correction maintenance transport is unavailable.');
    return service.duplicateCorrection(request);
  });
  if (Object.entries(identity).some(([k,v]) => r[k as keyof typeof identity] !== v) || r.ledger.definitionSha256 !== identity.definitionSha256 ||
    r.ledger.operationId !== identity.operationId || !r.ledger.applied || r.phase !== 'complete' ||
    !Number.isSafeInteger(r.registryRevision) || r.registryRevision < identity.expectedRevision + 3 ||
    !Number.isSafeInteger(r.catalogRevision) || r.catalogRevision < r.ledger.catalogRevision ||
    r.ledger.catalogRevision !== identity.sourceCatalogRevision + 1) throw new Error('Unexpected duplicate correction response.');
  return { ...identity, registryRevision: r.registryRevision, catalogRevision: r.catalogRevision, phase: r.phase,
    ledger: duplicateCorrectionLedgerSummary(r.ledger) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  duplicateCorrectionMain(process.argv.slice(2)).then(result => console.log(JSON.stringify(result,null,2))).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
