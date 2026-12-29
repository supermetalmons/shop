import { isSupportedRevealDeployment } from '../../cloud/workers/api/src/ethereumRevealCatalog.ts';
import { bundledRevealOrigin } from '../../cloud/workers/api/src/ethereumRevealCollectionBlocks.ts';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { verifyRevealDeployment } from '../../cloud/workers/api/src/ethereumRevealChain.ts';
import { getCurrentRevealCatalog } from '../../shared/ethereum/revealCatalogRegistry.ts';
import { ethereumMetadataBaseUri } from '../../shared/ethereum/config.ts';
import { ETHEREUM_REVEAL_CATALOG_VERSION, ETHEREUM_REVEAL_CATALOG_VERSION_PATTERN,
  ETHEREUM_REVEAL_DEPLOYMENT_ID, ETHEREUM_REVEAL_DEPLOYMENTS_SQL,
  parseEthereumRevealDeployment, type EthereumRevealDeployment } from '../../shared/ethereum/revealDeployment.ts';
import { normalizeEthereumAddress } from '../../shared/ethereum/protocol.ts';
import { createAsyncD1MaintenanceQuery } from '../shared/asyncD1MaintenanceQuery.ts';
import { reserveCliStdout } from '../shared/cliOutput.ts';
import { withEthereumRevealMaintenance } from '../shared/ethereumRevealMaintenance.ts';
import { isRevealArtworkTokenId, type EthereumRevealAttributeAuditToken, type EthereumRevealAttributeBackfillPage } from '../../shared/ethereum/revealMaintenance.ts';
import { acquireMetadataPublicationLease } from '../ethereum-metadata/publicationLease.ts';
import { verifyMetadata } from '../ethereum-metadata/remote.ts';
import { COMMERCE_D1_NOW_MS_SQL, sqlString, type CommerceAuthorityQuery } from '../shared/commerceD1Maintenance.ts';

const DEFAULT_TEMPLATE = new URL('../ethereum-metadata/templates/artwork.json', import.meta.url);
const RPC_ENV_FILES = [new URL('../../.env.local', import.meta.url), new URL('../../.env', import.meta.url)];

type Args = { command: 'status' | 'register' | 'activate' | 'pause' | 'backfill-attributes'; write: boolean; retryBlocked?: boolean; recheckTokenId?: string;
  audit?: boolean; frozenThroughMs?: number; deploymentId?: string; expectedRevision?: number; manifest?: string };

