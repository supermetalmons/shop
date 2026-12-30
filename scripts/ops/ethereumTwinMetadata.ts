import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseTwinMetadataRequest, twinMetadataCohortHash, type TwinMetadataMaintenanceRequest, type TwinMetadataMaintenanceResult } from '../../shared/ethereum/twinMetadataMaintenance.ts';
import { privateHatchPath } from '../ethereum-metadata/privateHatchPath.ts';
import { withEthereumRevealMaintenance } from '../shared/ethereumRevealMaintenance.ts';

type Send = (request: TwinMetadataMaintenanceRequest) => Promise<TwinMetadataMaintenanceResult>;

export async function runTwinMetadata(command: 'inspect' | 'verify', manifest: unknown, send: Send) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid private twin manifest.');
  const { rows, ...scope } = manifest as Record<string, unknown>;
  const identity = parseTwinMetadataRequest({ ...scope, action: command });
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 628 || twinMetadataCohortHash(rows) !== identity.cohortSha256) {
    throw new Error('Twin metadata cohort checksum changed.');
  }
  const total = rows.length;
  const good = rows.filter(row => row.role === 'good twin').length;
  let offset = 0;
  while (true) {
    const r = await send(command === 'verify' ? { ...identity, after: offset } : identity);
    if (r.operationId !== identity.operationId || r.cohortSha256 !== identity.cohortSha256 ||
      !Number.isSafeInteger(r.registryRevision) || r.registryRevision < identity.expectedRevision || !Number.isSafeInteger(r.catalogRevision) ||
      r.phase !== 'complete' || r.total !== total || r.good !== good || r.groups !== good || r.evil !== total - good ||
      r.published !== total) throw new Error('Unexpected twin operation identity or state.');
    if (command === 'inspect') return r;
    if (!Number.isSafeInteger(r.checked) || r.checked < 1 ||
      offset + r.checked > total || (r.next === null ? offset + r.checked !== total : r.next !== offset + r.checked)) {
      throw new Error('Incomplete twin verification page.');
    }
    offset += r.checked;
    if (r.next === null) return { ...r, checked: offset };
  }
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { manifest: { type: 'string' } } });
  const command = positionals[0];
  if (positionals.length !== 1 || command !== 'inspect' && command !== 'verify' || !values.manifest) {
    throw new Error('Usage: ethereum:twin-metadata <inspect|verify> --manifest PRIVATE_JSON');
  }
  const manifest: unknown = JSON.parse(await readFile(privateHatchPath(values.manifest), 'utf8'));
  return withEthereumRevealMaintenance(transport => {
    if (!transport.twinMetadata) throw new Error('Private twin metadata service is unavailable.');
    return runTwinMetadata(command, manifest, request => transport.twinMetadata!(request));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(r => console.log(JSON.stringify(r, null, 2))).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
