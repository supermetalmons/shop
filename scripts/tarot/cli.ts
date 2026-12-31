import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createD1MaintenanceRunner, loadD1Credentials } from '../shared/d1MaintenanceRunner.ts';
import { verifyTarotMedia } from './media.ts';
import { assertExistingTarotCredentialPin, assertTarotDeploymentActive, createTarotClaimLinks, loadTarotClaimLinks,
  privateDirectory, provisionTarotCredentials, readTarotCredentials, recordVerifiedTarotCredentials } from './claimLinks.ts';
import { rebindTarotCredentials } from './rebind.ts';
import binding from '../../releases/dmx-mainnet-v1/credential-binding.json' with { type: 'json' };
import { restoreMainnetClaimCsv } from './mainnetClaims.ts';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { dmxMetadataManifestSha256, generateDmxMetadata, readDmxMetadataManifest } from './metadata.ts';
import { publishDmxMetadata, updateDmxMetadata, verifyDmxMetadata } from './metadataPublication.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export async function runTarotOperations(argv: string[]) {
  const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, tokens: true,
    options: { directory: { type: 'string' }, contract: { type: 'string' },
      'source-directory': { type: 'string' }, 'source-pin': { type: 'string' }, 'target-pin': { type: 'string' },
      'deployment-directory': { type: 'string' }, 'previous-manifest': { type: 'string' } } });
  const options = tokens.filter(token => token.kind === 'option').map(token => token.name);
  const command = positionals[0];
  if (positionals.length !== 1 || new Set(options).size !== options.length ||
    !['verify-media', 'links', 'rebind', 'provision', 'verify-codes', 'metadata-generate', 'metadata-publish', 'metadata-update', 'metadata-verify',
      'mainnet-links'].includes(command)) {
    throw new Error('Use verify-media|metadata-generate|metadata-publish|metadata-update|metadata-verify|links|rebind|provision|verify-codes|mainnet-links [--directory PATH] [--previous-manifest PATH for metadata-update] [--contract ADDRESS for links] [--source-directory PATH --source-pin PATH --deployment-directory PATH for rebind].');
  }
  if (values['target-pin'] !== undefined && (!values['target-pin'].trim() || !['rebind', 'provision', 'verify-codes'].includes(command))) {
    throw new Error('--target-pin is only allowed for rebind, provision and verify-codes.');
  }
  const targetPin = values['target-pin'];
  if (command.startsWith('metadata-')) {
    if (command === 'metadata-update') {
      if (options.length !== 2 || !options.includes('directory') || !options.includes('previous-manifest') ||
        !values.directory?.trim() || !values['previous-manifest']?.trim()) {
        throw new Error('DMX metadata-update requires only --directory and --previous-manifest');
      }
      const previous = await readDmxMetadataManifest(resolve(root, values['previous-manifest']));
      return updateDmxMetadata(resolve(root, values.directory), previous);
    }
    if (options.length !== 1 || options[0] !== 'directory' || !values.directory?.trim()) {
      throw new Error('DMX metadata commands require only --directory beneath .cache/dmx-metadata');
    }
    const directory = resolve(root, values.directory);
    if (command === 'metadata-publish') return publishDmxMetadata(directory);
    if (command === 'metadata-verify') return verifyDmxMetadata(directory);
    const manifest = await generateDmxMetadata(directory);
    return { operation: command, directory, objectCount: manifest.objectCount, tokenCount: manifest.tokenCount,
      manifestSha256: dmxMetadataManifestSha256(manifest), objectsSha256: manifest.objectsSha256 };
  }
  if (values['previous-manifest'] !== undefined) throw new Error('--previous-manifest is only allowed for metadata-update');
  for (const option of ['source-directory', 'source-pin'] as const) {
    if (command === 'rebind' ? !values[option]?.trim() : values[option] !== undefined) {
      throw new Error('rebind requires --source-directory, --source-pin, and --deployment-directory; these options are only allowed for rebind.');
    }
  }
  if (command === 'rebind' && !values['deployment-directory']?.trim()) {
    throw new Error('rebind requires --source-directory, --source-pin, and --deployment-directory.');
  }
  if (command !== 'rebind' && values['deployment-directory'] !== undefined) {
    throw new Error('--deployment-directory is only allowed for rebind.');
  }
  if (command !== 'links' && values.contract !== undefined) throw new Error('--contract is only allowed for links.');
  if (command === 'verify-media') {
    if (options.length) throw new Error('verify-media does not accept credential options.');
    return verifyTarotMedia();
  }
  if (command === 'rebind') {
    loadD1Credentials(root);
    return rebindTarotCredentials({ root, sourceDirectory: resolve(root, values['source-directory']!),
      sourcePin: resolve(root, values['source-pin']!), targetPin, deploymentDirectory: resolve(root, values['deployment-directory']!),
      directory: resolve(root, values.directory || '.operations/dmx-sepolia-v3') }, createD1MaintenanceRunner('ops'));
  }
  if (command === 'mainnet-links') {
    const directory = resolve(root, values.directory || '.operations/dmx-mainnet-v1');
    privateDirectory(directory, root, 'existing');
    return withMetadataLock(resolve(directory, 'claim-links.lock'), async () => {
      const manifest = restoreMainnetClaimCsv(directory, root, binding.credentialSetSha256);
      return { operation: command, chainId: 1, credentialCount: manifest.links.length,
        credentialSetSha256: binding.credentialSetSha256, csv: resolve(directory, 'claim-links.private.csv') };
    });
  }
  const directory = resolve(root, values.directory || '.operations/dmx-sepolia-v3');
  privateDirectory(directory, root);
  return withMetadataLock(resolve(directory, 'claim-links.lock'), async () => {
    const manifest = command === 'links' ? createTarotClaimLinks(directory, values.contract || '', root) : loadTarotClaimLinks(directory, root);
    if (command !== 'links') {
      assertExistingTarotCredentialPin(manifest, root, targetPin);
      loadD1Credentials(root);
      const database = createD1MaintenanceRunner('ops');
      assertTarotDeploymentActive(manifest, database);
      const rows = command === 'provision' ? provisionTarotCredentials(manifest, database, root, targetPin) : readTarotCredentials(manifest, database);
      if (JSON.stringify(loadTarotClaimLinks(directory, root)) !== JSON.stringify(manifest)) {
        throw new Error('Private Sepolia credentials changed during verification.');
      }
      assertTarotDeploymentActive(manifest, database);
      recordVerifiedTarotCredentials(manifest, rows, root, targetPin);
    }
    return { operation: command, chainId: manifest.chainId, contractAddress: manifest.contractAddress,
      credentialCount: manifest.links.length, privateManifest: resolve(directory, 'claim-links.private.json'), verified: command !== 'links' };
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runTarotOperations(process.argv.slice(2)).then(result => console.log(JSON.stringify(result)), () => {
    console.error('Tarot operation failed. Check configuration, deployment scope, and the private manifest; no secrets were printed.');
    process.exitCode = 1;
  });
}