export function parseEthereumRevealControlArgs(argv: string[]): Args {
  const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
    write: { type: 'boolean', default: false }, manifest: { type: 'string' }, 'deployment-id': { type: 'string' }, 'expected-revision': { type: 'string' },
    'retry-blocked': { type: 'boolean' }, 'recheck-token': { type: 'string' },
    audit: { type: 'boolean' }, 'frozen-through-ms': { type: 'string' },
  } });
  const command = positionals[0] as Args['command'];
  if (positionals.length !== 1 || !['status', 'register', 'activate', 'pause', 'backfill-attributes'].includes(command)) {
    throw new Error('Usage: ethereumRevealControl.ts <status|register|activate|pause|backfill-attributes> [--manifest FILE | --deployment-id ID] [--expected-revision N] [--write] [--retry-blocked | --recheck-token ID | --audit [--frozen-through-ms N]]');
  }
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error(`Duplicate option --${token.name}.`);
    seen.add(token.name);
  }
  const deploymentId = values['deployment-id'];
  const frozenThroughMs = values['frozen-through-ms'] === undefined ? undefined : Number(values['frozen-through-ms']);
  if (values.audit && (command !== 'backfill-attributes' || values.write || values['retry-blocked'] || values['recheck-token']) ||
    frozenThroughMs !== undefined && (!values.audit || !/^\d+$/.test(values['frozen-through-ms']!) ||
      !Number.isSafeInteger(frozenThroughMs) || frozenThroughMs < 0 || frozenThroughMs > Date.now())) {
    throw new Error('--audit requires read-only backfill-attributes without retries or rechecks; --frozen-through-ms requires --audit and a past timestamp.');
  }
  if (values['retry-blocked'] && command !== 'backfill-attributes') throw new Error('--retry-blocked requires backfill-attributes.');
  const recheckTokenId = values['recheck-token'];
  if (recheckTokenId !== undefined && (command !== 'backfill-attributes' || values['retry-blocked'] || !isRevealArtworkTokenId(recheckTokenId))) {
    throw new Error('--recheck-token requires backfill-attributes and a single artwork token ID, without --retry-blocked.');
  }
  const expectedRevision = values['expected-revision'] === undefined ? undefined : Number(values['expected-revision']);
  if (deploymentId !== undefined && !ETHEREUM_REVEAL_DEPLOYMENT_ID.test(deploymentId)) throw new Error('Invalid deployment ID.');
  if (values.manifest !== undefined && !values.manifest.trim()) throw new Error('Invalid manifest path.');
  if (values.manifest !== undefined && deploymentId !== undefined) throw new Error('Choose either --manifest or --deployment-id, not both.');
  if (command === 'status' && (values.write || expectedRevision !== undefined)) throw new Error('Status only accepts --manifest or --deployment-id.');
  if (command === 'register' && (!values.manifest || deploymentId || expectedRevision !== undefined)) throw new Error('Register requires only --manifest and optional --write.');
  if (command === 'backfill-attributes' && (!deploymentId && !values.manifest ||
    (expectedRevision !== undefined || values.write) && (!Number.isSafeInteger(expectedRevision) || expectedRevision! < 1))) {
    throw new Error('Attribute backfill requires --deployment-id or --manifest. Writes also require --expected-revision.');
  }
  if ((command === 'activate' || command === 'pause') && ((!deploymentId && !values.manifest) || !Number.isSafeInteger(expectedRevision) || expectedRevision! < 1)) {
    throw new Error('A transition requires --manifest or --deployment-id, and --expected-revision.');
  }
  return { command, write: values.write, deploymentId, expectedRevision, manifest: values.manifest,
    ...(values['retry-blocked'] && { retryBlocked: true }), ...(recheckTokenId && { recheckTokenId }),
    ...(values.audit && { audit: true }), ...(frozenThroughMs !== undefined && { frozenThroughMs }) };
}

type Registration = Omit<EthereumRevealDeployment, 'state' | 'revision' | 'createdAtMs' | 'updatedAtMs' | 'activatedAtMs' | 'provisionedAtMs' | 'lastError' | 'retiredAtMs' | 'replacementDeploymentId'>;
type RegistrationIdentity = Omit<Registration, 'templateJson' | 'templateSha256'>;

export async function ethereumRevealRegistrationRpcKey(env: Readonly<Record<string, string | undefined>> = process.env,
  files: readonly (string | URL)[] = RPC_ENV_FILES): Promise<string> {
  const supplied = env.ALCHEMY_MI_NOTE_API_KEY?.trim();
  if (supplied) return supplied;
  for (const file of files) {
    try {
      const key = parseEnv(await readFile(file, 'utf8')).ALCHEMY_MI_NOTE_API_KEY?.trim();
      if (key) return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not read Ethereum RPC credentials.');
    }
  }
  throw new Error('Set ALCHEMY_MI_NOTE_API_KEY in the invoking environment, root .env.local, or root .env before registering a reveal deployment.');
}

async function verifyRegistrationDeployment(value: Registration): Promise<void> {
  await verifyRevealDeployment({ ALCHEMY_MI_NOTE_API_KEY: await ethereumRevealRegistrationRpcKey(), ETHEREUM_111K_RPC_URL: '' },
    value, AbortSignal.timeout(15_000));
}

async function loadManifestIdentity(path: string): Promise<{ row: Record<string, unknown>; identity: RegistrationIdentity }> {
  const input: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid reveal registration manifest.');
  const row = input as Record<string, unknown>;
  const address = normalizeEthereumAddress(row.contractAddress);
  if (typeof row.deploymentId !== 'string' || !ETHEREUM_REVEAL_DEPLOYMENT_ID.test(row.deploymentId) ||
    typeof row.dropId !== 'string' || !/^[a-z0-9_][a-z0-9_-]{0,63}$/.test(row.dropId) || !address || /^0x0{40}$/.test(address) ||
    (row.chainId !== 1 && row.chainId !== 11155111) || typeof row.metadataBaseUri !== 'string' ||
    !Number.isSafeInteger(row.deploymentBlock) || Number(row.deploymentBlock) < 0 ||
    row.catalogVersion !== undefined && (typeof row.catalogVersion !== 'string' ||
      !ETHEREUM_REVEAL_CATALOG_VERSION_PATTERN.test(row.catalogVersion))) throw new Error('Invalid reveal registration identity.');
  const metadataBaseUri = ethereumMetadataBaseUri(row.metadataBaseUri, row.chainId);
  const prefix = row.chainId === 1 ? '111k' : '111k-sepolia';
  if (metadataBaseUri !== `https://cdn.mons.shop/${prefix}/${row.deploymentId}/` && metadataBaseUri !== `https://cdn.mons.shop/${prefix}/`) {
    throw new Error('The metadata prefix must use the deployment ID.');
  }
  return { row, identity: { deploymentId: row.deploymentId, dropId: row.dropId, chainId: row.chainId,
    contractAddress: address, metadataBaseUri, deploymentBlock: Number(row.deploymentBlock),
    catalogVersion: typeof row.catalogVersion === 'string' ? row.catalogVersion : ETHEREUM_REVEAL_CATALOG_VERSION } };
}

async function loadRegistrationInput(path: string): Promise<{ deployment: Registration; publicationDirectory?: string }> {
  getCurrentRevealCatalog();
  const { row, identity } = await loadManifestIdentity(path);
  if (identity.catalogVersion !== ETHEREUM_REVEAL_CATALOG_VERSION) throw new Error('New reveal registrations require the current catalog version.');
  if (row.publicationDirectory !== undefined && (typeof row.publicationDirectory !== 'string' || !row.publicationDirectory.trim())) {
    throw new Error('Invalid publicationDirectory.');
  }
  const publicationDirectory = typeof row.publicationDirectory === 'string' ? resolve(resolve(path, '..'), row.publicationDirectory) : undefined;
  const source = await readFile(typeof row.templateFile === 'string' ? resolve(resolve(path, '..'), row.templateFile) :
    publicationDirectory ? join(publicationDirectory, 'templates', 'artwork.json') : DEFAULT_TEMPLATE, 'utf8');
  const template = JSON.parse(source) as Record<string, unknown>;
  const aspectRatio = template.aspectRatio;
  if (typeof template.name !== 'string' || !template.name || typeof template.description !== 'string' ||
    template.image !== 'https://cdn.lil.org/nft/111k/placeholder.png' || !Array.isArray(template.attributes) ||
    !aspectRatio || typeof aspectRatio !== 'object' || Array.isArray(aspectRatio) ||
    !('width' in aspectRatio) || aspectRatio.width !== 466 || !('height' in aspectRatio) || aspectRatio.height !== 503 ||
    Object.keys(aspectRatio).some(key => !['width', 'height'].includes(key)) ||
    Object.keys(template).some(key => !['name', 'description', 'image', 'attributes', 'aspectRatio'].includes(key)) ||
    template.attributes.some(attribute => !attribute || typeof attribute !== 'object' || typeof attribute.trait_type !== 'string' ||
      !['string', 'number'].includes(typeof attribute.value))) throw new Error('Registration requires an unrevealed artwork template.');
  const rendered = JSON.stringify(template, null, 2).replaceAll('{{tokenId}}', '1').replaceAll('{{displayId}}', '1');
  if (/\{\{|\}\}/.test(rendered)) throw new Error('Unsupported metadata template substitution.');
  const templateJson = JSON.stringify(template);
  return { publicationDirectory, deployment: { ...identity,
    templateJson, templateSha256: createHash('sha256').update(templateJson).digest('hex') } };
}

export async function loadEthereumRevealRegistration(path: string): Promise<Registration> {
  return (await loadRegistrationInput(path)).deployment;
}

async function verifyRegistrationPublication(value: Registration, directory: string, verify: typeof verifyMetadata): Promise<void> {
  const template = JSON.stringify(JSON.parse(await readFile(join(directory, 'templates', 'artwork.json'), 'utf8')));
  if (template !== value.templateJson) throw new Error('Registration template does not match the publication snapshot.');
  const network = value.chainId === 1 ? 'mainnet' : 'sepolia';
  const prefix = new URL(value.metadataBaseUri).pathname.slice(1);
  await verify(directory, network, { prefix: prefix === (network === 'mainnet' ? '111k/' : '111k-sepolia/') ? undefined : prefix });
}

export function buildEthereumRevealRegistration(value: Registration, publicationLeaseId?: string): string {
  const origin = bundledRevealOrigin(value.catalogVersion);
  return `INSERT INTO ethereum_reveal_deployments (deployment_id, drop_id, chain_id, contract_address, metadata_base_uri,
    deployment_block, catalog_version, origin_manifest_sha256, origin_collection_blocks_sha256,
    template_json, template_sha256, state, revision, created_at_ms, updated_at_ms,
    activated_at_ms, provisioned_at_ms, last_error)
    SELECT ${sqlString(value.deploymentId)}, ${sqlString(value.dropId)}, ${value.chainId}, ${sqlString(value.contractAddress)},
      ${sqlString(value.metadataBaseUri)}, ${value.deploymentBlock}, ${sqlString(value.catalogVersion)},
      ${origin ? sqlString(origin.manifestSha256) : 'NULL'}, ${origin ? sqlString(origin.collectionBlocksSha256) : 'NULL'}, ${sqlString(value.templateJson)},
      ${sqlString(value.templateSha256)}, 'provisioning', 1, ${COMMERCE_D1_NOW_MS_SQL}, ${COMMERCE_D1_NOW_MS_SQL}, NULL, NULL, NULL
    ${publicationLeaseId ? `WHERE EXISTS (SELECT 1 FROM ethereum_metadata_publication_leases WHERE metadata_base_uri = ${sqlString(value.metadataBaseUri)}
      AND lease_id = ${sqlString(publicationLeaseId)} AND expires_at_ms = 0)` : ''} RETURNING *`;
}

export function buildEthereumRevealTransition(command: 'activate' | 'pause', current: EthereumRevealDeployment, revision: number): string {
  if (current.retiredAtMs != null) throw new Error('Retired reveal deployments cannot be reactivated or transitioned.');
  if (current.catalogUpdateId != null || command === 'activate' && !isSupportedRevealDeployment(current)) {
    throw new Error('Retired reveal catalogs cannot be activated.');
  }
  if (revision !== current.revision || command === 'activate' && !['ready', 'paused'].includes(current.state) ||
    command === 'pause' && current.state !== 'active' || command === 'activate' && current.provisionedAtMs === null) {
    throw new Error('Reveal deployment state or revision does not permit this transition.');
  }
  return `UPDATE ethereum_reveal_deployments SET state = '${command === 'activate' ? 'active' : 'paused'}', revision = revision + 1,
    updated_at_ms = ${COMMERCE_D1_NOW_MS_SQL}${command === 'activate' ? `, activated_at_ms = COALESCE(activated_at_ms, ${COMMERCE_D1_NOW_MS_SQL})` : ''}
    WHERE deployment_id = ${sqlString(current.deploymentId)} AND revision = ${revision} AND state = ${sqlString(current.state)}
      AND retired_at_ms IS NULL AND catalog_update_id IS NULL RETURNING *`;
}

export async function runEthereumRevealControl(argv: string[], overrides: {
  query?: CommerceAuthorityQuery; verifyPublication?: typeof verifyMetadata; verifyDeployment?: (value: Registration) => Promise<void>;
  maintenance?: typeof withEthereumRevealMaintenance;
} = {}) {
  const args = parseEthereumRevealControlArgs(argv);
  const query = overrides.query ?? createAsyncD1MaintenanceQuery('ops');
  if (args.command === 'register') {
    const { deployment: value, publicationDirectory } = await loadRegistrationInput(args.manifest!);
    const origin = bundledRevealOrigin(value.catalogVersion);
    if (!origin) throw new Error('The registration catalog is unavailable.');
    const reservations = await query(`SELECT manifest_sha256, collection_blocks_sha256 FROM ethereum_reveal_catalog_versions
      WHERE catalog_version = ${sqlString(origin.catalogVersion)}
      UNION ALL SELECT manifest_sha256, NULL FROM ethereum_reveal_legacy_catalog_manifests
      WHERE catalog_version = ${sqlString(origin.catalogVersion)}`);
    if (reservations.some(row => row.manifest_sha256 !== origin.manifestSha256 ||
      row.collection_blocks_sha256 !== null && row.collection_blocks_sha256 !== origin.collectionBlocksSha256)) {
      throw new Error('The registration catalog conflicts with the reserved manifest or collection blocks.');
    }
    const existing = await query(`${ETHEREUM_REVEAL_DEPLOYMENTS_SQL} WHERE deployment_id = ${sqlString(value.deploymentId)}`);
    if (existing.length) {
      const deployment = parseEthereumRevealDeployment(existing[0]);
      if (!Object.entries(value).every(([key, entry]) => deployment[key as keyof EthereumRevealDeployment] === entry)) throw new Error('Deployment ID is already registered with different immutable settings.');
      return { unchanged: true, deployment };
    }
    if (!publicationDirectory) throw new Error('New reveal registration requires publicationDirectory for the verified generated metadata.');
    const verify = overrides.verifyPublication ?? verifyMetadata;
    const verifyDeployment = overrides.verifyDeployment ?? verifyRegistrationDeployment;
    if (!args.write) {
      await verifyRegistrationPublication(value, publicationDirectory, verify);
      await verifyDeployment(value);
      return { dryRun: true, command: args.command, deployment: value, publicationDirectory, publicationVerified: true, deploymentVerified: true };
    }
    const lease = await acquireMetadataPublicationLease(value.metadataBaseUri, { query });
    try {
      await verifyRegistrationPublication(value, publicationDirectory, verify);
      await verifyDeployment(value);
      await lease.retireForRegistration();
      const rows = await query(buildEthereumRevealRegistration(value, lease.leaseId));
      if (rows.length !== 1) throw new Error('Reveal registration lost its publication lease; verify again before retrying.');
      return { deployment: parseEthereumRevealDeployment(rows[0]) };
    } finally { await lease.close(); }
  }
  const manifest = args.manifest ? await loadManifestIdentity(args.manifest) : undefined;
  const target = manifest?.identity;
  const deploymentId = target?.deploymentId ?? args.deploymentId;
  const selector = deploymentId ? ` WHERE deployment_id = ${sqlString(deploymentId)}` : '';
  const order = args.command === 'status' ? ' ORDER BY created_at_ms, deployment_id' : '';
  const deployments = (await query(`${ETHEREUM_REVEAL_DEPLOYMENTS_SQL}${selector}${order}`)).map(parseEthereumRevealDeployment);
  if (target && deployments.some(deployment => !Object.entries(target)
    .every(([key, value]) => key === 'catalogVersion' && manifest?.row.catalogVersion === undefined ||
      deployment[key as keyof RegistrationIdentity] === value))) {
    throw new Error('The manifest identity does not match the registered deployment.');
  }
  if (args.command === 'status') {
    if (!deployments.some(row => row.effectivePackageSha256)) return { deployments };
    const pendingVerifications = (await query(`SELECT deployment_id, batch_id FROM ethereum_reveal_release_proofs
      WHERE checkpoint_sha256 IS NULL${deploymentId ? ' AND deployment_id=' + sqlString(deploymentId) : ''}
      ORDER BY deployment_id`)).map(row => ({ deploymentId: String(row.deployment_id), batchId: String(row.batch_id) }));
    return { deployments, pendingVerifications };
  }
  if (deployments.length !== 1) throw new Error('Reveal deployment not found.');
  const current = deployments[0];
  if (args.command === 'backfill-attributes') {
    const revision = args.expectedRevision ?? current.revision;
    const supportedScope = current.chainId === 11155111 && current.dropId === '111k_devnet' ||
      current.chainId === 1 && current.dropId === '111k';
    if (!supportedScope || current.state !== 'active' ||
      current.retiredAtMs != null || current.catalogUpdateId != null || !isSupportedRevealDeployment(current) || current.revision !== revision) {
      throw new Error('Attribute backfill requires an active 111k deployment at the expected revision.');
    }
    const frozenThroughMs = args.audit ? args.frozenThroughMs ?? Math.max(0, Date.now() - 1) : undefined;
    const tokens: EthereumRevealAttributeAuditToken[] = [];
    const totals = await (overrides.maintenance ?? withEthereumRevealMaintenance)(async transport => {
      if (!transport.backfillAttributes) throw new Error('The reveal maintenance binding does not support attribute backfill.');
      const counts = { eligible: 0, missing: 0, invalid: 0, conflict: 0, conflictRechecks: 0, enqueued: 0, requeued: 0 };
      let afterTokenId: string | null = null;
      do {
        const page: EthereumRevealAttributeBackfillPage = await transport.backfillAttributes({
          deploymentId: current.deploymentId, expectedRevision: revision, afterTokenId, write: args.write,
          ...(args.retryBlocked && { retryBlocked: true }), ...(args.recheckTokenId && { recheckTokenId: args.recheckTokenId }),
          ...(args.audit && { audit: true, frozenThroughMs }),
        });
        if (page.nextCursor !== null && (args.recheckTokenId || !isRevealArtworkTokenId(page.nextCursor) ||
          page.nextCursor <= (afterTokenId ?? ''))) throw new Error('Attribute backfill returned an invalid cursor.');
        if (args.audit) {
          if (page.frozenThroughMs !== frozenThroughMs || !Array.isArray(page.tokens) || page.tokens.length > 256 ||
            page.tokens.some((token, index) => !isRevealArtworkTokenId(token.tokenId) || token.tokenId <= (index ? page.tokens![index - 1].tokenId : afterTokenId ?? '')) ||
            page.nextCursor !== null && page.nextCursor !== page.tokens.at(-1)?.tokenId) throw new Error('Attribute audit returned an invalid page.');
          tokens.push(...page.tokens);
        }
        counts.eligible += page.eligible;
        counts.missing += page.missing;
        counts.invalid += page.invalid;
        counts.conflict += page.conflict;
        counts.conflictRechecks += page.conflictRechecks;
        counts.enqueued += page.enqueued;
        counts.requeued += page.requeued;
        afterTokenId = page.nextCursor;
      } while (afterTokenId !== null);
      return counts;
    });
    return { command: args.command, dryRun: !args.write, ...(args.retryBlocked && { retryBlocked: true }),
      ...(args.recheckTokenId && { recheckTokenId: args.recheckTokenId }), deploymentId: current.deploymentId, revision, ...totals,
      ...(args.audit && { audit: true, frozenThroughMs, tokens }) };
  }
  const sql = buildEthereumRevealTransition(args.command, current, args.expectedRevision!);
  if (!args.write) return { dryRun: true, command: args.command, deployment: current, sql };
  const updated = await query(sql);
  if (updated.length !== 1) throw new Error('Reveal transition was not confirmed; inspect status before retrying.');
  return { deployment: parseEthereumRevealDeployment(updated[0]) };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const output = reserveCliStdout();
  output(await runEthereumRevealControl(process.argv.slice(2)), 2);
}
